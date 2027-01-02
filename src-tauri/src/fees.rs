//! 通用「人工费用」引擎：卸货费、拉货司机费等统一由「费用项目」驱动。
//!
//! 一张单据（入库 weigh_order / 出库 outbound_order）按站点启用的费用项目各挂一条
//! `fee_record`；费用项目配置计费单位（元/吨·净重、元/吨·结算重、元/车次）、默认价、
//! 承担方与建单/确认必填策略。取价顺序：本单授权改价 → 收款对象专属价 → 通用价 → 项目默认价。
//! 收款对象统一为 `fee_provider`，付款/核销/撤销与旧「卸货付款」同口径。

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::auth::{self, AuthProfile};
use crate::db::{locked, Db};
use crate::fund_accounts::{self, PayerSnapshot};
use crate::orders::{amount_fen, audit};

type Pool = Arc<Mutex<Connection>>;

fn pool_of(app: &AppHandle) -> Result<Pool, String> {
    app.try_state::<Db>()
        .map(|d| d.shared())
        .ok_or_else(|| "数据库尚未就绪（启动迁移未完成）".to_string())
}

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

fn db_err(e: rusqlite::Error) -> String {
    format!("数据库操作失败：{e}")
}

fn station_id(conn: &Connection) -> Result<i64, String> {
    conn.query_row(
        "SELECT id FROM station WHERE is_active = 1 ORDER BY id LIMIT 1",
        [],
        |r| r.get(0),
    )
    .map_err(|_| "站点档案尚未初始化，无法进行费用作业".to_string())
}

fn station_code(conn: &Connection) -> Result<String, String> {
    conn.query_row(
        "SELECT code FROM station WHERE is_active = 1 ORDER BY id LIMIT 1",
        [],
        |r| r.get(0),
    )
    .map_err(|_| "站点档案尚未初始化，无法生成付款单号".to_string())
}

fn require_permission(conn: &Connection, actor: &AuthProfile, permission: &str, what: &str) -> Result<(), String> {
    if actor.must_change_pwd {
        return Err("当前账号尚未完成首登改密，不能进行业务写入".into());
    }
    crate::rbac::check_permission(conn, actor, permission, what)
}

fn can_read_fee(conn: &Connection, actor: &AuthProfile) -> bool {
    ["fee.view", "fee.assign", "settle.create", "settle.credit", "order.create"]
        .iter()
        .any(|p| crate::rbac::has_permission(conn, &actor.role, p))
}

fn require_read(conn: &Connection, actor: &AuthProfile) -> Result<(), String> {
    if can_read_fee(conn, actor) {
        Ok(())
    } else {
        Err(format!(
            "岗位「{}」无权查看费用信息，需要：fee.view / fee.assign / 结算相关权限",
            actor.role
        ))
    }
}

fn clean(s: &str) -> String {
    s.trim().to_string()
}

/// 0073：doc_scope 是规范化的流程集合（CSV，成员固定顺序 inbound,outbound,processing）。
/// 判定「该项目是否适用某单据方向」＝集合成员判定。
fn scope_has(scope: &str, doc_kind: &str) -> bool {
    scope.split(',').any(|k| k == doc_kind)
}

/// 把提交的适用流程规范化：去重、按固定顺序拼接；空集合或含未知流程返回 Err。
/// 返回的字符串逐字等于 0073 CHECK 枚举中的某个合法组合。
fn canonical_scope(raw: &str) -> Result<String, String> {
    let mut picked: Vec<&str> = Vec::new();
    for part in raw.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if !["inbound", "outbound", "processing"].contains(&part) {
            return Err("适用流程只能包含进货（入库单）、出货（出库单）、加工（加工单）".into());
        }
        if !picked.contains(&part) { picked.push(part); }
    }
    if picked.is_empty() { return Err("至少勾选一个适用流程（入库单/出库单/加工单）".into()); }
    let ordered = ["inbound", "outbound", "processing"];
    Ok(ordered.iter().filter(|k| picked.contains(k)).copied().collect::<Vec<_>>().join(","))
}

// ------------------------------------------------------------------------ DTO：费用项目 / 收款对象 / 费率

#[derive(Debug, Clone, Serialize)]
pub struct FeeItem {
    pub id: i64,
    pub station_id: i64,
    pub code: String,
    pub name: String,
    pub doc_scope: String,
    pub calc_unit: String,
    pub default_rate_fen: Option<i64>,
    pub default_payer: String,
    pub required_on_create: i64,
    pub required_on_confirm: i64,
    pub allow_exempt: i64,
    pub enabled: i64,
    pub sort_order: i64,
    pub remark: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct FeeItemFilters {
    #[serde(default)]
    pub doc_kind: Option<String>,
    #[serde(default)]
    pub enabled: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct FeeItemSaveInput {
    pub id: Option<i64>,
    pub code: String,
    pub name: String,
    pub doc_scope: String,
    pub calc_unit: String,
    pub default_rate_fen: Option<i64>,
    pub default_payer: String,
    #[serde(default)]
    pub required_on_create: i64,
    #[serde(default = "one")]
    pub required_on_confirm: i64,
    #[serde(default = "one")]
    pub allow_exempt: i64,
    pub enabled: i64,
    #[serde(default)]
    pub sort_order: i64,
    pub remark: Option<String>,
    #[serde(default)]
    pub expected_updated_at: Option<String>,
}
fn one() -> i64 { 1 }

const ITEM_SELECT: &str = "SELECT id, station_id, code, name, doc_scope, calc_unit, default_rate_fen,
       default_payer, required_on_create, required_on_confirm, allow_exempt, enabled, sort_order,
       remark, created_at, updated_at FROM fee_item";

fn map_item(r: &rusqlite::Row<'_>) -> rusqlite::Result<FeeItem> {
    Ok(FeeItem {
        id: r.get(0)?, station_id: r.get(1)?, code: r.get(2)?, name: r.get(3)?, doc_scope: r.get(4)?,
        calc_unit: r.get(5)?, default_rate_fen: r.get(6)?, default_payer: r.get(7)?,
        required_on_create: r.get(8)?, required_on_confirm: r.get(9)?, allow_exempt: r.get(10)?,
        enabled: r.get(11)?, sort_order: r.get(12)?, remark: r.get(13)?, created_at: r.get(14)?,
        updated_at: r.get(15)?,
    })
}

pub fn item_list(conn: &Connection, f: FeeItemFilters) -> Result<Vec<FeeItem>, String> {
    let sid = station_id(conn)?;
    let mut sql = format!("{ITEM_SELECT} WHERE station_id = ?1");
    let mut vals: Vec<rusqlite::types::Value> = vec![sid.into()];
    if let Some(dk) = f.doc_kind.as_deref().map(clean).filter(|s| !s.is_empty()) {
        if !["inbound", "outbound", "processing"].contains(&dk.as_str()) {
            return Err("单据类型只能为入库、出库或加工".into());
        }
        // doc_scope 是 CSV 集合：用带分隔符的 LIKE 精确匹配单个成员，避免 inbound 误配 inbound,outbound
        sql.push_str(" AND (',' || doc_scope || ',') LIKE ('%,' || ? || ',%')");
        vals.push(dk.into());
    }
    if let Some(en) = f.enabled {
        if en != 0 && en != 1 {
            return Err("启用标记只允许 0 或 1".into());
        }
        sql.push_str(" AND enabled = ?");
        vals.push(en.into());
    }
    sql.push_str(" ORDER BY sort_order, id");
    let mut st = conn.prepare(&sql).map_err(db_err)?;
    let rows = st.query_map(rusqlite::params_from_iter(vals), map_item)
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err);
    rows
}

fn get_item(conn: &Connection, sid: i64, id: i64) -> Result<Option<FeeItem>, String> {
    conn.query_row(&format!("{ITEM_SELECT} WHERE id = ?1 AND station_id = ?2"), params![id, sid], map_item)
        .optional()
        .map_err(db_err)
}

pub fn item_save(conn: &Connection, actor: &AuthProfile, input: FeeItemSaveInput) -> Result<FeeItem, String> {
    require_permission(conn, actor, "fee.manage", "维护费用项目")?;
    let sid = station_id(conn)?;
    let code = clean(&input.code);
    let name = clean(&input.name);
    if code.is_empty() || name.is_empty() {
        return Err("费用项目编码和名称不能为空".into());
    }
    let doc_scope = canonical_scope(&input.doc_scope)?;
    if !["ton_net", "ton_settlement", "trip"].contains(&input.calc_unit.as_str()) {
        return Err("计费单位只能是元/吨（净重）、元/吨（结算重）或元/车次".into());
    }
    if !["station", "counterparty"].contains(&input.default_payer.as_str()) {
        return Err("默认承担方只能是粮站承担或对方承担".into());
    }
    if let Some(r) = input.default_rate_fen {
        if r <= 0 { return Err("默认单价必须大于 0".into()); }
    }
    if ![0, 1].contains(&input.enabled) {
        return Err("启用标记只允许 0 或 1".into());
    }
    let now = now_iso();
    let remark = input.remark.as_deref().map(clean).filter(|s| !s.is_empty());
    let id = if let Some(id) = input.id {
        let old: Option<(String, String)> = conn.query_row(
            "SELECT updated_at, name FROM fee_item WHERE id=?1 AND station_id=?2",
            params![id, sid], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional().map_err(db_err)?;
        let Some((old_at, _old_name)) = old else {
            return Err("费用项目不存在或不属于本站".into());
        };
        if let Some(exp) = input.expected_updated_at.as_deref() {
            if exp != old_at { return Err("费用项目已被他人修改，请刷新后重新保存".into()); }
        }
        conn.execute(
            "UPDATE fee_item SET code=?1, name=?2, doc_scope=?3, calc_unit=?4, default_rate_fen=?5,
                default_payer=?6, required_on_create=?7, required_on_confirm=?8, allow_exempt=?9,
                enabled=?10, sort_order=?11, remark=?12, updated_at=?13 WHERE id=?14 AND station_id=?15",
            params![code, name, doc_scope, input.calc_unit, input.default_rate_fen,
                input.default_payer, input.required_on_create, input.required_on_confirm,
                input.allow_exempt, input.enabled, input.sort_order, remark, now, id, sid],
        ).map_err(|e| item_save_err(e))?;
        audit(conn, actor, "fee.item.update", "fee_item", &code, Some(&format!("{name} 启用={}", input.enabled)), None);
        id
    } else {
        conn.execute(
            "INSERT INTO fee_item (station_id, code, name, doc_scope, calc_unit, default_rate_fen,
                default_payer, required_on_create, required_on_confirm, allow_exempt, enabled, sort_order,
                remark, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?14)",
            params![sid, code, name, doc_scope, input.calc_unit, input.default_rate_fen,
                input.default_payer, input.required_on_create, input.required_on_confirm,
                input.allow_exempt, input.enabled, input.sort_order, remark, now],
        ).map_err(|e| item_save_err(e))?;
        let id = conn.last_insert_rowid();
        audit(conn, actor, "fee.item.create", "fee_item", &code, Some(&format!("{name} 单位={} 默认价={:?}", input.calc_unit, input.default_rate_fen)), None);
        id
    };
    get_item(conn, sid, id)?.ok_or_else(|| "费用项目保存后读取失败".to_string())
}

fn item_save_err(e: rusqlite::Error) -> String {
    if e.to_string().contains("uk_fee_item_code") {
        "本站已存在相同编码的费用项目".into()
    } else { db_err(e) }
}

#[derive(Debug, Clone, Serialize)]
pub struct FeeProvider {
    pub id: i64,
    pub station_id: i64,
    pub code: String,
    pub name: String,
    pub provider_type: String,
    pub contact_name: Option<String>,
    pub phone: Option<String>,
    pub enabled: i64,
    pub remark: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct FeeProviderFilters {
    #[serde(default)]
    pub keyword: Option<String>,
    #[serde(default)]
    pub enabled: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct FeeProviderSaveInput {
    pub id: Option<i64>,
    pub code: String,
    pub name: String,
    pub provider_type: String,
    pub contact_name: Option<String>,
    pub phone: Option<String>,
    pub enabled: i64,
    pub remark: Option<String>,
    #[serde(default)]
    pub expected_updated_at: Option<String>,
}

const PROVIDER_SELECT: &str = "SELECT id, station_id, code, name, provider_type, contact_name, phone,
       enabled, remark, created_at, updated_at FROM fee_provider";

fn map_provider(r: &rusqlite::Row<'_>) -> rusqlite::Result<FeeProvider> {
    Ok(FeeProvider {
        id: r.get(0)?, station_id: r.get(1)?, code: r.get(2)?, name: r.get(3)?, provider_type: r.get(4)?,
        contact_name: r.get(5)?, phone: r.get(6)?, enabled: r.get(7)?, remark: r.get(8)?,
        created_at: r.get(9)?, updated_at: r.get(10)?,
    })
}

pub fn provider_list(conn: &Connection, f: FeeProviderFilters) -> Result<Vec<FeeProvider>, String> {
    let sid = station_id(conn)?;
    let mut sql = format!("{PROVIDER_SELECT} WHERE station_id = ?1");
    let mut vals: Vec<rusqlite::types::Value> = vec![sid.into()];
    if let Some(en) = f.enabled {
        if en != 0 && en != 1 { return Err("启用标记只允许 0 或 1".into()); }
        sql.push_str(" AND enabled = ?");
        vals.push(en.into());
    }
    if let Some(kw) = f.keyword.as_deref().map(clean).filter(|s| !s.is_empty()) {
        sql.push_str(" AND (code LIKE ? OR name LIKE ? OR COALESCE(phone,'') LIKE ?)");
        let pat = format!("%{}%", kw.replace('%', ""));
        vals.push(pat.clone().into()); vals.push(pat.clone().into()); vals.push(pat.into());
    }
    sql.push_str(" ORDER BY enabled DESC, code, id");
    let mut st = conn.prepare(&sql).map_err(db_err)?;
    let rows = st.query_map(rusqlite::params_from_iter(vals), map_provider)
        .map_err(db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_err);
    rows
}

pub fn provider_save(conn: &Connection, actor: &AuthProfile, input: FeeProviderSaveInput) -> Result<FeeProvider, String> {
    require_permission(conn, actor, "fee.manage", "维护收款对象")?;
    let sid = station_id(conn)?;
    let code = clean(&input.code);
    let name = clean(&input.name);
    if code.is_empty() || name.is_empty() { return Err("收款对象编号和名称不能为空".into()); }
    if !["person", "team", "company"].contains(&input.provider_type.as_str()) {
        return Err("收款对象类型只能是个人、班组或公司".into());
    }
    if ![0, 1].contains(&input.enabled) { return Err("启用标记只允许 0 或 1".into()); }
    let now = now_iso();
    let contact = input.contact_name.as_deref().map(clean).filter(|s| !s.is_empty());
    let phone = input.phone.as_deref().map(clean).filter(|s| !s.is_empty());
    let remark = input.remark.as_deref().map(clean).filter(|s| !s.is_empty());
    let id = if let Some(id) = input.id {
        let old: Option<String> = conn.query_row(
            "SELECT updated_at FROM fee_provider WHERE id=?1 AND station_id=?2",
            params![id, sid], |r| r.get(0),
        ).optional().map_err(db_err)?;
        let Some(old_at) = old else { return Err("收款对象不存在或不属于本站".into()); };
        if let Some(exp) = input.expected_updated_at.as_deref() {
            if exp != old_at { return Err("收款对象已被他人修改，请刷新后重新保存".into()); }
        }
        conn.execute(
            "UPDATE fee_provider SET code=?1, name=?2, provider_type=?3, contact_name=?4, phone=?5,
                enabled=?6, remark=?7, updated_at=?8 WHERE id=?9 AND station_id=?10",
            params![code, name, input.provider_type, contact, phone, input.enabled, remark, now, id, sid],
        ).map_err(|e| provider_save_err(e))?;
        audit(conn, actor, "fee.provider.update", "fee_provider", &code, Some(&format!("{name} 启用={}", input.enabled)), None);
        id
    } else {
        conn.execute(
            "INSERT INTO fee_provider (station_id, code, name, provider_type, contact_name, phone,
                enabled, remark, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
            params![sid, code, name, input.provider_type, contact, phone, input.enabled, remark, now],
        ).map_err(|e| provider_save_err(e))?;
        let id = conn.last_insert_rowid();
        audit(conn, actor, "fee.provider.create", "fee_provider", &code, Some(&name), None);
        id
    };
    conn.query_row(&format!("{PROVIDER_SELECT} WHERE id=?1 AND station_id=?2"), params![id, sid], map_provider)
        .map_err(db_err)
}

fn provider_save_err(e: rusqlite::Error) -> String {
    if e.to_string().contains("uk_fee_provider_code") {
        "本站已存在相同编号的收款对象".into()
    } else { db_err(e) }
}

// ------------------------------------------------------------------------ 费率

#[derive(Debug, Clone, Serialize)]
pub struct FeeRate {
    pub id: i64,
    pub station_id: i64,
    pub fee_item_id: i64,
    pub fee_item_name: String,
    pub doc_kind: String,
    pub variety_id: Option<i64>,
    pub variety_name: Option<String>,
    pub provider_id: Option<i64>,
    pub provider_name: Option<String>,
    /// 0072 价格档编码/名称：同项目同维度可并存多个价格档（加工人工费按投料行选档）
    pub tier_code: String,
    pub tier_name: String,
    pub rate_fen: i64,
    pub weight_basis: Option<String>,
    pub enabled: i64,
    pub remark: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Default, Deserialize)]
pub struct FeeRateFilters {
    #[serde(default)]
    pub fee_item_id: Option<i64>,
    #[serde(default)]
    pub doc_kind: Option<String>,
    #[serde(default)]
    pub variety_id: Option<i64>,
    #[serde(default)]
    pub provider_id: Option<i64>,
    #[serde(default)]
    pub tier_code: Option<String>,
    #[serde(default)]
    pub enabled: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct FeeRateSaveInput {
    pub id: Option<i64>,
    pub fee_item_id: i64,
    #[serde(default)]
    pub doc_kind: String,
    pub variety_id: Option<i64>,
    pub provider_id: Option<i64>,
    #[serde(default)]
    pub tier_code: Option<String>,
    #[serde(default)]
    pub tier_name: Option<String>,
    pub rate_fen: i64,
    pub weight_basis: Option<String>,
    pub enabled: i64,
    pub remark: Option<String>,
    #[serde(default)]
    pub expected_updated_at: Option<String>,
}

const RATE_SELECT: &str = "SELECT r.id, r.station_id, r.fee_item_id, i.name, r.doc_kind, r.variety_id, v.name,
       r.provider_id, p.name, r.rate_fen, r.weight_basis, r.enabled, r.remark, r.created_at, r.updated_at,
       r.tier_code, r.tier_name
FROM fee_rate r
JOIN fee_item i ON i.id = r.fee_item_id
LEFT JOIN grain_variety v ON v.id = r.variety_id
LEFT JOIN fee_provider p ON p.id = r.provider_id";

fn map_rate(r: &rusqlite::Row<'_>) -> rusqlite::Result<FeeRate> {
    Ok(FeeRate {
        id: r.get(0)?, station_id: r.get(1)?, fee_item_id: r.get(2)?, fee_item_name: r.get(3)?,
        doc_kind: r.get(4)?, variety_id: r.get(5)?, variety_name: r.get(6)?,
        provider_id: r.get(7)?, provider_name: r.get(8)?, rate_fen: r.get(9)?, weight_basis: r.get(10)?,
        enabled: r.get(11)?, remark: r.get(12)?, created_at: r.get(13)?, updated_at: r.get(14)?,
        tier_code: r.get(15)?, tier_name: r.get(16)?,
    })
}

pub fn rate_list(conn: &Connection, f: FeeRateFilters, actor: &AuthProfile) -> Result<Vec<FeeRate>, String> {
    require_read(conn, actor)?;
    let sid = station_id(conn)?;
    let mut sql = format!("{RATE_SELECT} WHERE r.station_id = ?1");
    let mut vals: Vec<rusqlite::types::Value> = vec![sid.into()];
    if let Some(v) = f.fee_item_id { sql.push_str(" AND r.fee_item_id = ?"); vals.push(v.into()); }
    if let Some(v) = f.variety_id { sql.push_str(" AND r.variety_id = ?"); vals.push(v.into()); }
    if let Some(v) = f.provider_id { sql.push_str(" AND r.provider_id = ?"); vals.push(v.into()); }
    if let Some(v) = f.doc_kind.as_deref().map(clean).filter(|s| !s.is_empty()) {
        if !["inbound", "outbound", "processing"].contains(&v.as_str()) { return Err("单据方向只能为入库、出库或加工".into()); }
        sql.push_str(" AND r.doc_kind = ?"); vals.push(v.into());
    }
    if let Some(tc) = f.tier_code.as_deref().map(clean).filter(|s| !s.is_empty()) {
        sql.push_str(" AND r.tier_code = ?"); vals.push(tc.into());
    }
    if let Some(en) = f.enabled {
        if en != 0 && en != 1 { return Err("启用标记只允许 0 或 1".into()); }
        sql.push_str(" AND r.enabled = ?"); vals.push(en.into());
    }
    sql.push_str(" ORDER BY i.sort_order, r.doc_kind, COALESCE(v.sort_order, 9999), CASE WHEN r.provider_id IS NULL THEN 0 ELSE 1 END, COALESCE(p.name,''), r.tier_code, r.id");
    let mut st = conn.prepare(&sql).map_err(db_err)?;
    let rows = st.query_map(rusqlite::params_from_iter(vals), map_rate)
        .map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err);
    rows
}

pub fn rate_save(conn: &Connection, actor: &AuthProfile, input: FeeRateSaveInput) -> Result<FeeRate, String> {
    require_permission(conn, actor, "fee.manage", "维护费用费率")?;
    let sid = station_id(conn)?;
    let item = get_item(conn, sid, input.fee_item_id)?.ok_or_else(|| "所选费用项目不存在或不属于本站".to_string())?;
    let doc_kind = clean(&input.doc_kind);
    if !["", "inbound", "outbound", "processing"].contains(&doc_kind.as_str()) {
        return Err("单据方向只能留空或选择入库/出库/加工".into());
    }
    if !doc_kind.is_empty() && !scope_has(&item.doc_scope, &doc_kind) {
        return Err(format!("费用项目「{}」不适用于该单据方向", item.name));
    }
    if input.rate_fen <= 0 { return Err("单价必须大于 0".into()); }
    if ![0, 1].contains(&input.enabled) { return Err("启用标记只允许 0 或 1".into()); }
    let basis = input.weight_basis.as_deref().map(clean).filter(|s| !s.is_empty());
    if let Some(b) = basis.as_deref() {
        if !["net", "settlement"].contains(&b) { return Err("计重依据只能是净重或结算重".into()); }
    }
    let tier_code = input.tier_code.as_deref().map(clean).unwrap_or_default();
    let tier_name = input.tier_name.as_deref().map(clean).unwrap_or_default();
    if tier_code.contains(' ') || tier_code.len() > 64 {
        return Err("价格档编码不能含空格且不超过 64 个字符".into());
    }
    if tier_name.chars().count() > 64 {
        return Err("价格档名称不能超过 64 个字符".into());
    }
    let (variety_name, provider_name) = match (input.variety_id, input.provider_id) {
        (Some(vid), _) => {
            let n: String = conn.query_row("SELECT name FROM grain_variety WHERE id=?1 AND deleted_at IS NULL", params![vid], |r| r.get(0))
                .optional().map_err(db_err)?.ok_or_else(|| "所选品种不存在或已删除".to_string())?;
            (n, String::new())
        }
        _ => (String::new(), String::new()),
    };
    if let Some(pid) = input.provider_id {
        let ok: Option<String> = conn.query_row("SELECT name FROM fee_provider WHERE id=?1 AND station_id=?2", params![pid, sid], |r| r.get(0))
            .optional().map_err(db_err)?;
        if ok.is_none() { return Err("所选收款对象不存在或不属于本站".into()); }
    }
    let scope = {
        let v = if variety_name.is_empty() { "全部品种".to_string() } else { variety_name.clone() };
        let has_provider = input.provider_id.is_some();
        format!("{} {}{}{}", item.name, v, if has_provider { format!(" 对象#{}", input.provider_id.unwrap()) } else { " 通用价".into() },
            if tier_name.is_empty() { String::new() } else { format!(" [{tier_name}]") })
    };
    let _ = provider_name;
    let now = now_iso();
    let remark = input.remark.as_deref().map(clean).filter(|s| !s.is_empty());
    let id = if let Some(id) = input.id {
        let old: Option<(String, i64)> = conn.query_row("SELECT updated_at, enabled FROM fee_rate WHERE id=?1 AND station_id=?2", params![id, sid], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional().map_err(db_err)?;
        let Some((old_at, old_enabled)) = old else { return Err("费率规则不存在或不属于本站".into()); };
        if let Some(exp) = input.expected_updated_at.as_deref() {
            if exp != old_at { return Err("费率规则已被他人修改，请刷新后重新保存".into()); }
        }
        conn.execute(
            "UPDATE fee_rate SET fee_item_id=?1, doc_kind=?2, variety_id=?3, provider_id=?4, rate_fen=?5,
                weight_basis=?6, enabled=?7, remark=?8, updated_at=?9, tier_code=?12, tier_name=?13
             WHERE id=?10 AND station_id=?11",
            params![input.fee_item_id, doc_kind, input.variety_id, input.provider_id, input.rate_fen, basis,
                input.enabled, remark, now, id, sid, tier_code, tier_name],
        ).map_err(rate_save_err)?;
        audit(conn, actor, "fee.rate.update", "fee_rate", &scope, Some(&format!("启用 {}→{}，单价 {}分", old_enabled, input.enabled, input.rate_fen)), None);
        id
    } else {
        conn.execute(
            "INSERT INTO fee_rate (station_id, fee_item_id, doc_kind, variety_id, provider_id, rate_fen,
                weight_basis, enabled, remark, created_at, updated_at, tier_code, tier_name)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10,?11,?12)",
            params![sid, input.fee_item_id, doc_kind, input.variety_id, input.provider_id, input.rate_fen,
                basis, input.enabled, remark, now, tier_code, tier_name],
        ).map_err(rate_save_err)?;
        let id = conn.last_insert_rowid();
        audit(conn, actor, "fee.rate.create", "fee_rate", &scope, Some(&format!("{}分", input.rate_fen)), None);
        id
    };
    conn.query_row(&format!("{RATE_SELECT} WHERE r.id=?1 AND r.station_id=?2"), params![id, sid], map_rate).map_err(db_err)
}

fn rate_save_err(e: rusqlite::Error) -> String {
    if e.to_string().contains("uk_fee_rate_rule") {
        "本站已存在相同的启用费率规则（费用项目 + 方向 + 品种 + 适用对象 + 价格档编码）；请换一个价格档编码或先停用旧规则".into()
    } else { db_err(e) }
}

// ------------------------------------------------------------------------ 取价与试算

#[derive(Debug, Clone, Serialize)]
pub struct RateDecision {
    pub rate_fen: Option<i64>,
    pub weight_basis: Option<String>,
    pub rate_source: Option<String>,
    pub rate_id: Option<i64>,
    pub override_reason: Option<String>,
    pub message: Option<String>,
    /// 0071 计费口径：`weight` 单价×重量；`fixed` 一口价（金额＝rate_fen，与重量无关，
    /// 含项目级元/车次与登记时的本单一口价）
    pub calc_mode: String,
}

fn item_calc_mode(item: &FeeItem) -> &'static str {
    if item.calc_unit == "trip" { "fixed" } else { "weight" }
}

fn item_basis(item: &FeeItem, basis_override: Option<&str>) -> Option<String> {
    if item.calc_unit == "trip" { return None; }
    if let Some(b) = basis_override {
        if !b.is_empty() { return Some(b.to_string()); }
    }
    Some(match item.calc_unit.as_str() {
        "ton_settlement" => "settlement".into(),
        _ => "net".into(),
    })
}

/// 取价顺序：授权改价 → 对象+品种+方向 → 对象+品种 → 对象全部品种 / 方向 → 对象全部品种
///          → 通用+品种+方向 → 通用+品种 → 通用全部品种 → 费用项目默认价。
fn resolve_rate(
    conn: &Connection,
    sid: i64,
    doc_kind: &str,
    item: &FeeItem,
    variety_id: Option<i64>,
    provider_id: Option<i64>,
    override_rate: Option<(i64, Option<String>)>,
) -> Result<RateDecision, String> {
    if let Some((rate, reason)) = override_rate.as_ref() {
        if *rate <= 0 { return Err("授权改价必须大于 0".into()); }
        if reason.as_deref().map(clean).filter(|s| !s.is_empty()).is_none() {
            return Err("授权改价必须填写改价原因".into());
        }
    }
    if let Some((rate, reason)) = override_rate {
        let row: Option<(i64, Option<String>)> = conn.query_row(
            "SELECT id, weight_basis FROM fee_rate
             WHERE station_id=?1 AND fee_item_id=?2 AND enabled=1
               AND (provider_id = ?3 OR provider_id IS NULL) AND (variety_id = ?4 OR variety_id IS NULL)
               AND (doc_kind = ?5 OR doc_kind = '')
             ORDER BY CASE WHEN provider_id IS NOT NULL THEN 0 ELSE 1 END,
                      CASE WHEN variety_id IS NOT NULL THEN 0 ELSE 1 END,
                      CASE WHEN doc_kind = ?5 THEN 0 ELSE 1 END,
                      CASE WHEN tier_code = '' THEN 0 ELSE 1 END, id ASC LIMIT 1",
            params![sid, item.id, provider_id, variety_id, doc_kind],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional().map_err(db_err)?;
        return Ok(RateDecision {
            rate_fen: Some(rate),
            weight_basis: item_basis(item, row.as_ref().and_then(|x| x.1.as_deref())),
            rate_source: Some("override".into()),
            rate_id: row.map(|x| x.0),
            override_reason: Some(clean(reason.as_deref().unwrap_or(""))),
            message: None,
            calc_mode: item_calc_mode(item).into(),
        });
    }
    let hit: Option<(i64, i64, Option<String>, Option<i64>)> = conn.query_row(
        "SELECT id, rate_fen, weight_basis, provider_id FROM fee_rate
         WHERE station_id=?1 AND fee_item_id=?2 AND enabled=1
           AND ((?3 IS NOT NULL AND provider_id = ?3) OR provider_id IS NULL)
           AND ((?4 IS NOT NULL AND variety_id = ?4) OR variety_id IS NULL)
           AND (doc_kind = ?5 OR doc_kind = '')
         ORDER BY CASE WHEN provider_id IS NOT NULL THEN 0 ELSE 1 END,
                  CASE WHEN variety_id IS NOT NULL THEN 0 ELSE 1 END,
                  CASE WHEN doc_kind = ?5 THEN 0 ELSE 1 END,
                  CASE WHEN tier_code = '' THEN 0 ELSE 1 END, id ASC LIMIT 1",
        params![sid, item.id, provider_id, variety_id, doc_kind],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).optional().map_err(db_err)?;
    if let Some((rid, rate, basis, matched_provider)) = hit {
        return Ok(RateDecision {
            rate_fen: Some(rate),
            weight_basis: item_basis(item, basis.as_deref()),
            rate_source: Some(if matched_provider.is_some() { "provider_rate".into() } else { "general_rate".into() }),
            rate_id: Some(rid),
            override_reason: None,
            message: None,
            calc_mode: item_calc_mode(item).into(),
        });
    }
    if let Some(rate) = item.default_rate_fen {
        if rate > 0 {
            return Ok(RateDecision {
                rate_fen: Some(rate), weight_basis: item_basis(item, None), rate_source: Some("item_default".into()),
                rate_id: None, override_reason: None, message: None,
                calc_mode: item_calc_mode(item).into(),
            });
        }
    }
    Ok(RateDecision {
        rate_fen: None, weight_basis: item_basis(item, None), rate_source: None, rate_id: None,
        override_reason: None, message: Some(format!("未设置「{}」单价，请联系站长", item.name)),
        calc_mode: item_calc_mode(item).into(),
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct FeeEstimate {
    pub weight_01kg: Option<i64>,
    pub weight_state: String,
    pub amount_fen: i64,
    pub deduction_fen: i64,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FeeRecordDto {
    pub id: i64,
    pub station_id: i64,
    pub doc_kind: String,
    pub doc_id: i64,
    pub doc_no: String,
    pub vehicle_no: Option<String>,
    pub business_date: String,
    pub status: String,
    pub fee_item_id: i64,
    pub fee_item_name: String,
    pub is_exempt: i64,
    pub provider_id: Option<i64>,
    pub provider_name: Option<String>,
    pub variety_id: Option<i64>,
    pub variety_name: Option<String>,
    pub payer: Option<String>,
    /// 0071 计费口径：`weight` 单价×重量 / `fixed` 一口价（金额＝rate_fen）
    pub calc_mode: String,
    pub weight_basis: Option<String>,
    pub weight_01kg: Option<i64>,
    pub rate_id: Option<i64>,
    /// 0072 价格档快照：入库/出库为 ''，加工按档分组时为唯一档键
    pub rate_key: String,
    pub rate_source: Option<String>,
    pub rate_fen: Option<i64>,
    pub override_reason: Option<String>,
    pub amount_fen: i64,
    pub deduction_fen: i64,
    pub operator_id: i64,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
    pub remark: Option<String>,
    pub paid_fen: i64,
    pub unpaid_fen: i64,
    pub payment_status: String,
}

const RECORD_SELECT: &str = "SELECT r.id, r.station_id, r.doc_kind, r.doc_id, r.doc_no, r.business_date, r.status,
       r.fee_item_id, r.fee_item_name, r.is_exempt, r.provider_id, r.provider_name, r.variety_id, r.variety_name,
        r.payer, r.weight_basis, r.weight_01kg, r.rate_id, r.rate_source, r.rate_fen, r.override_reason,
        r.amount_fen, r.deduction_fen, r.operator_id, r.version,
        r.created_at, r.updated_at, r.remark,
        COALESCE((SELECT SUM(d.amount_fen) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id
                   WHERE d.fee_record_id = r.id AND p.status='normal'), 0) AS paid_fen,
        CASE r.doc_kind
             WHEN 'inbound' THEN (SELECT o.vehicle_no FROM weigh_order o WHERE o.id = r.doc_id)
             WHEN 'outbound' THEN (SELECT o.vehicle_no FROM outbound_order o WHERE o.id = r.doc_id)
             ELSE NULL END AS vehicle_no,
        r.calc_mode, r.rate_key
FROM fee_record r";

fn payment_status_of(amount: i64, paid: i64) -> &'static str {
    if paid <= 0 { "unpaid" } else if paid >= amount { "paid" } else { "partial" }
}

fn map_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<FeeRecordDto> {
    let amount: i64 = r.get(21)?;
    let paid: i64 = r.get(28)?;
    Ok(FeeRecordDto {
        id: r.get(0)?, station_id: r.get(1)?, doc_kind: r.get(2)?, doc_id: r.get(3)?, doc_no: r.get(4)?,
        business_date: r.get(5)?, status: r.get(6)?, fee_item_id: r.get(7)?, fee_item_name: r.get(8)?,
        is_exempt: r.get(9)?, provider_id: r.get(10)?, provider_name: r.get(11)?, variety_id: r.get(12)?,
        variety_name: r.get(13)?, payer: r.get(14)?, weight_basis: r.get(15)?, weight_01kg: r.get(16)?,
        rate_id: r.get(17)?, rate_source: r.get(18)?, rate_fen: r.get(19)?, override_reason: r.get(20)?,
        amount_fen: amount, deduction_fen: r.get(22)?, operator_id: r.get(23)?,
        version: r.get(24)?, created_at: r.get(25)?, updated_at: r.get(26)?,
        remark: r.get(27)?, paid_fen: paid, unpaid_fen: (amount - paid).max(0),
        payment_status: payment_status_of(amount, paid).to_string(), vehicle_no: r.get(29)?,
        calc_mode: r.get(30)?, rate_key: r.get(31)?,
    })
}

fn get_record_for(conn: &Connection, doc_kind: &str, doc_id: i64, item_id: i64) -> Result<Option<FeeRecordDto>, String> {
    conn.query_row(
        &format!("{RECORD_SELECT} WHERE r.doc_kind=?1 AND r.doc_id=?2 AND r.fee_item_id=?3 AND r.rate_key=''"),
        params![doc_kind, doc_id, item_id], map_record,
    ).optional().map_err(db_err)
}

fn get_records_for(conn: &Connection, doc_kind: &str, doc_id: i64, item_id: Option<i64>) -> Result<Vec<FeeRecordDto>, String> {
    let mut sql = format!("{RECORD_SELECT} WHERE r.doc_kind=?1 AND r.doc_id=?2");
    let mut vals: Vec<rusqlite::types::Value> = vec![doc_kind.to_string().into(), doc_id.into()];
    if let Some(iid) = item_id {
        sql.push_str(" AND r.fee_item_id=?");
        vals.push(iid.into());
    }
    sql.push_str(" ORDER BY r.id");
    let mut st = conn.prepare(&sql).map_err(db_err)?;
    let rows = st.query_map(rusqlite::params_from_iter(vals), map_record)
        .map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err);
    rows
}

fn get_record_by_id(conn: &Connection, id: i64) -> Result<Option<FeeRecordDto>, String> {
    conn.query_row(&format!("{RECORD_SELECT} WHERE r.id=?1"), params![id], map_record).optional().map_err(db_err)
}

struct DocFact {
    doc_kind: String,
    doc_id: i64,
    station_id: i64,
    doc_no: String,
    business_date: String,
    status: String,
    variety_id: Option<i64>,
    variety_name: Option<String>,
    vehicle_no: Option<String>,
    net_weight_01kg: Option<i64>,
    settlement_weight_01kg: Option<i64>,
    open: bool,
    close_hint: &'static str,
}

fn load_doc(conn: &Connection, doc_kind: &str, doc_id: i64) -> Result<Option<DocFact>, String> {
    match doc_kind {
        "inbound" => conn.query_row(
            "SELECT o.id, o.station_id, o.order_no, o.business_date, o.status, o.variety_id, v.name,
                    o.vehicle_no, o.net_weight_01kg, o.settlement_weight_01kg
             FROM weigh_order o LEFT JOIN grain_variety v ON v.id = o.variety_id WHERE o.id = ?1",
            params![doc_id],
            |r| {
                let status: String = r.get(4)?;
                let open = !matches!(status.as_str(), "voided" | "rejected" | "settled" | "paid" | "archived" | "reversed");
                Ok(DocFact {
                    doc_kind: "inbound".into(), doc_id: r.get(0)?, station_id: r.get(1)?, doc_no: r.get(2)?,
                    business_date: r.get(3)?, status, variety_id: r.get(5)?, variety_name: r.get(6)?,
                    vehicle_no: r.get(7)?, net_weight_01kg: r.get(8)?, settlement_weight_01kg: r.get(9)?,
                    open, close_hint: "卸货费用",
                })
            },
        ).optional().map_err(db_err),
        "outbound" => conn.query_row(
            "SELECT o.id, o.station_id, o.order_no, o.business_date, o.status, o.variety_id, v.name,
                    o.vehicle_no, o.net_weight_01kg
             FROM outbound_order o LEFT JOIN grain_variety v ON v.id = o.variety_id WHERE o.id = ?1",
            params![doc_id],
            |r| {
                let status: String = r.get(4)?;
                let open = status == "draft";
                Ok(DocFact {
                    doc_kind: "outbound".into(), doc_id: r.get(0)?, station_id: r.get(1)?, doc_no: r.get(2)?,
                    business_date: r.get(3)?, status, variety_id: r.get(5)?, variety_name: r.get(6)?,
                    vehicle_no: r.get(7)?, net_weight_01kg: r.get(8)?, settlement_weight_01kg: None,
                    open, close_hint: "出库费用",
                })
            },
        ).optional().map_err(db_err),
        "processing" => {
            // processing_order 不冗余 station_id（v1 单站），按当前启用站点归属；
            // 计费重量＝投入合计（按投料行价格档拆分见 processing_fee_groups）。
            let sid = station_id(conn)?;
            conn.query_row(
                "SELECT id, processing_no, business_date, status, total_input_01kg
                   FROM processing_order WHERE id = ?1",
                params![doc_id],
                |r| {
                    let status: String = r.get(3)?;
                    Ok(DocFact {
                        doc_kind: "processing".into(), doc_id: r.get(0)?, station_id: sid,
                        doc_no: r.get(1)?, business_date: r.get(2)?, status: status.clone(),
                        variety_id: None, variety_name: None, vehicle_no: None,
                        net_weight_01kg: Some(r.get(4)?), settlement_weight_01kg: None,
                        open: status == "draft", close_hint: "加工人工费",
                    })
                },
            ).optional().map_err(db_err)
        }
        _ => Err("单据类型只能为入库、出库或加工".into()),
    }
}

fn calc_estimate(
    item: &FeeItem,
    rate: &RateDecision,
    doc: &DocFact,
    weights: Option<(Option<i64>, Option<i64>)>,
    payer: Option<&str>,
) -> FeeEstimate {
    let (net, settle) = weights.unwrap_or((doc.net_weight_01kg, doc.settlement_weight_01kg));
    if rate.rate_fen.is_none() {
        return FeeEstimate {
            weight_01kg: None, weight_state: "no_rate".into(), amount_fen: 0, deduction_fen: 0,
            message: rate.message.clone().or_else(|| Some(format!("未设置「{}」单价，请联系站长", item.name))),
        };
    }
    let rate_fen = rate.rate_fen.unwrap_or(0);
    if rate.calc_mode == "fixed" {
        // 一口价/按车次：无需重量，待称重也可预估；金额＝本单总价
        let amount = rate_fen;
        let ded = if payer == Some("counterparty") { amount } else { 0 };
        return FeeEstimate { weight_01kg: None, weight_state: "ready".into(), amount_fen: amount, deduction_fen: ded, message: None };
    }
    let basis = rate.weight_basis.clone().unwrap_or_else(|| item_basis(item, None).unwrap_or_else(|| "net".into()));
    let (weight, waiting_msg) = if basis == "settlement" && doc.doc_kind == "inbound" {
        match settle {
            Some(w) if w > 0 => (Some(w), None),
            _ => (None, Some("待结算（按结算重量计费）".to_string())),
        }
    } else if doc.doc_kind == "outbound" && basis == "settlement" {
        match net {
            Some(w) if w > 0 => (Some(w), None),
            _ => (None, Some("待称重".to_string())),
        }
    } else {
        match net {
            Some(w) if w > 0 => (Some(w), None),
            _ => (None, Some("待称重".to_string())),
        }
    };
    let Some(w) = weight else {
        return FeeEstimate {
            weight_01kg: None,
            weight_state: if basis == "settlement" && doc.doc_kind == "inbound" { "awaiting_settlement".into() } else { "awaiting_weigh".into() },
            amount_fen: 0, deduction_fen: 0, message: waiting_msg,
        };
    };
    let amount = amount_fen(w, rate_fen);
    let ded = if payer == Some("counterparty") { amount } else { 0 };
    FeeEstimate { weight_01kg: Some(w), weight_state: "ready".into(), amount_fen: amount, deduction_fen: ded, message: None }
}

#[derive(Debug, Clone, Serialize)]
pub struct FeeItemView {
    pub item: FeeItem,
    pub record: Option<FeeRecordDto>,
    pub rate: RateDecision,
    pub estimate: FeeEstimate,
}

#[derive(Debug, Clone, Serialize)]
pub struct FeeDocView {
    pub doc_kind: String,
    pub doc_id: i64,
    pub doc_no: String,
    pub business_date: String,
    pub status: String,
    pub open: bool,
    pub items: Vec<FeeItemView>,
}

#[derive(Debug, Default, Deserialize)]
pub struct FeeDocRef {
    pub doc_kind: String,
    pub doc_id: i64,
}

fn view_item_for(
    conn: &Connection,
    doc: &DocFact,
    item: &FeeItem,
    record: Option<FeeRecordDto>,
    weights: Option<(Option<i64>, Option<i64>)>,
) -> Result<FeeItemView, String> {
    let sid = doc.station_id;
    let (rate, estimate) = match &record {
        // 已随结算落定的行：直接展示落库金额，不再试算
        Some(r) if r.status == "recorded" && !doc.open => {
            let rd = RateDecision {
                rate_fen: r.rate_fen, weight_basis: r.weight_basis.clone(), rate_source: r.rate_source.clone(),
                rate_id: r.rate_id, override_reason: r.override_reason.clone(), message: None,
                calc_mode: r.calc_mode.clone(),
            };
            let est = FeeEstimate {
                weight_01kg: r.weight_01kg,
                weight_state: if r.is_exempt == 1 { "exempt".into() } else { "ready".into() },
                amount_fen: r.amount_fen, deduction_fen: r.deduction_fen, message: None,
            };
            (rd, est)
        }
        Some(r) if r.status == "exempt" => {
            let rd = RateDecision { rate_fen: None, weight_basis: item_basis(item, None), rate_source: None, rate_id: None, override_reason: None, message: None, calc_mode: item_calc_mode(item).into() };
            let est = FeeEstimate { weight_01kg: None, weight_state: "exempt".into(), amount_fen: 0, deduction_fen: 0, message: None };
            (rd, est)
        }
        Some(r) => {
            let rd = if r.rate_source.is_some() && r.rate_fen.is_some() {
                RateDecision { rate_fen: r.rate_fen, weight_basis: if r.calc_mode == "fixed" { None } else { r.weight_basis.clone().or_else(|| item_basis(item, None)) }, rate_source: r.rate_source.clone(), rate_id: r.rate_id, override_reason: r.override_reason.clone(), message: None, calc_mode: r.calc_mode.clone() }
            } else if r.rate_source.as_deref() == Some("override") {
                let ov = r.rate_fen.map(|v| (v, r.override_reason.clone()));
                resolve_rate(conn, sid, &doc.doc_kind, item, r.variety_id.or(doc.variety_id), r.provider_id, ov)?
            } else {
                resolve_rate(conn, sid, &doc.doc_kind, item, r.variety_id.or(doc.variety_id), r.provider_id, None)?
            };
            let est = calc_estimate(item, &rd, doc, weights, r.payer.as_deref());
            (rd, est)
        }
        None => {
            let rd = resolve_rate(conn, sid, &doc.doc_kind, item, doc.variety_id, None, None)?;
            let est = calc_estimate(item, &rd, doc, weights, Some(item.default_payer.as_str()));
            (rd, est)
        }
    };
    Ok(FeeItemView { item: item.clone(), record: record.clone(), rate, estimate })
}

/// 加工单按投料行价格档分组的计费重量与取价结果（0072）。
///
/// 一条投料行的价格档来源：显式选中 `fee_rate.id` 优先；未选则按费用项目默认规则/默认价取。
/// 同一「费用项目 × 价格档」的投料重量合并，完工时各出一条 `fee_record`。
#[derive(Debug, Clone, Serialize)]
pub struct ProcessingFeeGroup {
    pub fee_item_id: i64,
    pub fee_item_name: String,
    pub rate_id: Option<i64>,
    pub rate_key: String,
    pub rate_fen: Option<i64>,
    pub weight_basis: Option<String>,
    pub rate_source: Option<String>,
    pub tier_name: Option<String>,
    pub weight_01kg: i64,
}

fn processing_items(conn: &Connection, sid: i64) -> Result<Vec<FeeItem>, String> {
    let mut st = conn.prepare(&format!("{ITEM_SELECT} WHERE station_id=?1 AND (',' || doc_scope || ',') LIKE '%,processing,%' AND enabled=1 ORDER BY sort_order, id")).map_err(db_err)?;
    let rows = st.query_map([sid], map_item).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err);
    rows
}

struct InputRate {
    fee_item_id: i64,
    rate_fen: i64,
    weight_basis: Option<String>,
    doc_kind: String,
    enabled: i64,
    station_id: i64,
    tier_name: String,
    provider_id: Option<i64>,
}

/// 加工单参与本单计费的费用项目 id：已登记收款对象、或标了免收的记录。
/// 一张加工单可以同时登记多个费用项目（装车费 + 加工人工费…），各算各的。
fn processing_participants(conn: &Connection, doc_id: i64) -> Result<Vec<i64>, String> {
    let mut st = conn.prepare(
        "SELECT DISTINCT fee_item_id FROM fee_record
          WHERE doc_kind='processing' AND doc_id=?1 AND status<>'voided'",
    ).map_err(db_err)?;
    let rows = st.query_map(params![doc_id], |r| r.get::<_, i64>(0))
        .map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    Ok(rows)
}

/// 本单投料行引用的价格档分别属于哪些费用项目
fn processing_tier_items(conn: &Connection, doc_id: i64) -> Result<Vec<i64>, String> {
    let mut st = conn.prepare(
        "SELECT DISTINCT r.fee_item_id FROM processing_input i
           JOIN fee_rate r ON r.id = i.fee_rate_id
          WHERE i.processing_id = ?1",
    ).map_err(db_err)?;
    let rows = st.query_map(params![doc_id], |r| r.get::<_, i64>(0))
        .map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    Ok(rows)
}

/// 加工单的费用分组：按「费用项目 × 价格档」汇总投料净重。
///
/// 口径（前端 estimates 同口径，改一处要两处一起改）：
///   · 投料行显式选了价格档 → 该行重量归入「该档所属的费用项目」；
///   · 没选档的行 → 归入参与项目里排序最靠前的那个，按它的费率规则取价；
///   · 参与项目若没有任何行归入（如「装车费」这类与档位无关的按吨费用）
///     → 按本单投入合计整单计一次。
///
/// `participants`：
///   · `None`＝不限：行里的档归它自己的项目，没选档的行归排序最前的可用项目；
///   · `Some(集合)`＝本单登记了哪些项目：行里的档若不在集合里，按 `strict` 处理。
/// `strict` 为真（写单路径）：档所属项目没登记就直接报错让人改；
/// 为假（读单路径）：这类行不参与归属——它对应的项目本来就没登记，不该炸掉整张单的详情。
pub fn processing_fee_groups(conn: &Connection, sid: i64, doc_id: i64, participants: Option<&[i64]>, strict: bool) -> Result<Vec<ProcessingFeeGroup>, String> {
    let items = processing_items(conn, sid)?;
    let item_map: std::collections::BTreeMap<i64, &FeeItem> = items.iter().map(|i| (i.id, i)).collect();
    let part: Vec<&FeeItem> = items.iter().filter(|i| participants.map(|s| s.contains(&i.id)).unwrap_or(false)).collect();
    let default_item = match participants {
        Some(set) if set.is_empty() => None,
        Some(_) => part.first().copied(),
        None => items.first(),
    };
    let mut st = conn.prepare(
        "SELECT i.variety_id, i.weight_01kg, i.fee_rate_id,
                fr.fee_item_id, fr.rate_fen, fr.weight_basis, fr.doc_kind, fr.enabled, fr.station_id,
                fr.tier_name, fr.provider_id
           FROM processing_input i
           LEFT JOIN fee_rate fr ON fr.id = i.fee_rate_id
          WHERE i.processing_id = ?1 ORDER BY i.sort_order, i.id",
    ).map_err(db_err)?;
    struct InputLine {
        variety_id: i64,
        weight_01kg: i64,
        rate_id: Option<i64>,
        rate: Option<InputRate>,
    }
    let lines: Vec<InputLine> = st
        .query_map(params![doc_id], |r| {
            let rate_id: Option<i64> = r.get(2)?;
            let rate = if rate_id.is_some() {
                Some(InputRate {
                    fee_item_id: r.get(3)?, rate_fen: r.get(4)?, weight_basis: r.get(5)?,
                    doc_kind: r.get(6)?, enabled: r.get(7)?, station_id: r.get(8)?,
                    tier_name: r.get(9)?, provider_id: r.get(10)?,
                })
            } else { None };
            Ok(InputLine { variety_id: r.get(0)?, weight_01kg: r.get(1)?, rate_id, rate })
        })
        .map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;

    let mut groups: Vec<ProcessingFeeGroup> = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let (item, rid, rate_fen, basis, source, key, tier_name): (&FeeItem, Option<i64>, Option<i64>, Option<String>, Option<String>, String, String) = match &line.rate {
            Some(fr) => {
                if fr.station_id != sid || fr.enabled != 1 || !matches!(fr.doc_kind.as_str(), "" | "processing") {
                    return Err(format!("投入第 {} 行选择的价格档不存在、已停用或不属于本站", idx + 1));
                }
                let Some(item) = item_map.get(&fr.fee_item_id) else {
                    return Err(format!("投入第 {} 行选择的价格档不属于可用的加工费用项目", idx + 1));
                };
                if let Some(set) = participants {
                    if !set.contains(&item.id) {
                        if strict {
                            return Err(format!("投入第 {} 行的价格档属于费用项目「{}」，但本单没有登记它", idx + 1, item.name));
                        }
                        continue;
                    }
                }
                let rid = line.rate_id;
                let source = if fr.provider_id.is_some() { "provider_rate" } else { "general_rate" };
                (item, rid, Some(fr.rate_fen), fr.weight_basis.clone().or_else(|| Some("net".into())),
                    Some(source.into()), format!("r:{}", rid.unwrap_or(0)), fr.tier_name.clone())
            }
            None => {
                let Some(di) = default_item else { continue };
                let decision = resolve_rate(conn, sid, "processing", di, Some(line.variety_id), None, None)?;
                let key = match decision.rate_id {
                    Some(rid) => format!("r:{rid}"),
                    None => format!("d:{}", decision.rate_fen.unwrap_or(0)),
                };
                let tier = match decision.rate_id {
                    Some(rid) => conn.query_row("SELECT tier_name FROM fee_rate WHERE id=?1", params![rid], |r| r.get(0)).optional().map_err(db_err)?.unwrap_or_default(),
                    None => String::new(),
                };
                (di, decision.rate_id, decision.rate_fen,
                    decision.weight_basis.or_else(|| Some("net".into())), decision.rate_source, key, tier)
            }
        };
        match groups.iter_mut().find(|g| g.fee_item_id == item.id && g.rate_key == key) {
            Some(g) => g.weight_01kg += line.weight_01kg,
            None => groups.push(ProcessingFeeGroup {
                fee_item_id: item.id, fee_item_name: item.name.clone(), rate_id: rid, rate_key: key,
                rate_fen, weight_basis: basis, rate_source: source,
                tier_name: if tier_name.is_empty() { None } else { Some(tier_name) }, weight_01kg: line.weight_01kg,
            }),
        }
    }
    // 参与本单却没有任何行归入的项目（装车费这类与价格档无关的按吨费用）：
    // 按本单投入合计整单计一次，价取它自己的费率规则
    let total_input: i64 = lines.iter().map(|l| l.weight_01kg).sum();
    for item in &part {
        if groups.iter().any(|g| g.fee_item_id == item.id) { continue; }
        let decision = resolve_rate(conn, sid, "processing", item, None, None, None)?;
        let key = match decision.rate_id {
            Some(rid) => format!("r:{rid}"),
            None => format!("d:{}", decision.rate_fen.unwrap_or(0)),
        };
        let tier_name = match decision.rate_id {
            Some(rid) => conn.query_row("SELECT tier_name FROM fee_rate WHERE id=?1", params![rid], |r| r.get(0)).optional().map_err(db_err)?.unwrap_or_default(),
            None => String::new(),
        };
        groups.push(ProcessingFeeGroup {
            fee_item_id: item.id, fee_item_name: item.name.clone(), rate_id: decision.rate_id, rate_key: key,
            rate_fen: decision.rate_fen, weight_basis: decision.weight_basis.or_else(|| Some("net".into())),
            rate_source: decision.rate_source,
            tier_name: if tier_name.is_empty() { None } else { Some(tier_name) }, weight_01kg: total_input,
        });
    }
    Ok(groups)
}

fn processing_doc_view(conn: &Connection, doc: &DocFact) -> Result<FeeDocView, String> {
    let records = get_records_for(conn, "processing", doc.doc_id, None)?;
    let mut part: Vec<i64> = records.iter().filter(|r| r.status != "voided").map(|r| r.fee_item_id).collect();
    for extra in processing_tier_items(conn, doc.doc_id)? {
        if !part.contains(&extra) { part.push(extra); }
    }
    let part = if part.is_empty() { None } else { Some(part.as_slice()) };
    let groups = processing_fee_groups(conn, doc.station_id, doc.doc_id, part, false)?;
    let items: std::collections::BTreeMap<i64, FeeItem> = conn
        .prepare(&format!("{ITEM_SELECT} WHERE station_id=?1")).map_err(db_err)?
        .query_map([doc.station_id], map_item).map_err(db_err)?
        .collect::<Result<Vec<_>, _>>().map_err(db_err)?
        .into_iter().map(|i| (i.id, i)).collect();
    let mut views: Vec<FeeItemView> = Vec::new();
    let mut matched = std::collections::BTreeSet::new();
    for g in &groups {
        let Some(item) = items.get(&g.fee_item_id) else { continue };
        let rec = records.iter().find(|r| r.fee_item_id == g.fee_item_id && r.rate_key == g.rate_key && r.status != "voided");
        if let Some(r) = rec { matched.insert(r.id); }
        let exempt = rec.is_some_and(|r| r.status == "exempt");
        let rate_fen = rec.and_then(|r| r.rate_fen).or(g.rate_fen);
        let rate = RateDecision {
            rate_fen, rate_id: rec.and_then(|r| r.rate_id).or(g.rate_id),
            weight_basis: rec.and_then(|r| r.weight_basis.clone()).or_else(|| g.weight_basis.clone()),
            rate_source: rec.and_then(|r| r.rate_source.clone()).or_else(|| g.rate_source.clone()),
            override_reason: rec.and_then(|r| r.override_reason.clone()),
            message: if rate_fen.is_none() { Some(format!("未设置「{}」单价，请联系站长", item.name)) } else { None },
            calc_mode: rec.map(|r| r.calc_mode.clone()).unwrap_or_else(|| "weight".into()),
        };
        let amount = rec.map(|r| r.amount_fen).unwrap_or_else(|| rate_fen.map(|rf| amount_fen(g.weight_01kg, rf)).unwrap_or(0));
        let deduction = rec.map(|r| r.deduction_fen).unwrap_or_else(|| {
            if rec.and_then(|r| r.payer.as_deref()).or(Some(item.default_payer.as_str())) == Some("counterparty") { amount } else { 0 }
        });
        views.push(FeeItemView {
            item: item.clone(), record: rec.cloned(), rate,
            estimate: FeeEstimate {
                weight_01kg: Some(g.weight_01kg),
                weight_state: if exempt { "exempt".into() } else { "ready".into() },
                amount_fen: amount, deduction_fen: deduction, message: None,
            },
        });
    }
    // 免收/改档前留下的非作废记录也要能看见，不能凭空消失
    for r in records.iter().filter(|r| r.status != "voided" && !matched.contains(&r.id)) {
        let Some(item) = items.get(&r.fee_item_id) else { continue };
        let rate = RateDecision {
            rate_fen: r.rate_fen, weight_basis: r.weight_basis.clone(), rate_source: r.rate_source.clone(),
            rate_id: r.rate_id, override_reason: r.override_reason.clone(), message: None,
            calc_mode: r.calc_mode.clone(),
        };
        views.push(FeeItemView {
            item: item.clone(), record: Some(r.clone()), rate,
            estimate: FeeEstimate {
                weight_01kg: r.weight_01kg,
                weight_state: if r.status == "exempt" { "exempt".into() } else { "ready".into() },
                amount_fen: r.amount_fen, deduction_fen: r.deduction_fen, message: None,
            },
        });
    }
    Ok(FeeDocView {
        doc_kind: doc.doc_kind.clone(), doc_id: doc.doc_id, doc_no: doc.doc_no.clone(),
        business_date: doc.business_date.clone(), status: doc.status.clone(), open: doc.open, items: views,
    })
}

pub fn get_doc_view(conn: &Connection, actor: &AuthProfile, doc_kind: &str, doc_id: i64) -> Result<Option<FeeDocView>, String> {
    require_read(conn, actor)?;
    let Some(doc) = load_doc(conn, doc_kind, doc_id)? else { return Ok(None); };
    if doc.station_id != station_id(conn)? {
        return Ok(None);
    }
    if doc_kind == "processing" {
        return Ok(Some(processing_doc_view(conn, &doc)?));
    }
    let mut st = conn.prepare(&format!("{ITEM_SELECT} WHERE station_id=?1 ORDER BY sort_order, id")).map_err(db_err)?;
    let all_items = st.query_map([doc.station_id], map_item).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    let mut items = Vec::new();
    for item in all_items {
        if !scope_has(&item.doc_scope, doc_kind) { continue; }
        let rec = get_record_for(conn, doc_kind, doc_id, item.id)?;
        let has_active_record = rec.as_ref().is_some_and(|r| r.status != "voided");
        if item.enabled != 1 && !has_active_record { continue; }
        items.push(view_item_for(conn, &doc, &item, rec, None)?);
    }
    Ok(Some(FeeDocView {
        doc_kind: doc.doc_kind.clone(), doc_id: doc.doc_id, doc_no: doc.doc_no.clone(),
        business_date: doc.business_date.clone(), status: doc.status.clone(), open: doc.open, items,
    }))
}

pub fn preview(conn: &Connection, actor: &AuthProfile, input: FeePreviewInput) -> Result<FeeDocView, String> {
    require_read(conn, actor)?;
    let Some(doc) = load_doc(conn, &input.doc_kind, input.doc_id)? else {
        return Err("单据不存在".into());
    };
    let mut view = get_doc_view(conn, actor, &input.doc_kind, input.doc_id)?.ok_or_else(|| "单据不存在".to_string())?;
    if input.doc_kind == "processing" {
        // 加工按投料行价格档分组算钱，各档重量取自 processing_input，不用单据总重覆盖
        return Ok(view);
    }
    let weights = (
        input.weight_01kg.or(doc.net_weight_01kg),
        input.settlement_weight_01kg.or(doc.settlement_weight_01kg),
    );
    // 单据开放中才按最新重量试算；已结算/已作废的单展示落库值，不再随入参变动
    if view.open {
        for iv in view.items.iter_mut() {
            if iv.record.as_ref().is_some_and(|r| r.status != "recorded") { continue; }
            if iv.record.as_ref().is_some_and(|r| r.is_exempt == 1) { continue; }
            iv.estimate = calc_estimate(&iv.item, &iv.rate, &doc, Some(weights), iv.record.as_ref().and_then(|r| r.payer.as_deref()).or(Some(iv.item.default_payer.as_str())));
        }
    }
    Ok(view)
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct FeePreviewInput {
    pub doc_kind: String,
    pub doc_id: i64,
    #[serde(default)]
    pub weight_01kg: Option<i64>,
    #[serde(default)]
    pub settlement_weight_01kg: Option<i64>,
}

// ------------------------------------------------------------------------ 指派与建单/结算钩子

fn validate_provider(conn: &Connection, sid: i64, pid: i64) -> Result<(String, i64), String> {
    let found: Option<(String, i64)> = conn.query_row(
        "SELECT name, enabled FROM fee_provider WHERE id=?1 AND station_id=?2",
        params![pid, sid], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional().map_err(db_err)?;
    match found {
        None => Err("所选收款对象不存在或不属于本站".into()),
        Some((name, 0)) => Err(format!("收款对象「{name}」已停用，不能承接新单；存量欠款仍可结算付款")),
        Some((name, _)) => Ok((name, 1)),
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct FeeCreateAssignment {
    pub fee_item_id: i64,
    #[serde(default)]
    pub exempt: bool,
    #[serde(default)]
    pub provider_id: Option<i64>,
    /// 加工单制单/改草稿时随单落的本单授权改价（按价格档 rate_key 逐条）；入库/出库忽略。
    /// 有值即须 fee.rate_override 权限＋override_reason，语义与台账「改单价」完全同一条链。
    #[serde(default)]
    pub rate_overrides: Vec<FeeRateOverride>,
    #[serde(default)]
    pub override_reason: Option<String>,
}

/// 本单某「项目×价格档」的授权改价（分/吨）。rate_key 与 fee_record.rate_key 同式：
/// 显式档 `r:{fee_rate.id}`，默认取价 `d:{rate_fen}`。
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FeeRateOverride {
    pub rate_key: String,
    pub rate_fen: i64,
}

#[derive(Debug, Deserialize)]
pub struct FeeAssignInput {
    pub doc_kind: String,
    pub doc_id: i64,
    pub fee_item_id: i64,
    pub expected_version: i64,
    #[serde(default)]
    pub exempt: bool,
    #[serde(default)]
    pub provider_id: Option<i64>,
    #[serde(default)]
    pub override_rate_fen: Option<i64>,
    #[serde(default)]
    pub override_reason: Option<String>,
    /// 0071 本单一口价（分）：一车不论重量按此总价计费。须 fee.rate_override＋原因，
    /// 与 override_rate_fen 二选一；免收行不允许。
    #[serde(default)]
    pub fixed_amount_fen: Option<i64>,
    /// 加工单逐条改价时指明目标价格档记录（fee_record.rate_key）；入库/出库忽略此字段。
    #[serde(default)]
    pub rate_key: Option<String>,
    #[serde(default)]
    pub remark: Option<String>,
}

/// 复核建单时带来的费用选择（取号之前调用，避免消耗流水号）。
pub fn check_create_assignments(conn: &Connection, doc_kind: &str, assignments: Option<&[FeeCreateAssignment]>) -> Result<(), String> {
    if doc_kind != "inbound" && doc_kind != "outbound" {
        return Err("单据类型只能为入库或出库".into());
    }
    let sid = station_id(conn)?;
    let list = assignments.unwrap_or(&[]);
    let mut seen = BTreeSet::new();
    for a in list {
        if !seen.insert(a.fee_item_id) { return Err("同一费用项目只能提交一次选择".into()); }
        let Some(item) = get_item(conn, sid, a.fee_item_id)? else {
            return Err("所选费用项目不存在或不属于本站".into());
        };
        if item.enabled != 1 || !scope_has(&item.doc_scope, doc_kind) {
            return Err(format!("费用项目「{}」当前不可用于{}单", item.name, if doc_kind == "inbound" { "入库" } else { "出库" }));
        }
        if a.exempt {
            if item.allow_exempt != 1 { return Err(format!("费用项目「{}」不允许免收", item.name)); }
        } else {
            let pid = a.provider_id.ok_or_else(|| format!("费用项目「{}」必须选择收款对象", item.name))?;
            validate_provider(conn, sid, pid)?;
        }
    }
    // 开启「建单必填」且适用该单据方向的费用项目必须已选
    let mut st = conn.prepare(&format!("{ITEM_SELECT} WHERE station_id=?1 AND enabled=1 AND required_on_create=1 ORDER BY sort_order, id")).map_err(db_err)?;
    let required = st.query_map([sid], map_item).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    for item in required {
        if !scope_has(&item.doc_scope, doc_kind) { continue; }
        let Some(pick) = list.iter().find(|a| a.fee_item_id == item.id) else {
            return Err(format!("本站费用项目「{}」为建单必填：请先选择收款对象（或免收）再制单", item.name));
        };
        if !pick.exempt && pick.provider_id.is_none() {
            return Err(format!("本站费用项目「{}」为建单必填：请先选择收款对象（或免收）再制单", item.name));
        }
    }
    Ok(())
}

/// 建单 / 改草稿时落费用记录（0070 起登记即生效，没有「待确认」中间态）：
/// - 每个启用且适用该单据方向的费用项目各一条 recorded；
/// - `create_missing=true`（新建单）时，未选的费用项目也建 unset 占位；
/// - 有选择（收款对象或免收）的项直接落到记录并锁定当时取到的单价；
/// - 免收选择落 exempt；已随单据作废的记录不动。
pub fn on_doc_created(
    conn: &Connection,
    actor: &AuthProfile,
    doc_kind: &str,
    doc_id: i64,
    doc_no: &str,
    business_date: &str,
    variety_id: Option<i64>,
    assignments: Option<&[FeeCreateAssignment]>,
    create_missing: bool,
) -> Result<(), String> {
    let sid = station_id(conn)?;
    let variety_name: Option<String> = match variety_id {
        Some(v) => conn.query_row("SELECT name FROM grain_variety WHERE id=?1", params![v], |r| r.get(0)).optional().map_err(db_err)?,
        None => None,
    };
    let mut st = conn.prepare(&format!("{ITEM_SELECT} WHERE station_id=?1 AND enabled=1 ORDER BY sort_order, id")).map_err(db_err)?;
    let all_items = st.query_map([sid], map_item).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    let now = now_iso();
    for item in all_items {
        if !scope_has(&item.doc_scope, doc_kind) { continue; }
        let pick = assignments.and_then(|list| list.iter().find(|a| a.fee_item_id == item.id));
        let existing = get_record_for(conn, doc_kind, doc_id, item.id)?;
        if let Some(r) = existing {
            if r.status == "voided" { continue; }
            let Some(a) = pick else { continue; };
            if a.exempt {
                if item.allow_exempt != 1 { return Err(format!("费用项目「{}」不允许免收", item.name)); }
                conn.execute(
                    "UPDATE fee_record SET is_exempt=1, provider_id=NULL, provider_name=NULL, payer=NULL,
                        weight_basis=NULL, rate_id=NULL, rate_source=NULL, rate_fen=NULL, override_reason=NULL,
                        calc_mode='weight', variety_id=?1, variety_name=?2, version=version+1, updated_at=?3 WHERE id=?4 AND version=?5",
                    params![variety_id, variety_name, now, r.id, r.version],
                ).map_err(db_err)?;
            } else {
                let pid = a.provider_id.ok_or_else(|| format!("费用项目「{}」必须选择收款对象", item.name))?;
                let (pname, _) = validate_provider(conn, sid, pid)?;
                let decision = resolve_rate(conn, sid, doc_kind, &item, variety_id, Some(pid), None)?;
                conn.execute(
                    "UPDATE fee_record SET is_exempt=0, provider_id=?1, provider_name=?2, variety_id=?3,
                        variety_name=?4, payer=?5, weight_basis=?6, rate_id=?7, rate_source=?8, rate_fen=?9,
                        calc_mode=?13, override_reason=NULL, version=version+1, updated_at=?10 WHERE id=?11 AND version=?12",
                    params![pid, pname, variety_id, variety_name, item.default_payer, decision.weight_basis,
                        decision.rate_id, decision.rate_source, decision.rate_fen, now, r.id, r.version, decision.calc_mode],
                ).map_err(db_err)?;
            }
            continue;
        }
        if !create_missing && pick.is_none() { continue; }
        let is_exempt = pick.is_some_and(|a| a.exempt);
        let provider_id = if is_exempt { None } else { pick.and_then(|a| a.provider_id) };
        if is_exempt && item.allow_exempt != 1 {
            return Err(format!("费用项目「{}」不允许免收", item.name));
        }
        let (provider_name, payer, decision) = if let Some(pid) = provider_id {
            let (name, _) = validate_provider(conn, sid, pid)?;
            let decision = resolve_rate(conn, sid, doc_kind, &item, variety_id, Some(pid), None)?;
            (Some(name), Some(item.default_payer.clone()), decision)
        } else {
            (None, None, RateDecision::default())
        };
        let locked = provider_id.is_some();
        conn.execute(
            "INSERT INTO fee_record (station_id, doc_kind, doc_id, doc_no, business_date, status,
                fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
                payer, calc_mode, weight_basis, rate_id, rate_source, rate_fen, operator_id, version, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?21,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,1,?20,?20)",
            params![sid, doc_kind, doc_id, doc_no, business_date, item.id, item.name,
                if is_exempt { 1 } else { 0 }, provider_id, provider_name, variety_id, variety_name, payer,
                if locked { decision.calc_mode.as_str() } else { "weight" },
                if locked { decision.weight_basis.clone() } else { None },
                if locked { decision.rate_id } else { None },
                if locked { decision.rate_source.clone() } else { None },
                if locked { decision.rate_fen } else { None },
                actor.id, now,
                if is_exempt { "exempt" } else { "recorded" }],
        ).map_err(db_err)?;
    }
    Ok(())
}

/// 入库建单入口（orders::create_order 调用）：同事务建费用记录（登记即生效）。
pub fn on_inbound_created(
    conn: &Connection,
    actor: &AuthProfile,
    order_id: i64,
    business_date: &str,
    variety_id: Option<i64>,
    assignments: Option<&[FeeCreateAssignment]>,
) -> Result<(), String> {
    let doc_no: String = conn.query_row("SELECT order_no FROM weigh_order WHERE id=?1", params![order_id], |r| r.get(0)).map_err(db_err)?;
    on_doc_created(conn, actor, "inbound", order_id, &doc_no, business_date, variety_id, assignments, true)
}

/// 出库建单 / 改草稿入口（outbound::save 调用）。
pub fn on_outbound_created(
    conn: &Connection,
    actor: &AuthProfile,
    order_id: i64,
    order_no: &str,
    business_date: &str,
    variety_id: Option<i64>,
    assignments: Option<&[FeeCreateAssignment]>,
    create_missing: bool,
) -> Result<(), String> {
    on_doc_created(conn, actor, "outbound", order_id, order_no, business_date, variety_id, assignments, create_missing)
}

/// 同步加工单某一费用项目的记录（0072）：按「价格档」各出一条 `recorded`（金额待完工落定），
/// 免收只落一条 `rate_key=''` 的 `exempt`；未选收款对象则把该项目旧记录作废。
fn sync_processing_item(
    conn: &Connection,
    actor: &AuthProfile,
    sid: i64,
    doc_id: i64,
    doc_no: &str,
    business_date: &str,
    item: &FeeItem,
    participants: Option<&[i64]>,
    strict: bool,
    pick: Option<&FeeCreateAssignment>,
) -> Result<(), String> {
    let existing = get_records_for(conn, "processing", doc_id, Some(item.id))?;
    if existing.iter().any(|r| r.status == "recorded" && r.amount_fen > 0) {
        return Err("本单人工费已随完工落定，不能修改；请先红冲加工单".into());
    }
    let paid: i64 = conn.query_row(
        "SELECT COUNT(*) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id
           JOIN fee_record r ON r.id=d.fee_record_id
          WHERE r.doc_kind='processing' AND r.doc_id=?1 AND r.fee_item_id=?2 AND p.status='normal'",
        params![doc_id, item.id], |r| r.get(0),
    ).map_err(db_err)?;
    if paid > 0 { return Err("该加工单的人工费已有付款记录，请先撤销付款再修改".into()); }

    let now = now_iso();
    let void_row = |conn: &Connection, id: i64| -> Result<(), String> {
        conn.execute(
            "UPDATE fee_record SET status='voided', version=version+1, updated_at=?1 WHERE id=?2",
            params![now, id],
        ).map_err(db_err)?;
        Ok(())
    };
    let is_exempt = pick.is_some_and(|a| a.exempt);
    if is_exempt && item.allow_exempt != 1 {
        return Err(format!("费用项目「{}」不允许免收", item.name));
    }
    let provider = if is_exempt { None } else { pick.and_then(|a| a.provider_id) };
    let (provider_name, payer) = match provider {
        Some(pid) => {
            let (name, _) = validate_provider(conn, sid, pid)?;
            (Some(name), Some(item.default_payer.clone()))
        }
        None => (None, None),
    };
    let groups = processing_fee_groups(conn, sid, doc_id, participants, strict)?
        .into_iter().filter(|g| g.fee_item_id == item.id).collect::<Vec<_>>();

    // 制单随单授权改价（0072 加工链）：与台账改单价同一道闸门——权限、原因、正值、档必须还在本单分组里。
    let ovs = pick.map(|p| p.rate_overrides.as_slice()).unwrap_or(&[]);
    let ov_reason: Option<String> = if ovs.is_empty() {
        None
    } else {
        require_permission(conn, actor, "fee.rate_override", "制单时授权修改本单费用单价")?;
        if is_exempt { return Err(format!("费用项目「{}」免收时不能同时改单价", item.name)); }
        let reason = pick.and_then(|p| p.override_reason.as_deref()).map(clean).filter(|s| !s.is_empty())
            .ok_or_else(|| format!("授权修改「{}」单价必须填写改价原因", item.name))?;
        for o in ovs {
            if o.rate_fen <= 0 { return Err(format!("「{}」改价单价必须大于 0", item.name)); }
            if !groups.iter().any(|g| g.rate_key == o.rate_key) {
                return Err(format!("「{}」的价格档已变动，请刷新后重试", item.name));
            }
        }
        Some(reason)
    };

    if is_exempt {
        for r in &existing {
            if r.status != "voided" && r.status != "exempt" { void_row(conn, r.id)?; }
        }
        if !existing.iter().any(|r| r.status == "exempt" && r.rate_key.is_empty()) {
            conn.execute(
                "INSERT INTO fee_record (station_id, doc_kind, doc_id, doc_no, business_date, status,
                    fee_item_id, fee_item_name, is_exempt, operator_id, version, created_at, updated_at)
                 VALUES (?1,'processing',?2,?3,?4,'exempt',?5,?6,1,?7,1,?8,?8)",
                params![sid, doc_id, doc_no, business_date, item.id, item.name, actor.id, now],
            ).map_err(db_err)?;
        }
        return Ok(());
    }
    let Some(pid) = provider else {
        // 未指定收款对象：该项目不留待登记占位（加工人工费默认非强制）
        for r in &existing {
            if r.status != "voided" { void_row(conn, r.id)?; }
        }
        return Ok(());
    };
    let keep: std::collections::BTreeSet<&str> = groups.iter().map(|g| g.rate_key.as_str()).collect();
    for r in &existing {
        if r.status != "voided" && (r.status == "exempt" || !keep.contains(r.rate_key.as_str())) {
            void_row(conn, r.id)?;
        }
    }
    for g in &groups {
        let cur = existing.iter().find(|r| r.status != "voided" && r.rate_key == g.rate_key);
        // 优先级：本次提交的授权改价 > 本单已改价（重存草稿快照保留，与入库/出库锁价同一语义） > 档规则价
        let ov = ovs.iter().find(|o| o.rate_key == g.rate_key);
        let overridden = cur.is_some_and(|r| r.rate_source.as_deref() == Some("override"));
        let (rate_fen, rate_source, ov_reason) = match ov {
            Some(o) => (Some(o.rate_fen), Some("override".to_string()), ov_reason.clone()),
            None if overridden => (cur.unwrap().rate_fen, Some("override".to_string()), cur.unwrap().override_reason.clone()),
            None => (g.rate_fen, g.rate_source.clone(), None),
        };
        let decision = RateDecision {
            rate_fen, weight_basis: g.weight_basis.clone(),
            rate_source,
            rate_id: g.rate_id,
            override_reason: ov_reason,
            message: None, calc_mode: "weight".into(),
        };
        if let Some(r) = cur {
            conn.execute(
                "UPDATE fee_record SET status='recorded', is_exempt=0, provider_id=?1, provider_name=?2,
                    payer=?3, calc_mode='weight', weight_basis=?4, rate_id=?5, rate_source=?6, rate_fen=?7,
                    override_reason=?11, variety_name=NULL, version=version+1, updated_at=?8 WHERE id=?9 AND version=?10",
                params![pid, provider_name, payer, decision.weight_basis, decision.rate_id,
                    decision.rate_source, decision.rate_fen, now, r.id, r.version, decision.override_reason],
            ).map_err(db_err)?;
        } else {
            conn.execute(
                "INSERT INTO fee_record (station_id, doc_kind, doc_id, doc_no, business_date, status,
                    fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, payer, calc_mode,
                    weight_basis, rate_id, rate_key, rate_source, rate_fen, override_reason, operator_id, version,
                    created_at, updated_at)
                 VALUES (?1,'processing',?2,?3,?4,'recorded',?5,?6,0,?7,?8,?9,'weight',?10,?11,?12,?13,?14,?17,?15,1,?16,?16)",
                params![sid, doc_id, doc_no, business_date, item.id, item.name, pid, provider_name, payer,
                    decision.weight_basis, decision.rate_id, g.rate_key, decision.rate_source,
                    decision.rate_fen, actor.id, now, decision.override_reason],
            ).map_err(db_err)?;
        }
    }
    Ok(())
}

/// 仅校验加工单投料行选中的价格档是否合法（不改费用记录）。
pub fn validate_processing_rates(conn: &Connection, order_id: i64) -> Result<(), String> {
    let sid = station_id(conn)?;
    processing_fee_groups(conn, sid, order_id, None, false)?;
    Ok(())
}

/// 加工单建单 / 改草稿入口（processing::save 调用）：按投料行价格档同步费用记录。
/// `assignments` 里每个费用项目各自独立：选了收款对象（或免收）才登记，不选＝本单不收这项。
pub fn on_processing_created(
    conn: &Connection,
    actor: &AuthProfile,
    order_id: i64,
    order_no: &str,
    business_date: &str,
    assignments: Option<&[FeeCreateAssignment]>,
) -> Result<(), String> {
    let sid = station_id(conn)?;
    let items = processing_items(conn, sid)?;
    // 参与本单计费的项目：登记了收款对象或标了免收的
    let part: Vec<i64> = assignments.map(|list| {
        list.iter().filter(|a| a.exempt || a.provider_id.is_some()).map(|a| a.fee_item_id).collect()
    }).unwrap_or_default();
    let part = Some(part.as_slice());
    for item in items {
        let pick = assignments.and_then(|list| list.iter().find(|a| a.fee_item_id == item.id));
        sync_processing_item(conn, actor, sid, order_id, order_no, business_date, &item, part, true, pick)?;
    }
    Ok(())
}

/// 加工完工过账时按投料行价格档汇总重量、落定每条费用记录的金额（返回对方承担额合计）。
/// 幂等：已落定金额（amount_fen > 0）的记录只累计代扣，不重算。
pub fn finalize_processing_fees(conn: &Connection, _actor: &AuthProfile, order_id: i64) -> Result<i64, String> {
    let sid = station_id(conn)?;
    let records = get_records_for(conn, "processing", order_id, None)?;
    let mut part: Vec<i64> = records.iter().filter(|r| r.status == "recorded").map(|r| r.fee_item_id).collect();
    for extra in processing_tier_items(conn, order_id)? {
        if !part.contains(&extra) { part.push(extra); }
    }
    let groups = processing_fee_groups(conn, sid, order_id, Some(&part), false)?;
    let now = now_iso();
    let mut total_deduction = 0i64;
    for r in records.iter().filter(|r| r.status == "recorded") {
        if r.amount_fen > 0 {
            if r.payer.as_deref() == Some("counterparty") { total_deduction += r.deduction_fen; }
            continue;
        }
        let Some(g) = groups.iter().find(|g| g.fee_item_id == r.fee_item_id && g.rate_key == r.rate_key) else { continue; };
        if r.provider_id.is_none() {
            let item = get_item(conn, sid, r.fee_item_id)?;
            if item.as_ref().is_some_and(|i| i.required_on_confirm == 1) {
                return Err(format!("请先登记费用「{}」的收款对象（或免收）再完工过账", r.fee_item_name));
            }
            continue;
        }
        let rate_fen = r.rate_fen.or(g.rate_fen)
            .ok_or_else(|| format!("费用「{}」未设置单价，请联系站长", r.fee_item_name))?;
        let amount = amount_fen(g.weight_01kg, rate_fen);
        let ded = if r.payer.as_deref() == Some("counterparty") { amount } else { 0 };
        let rows = conn.execute(
            "UPDATE fee_record SET weight_01kg=?1, weight_basis=?2, rate_id=?3, rate_source=?4,
                rate_fen=?5, amount_fen=?6, deduction_fen=?7, version=version+1, updated_at=?8
              WHERE id=?9 AND version=?10",
            params![g.weight_01kg, g.weight_basis.clone().or_else(|| Some("net".into())),
                r.rate_id.or(g.rate_id), r.rate_source.clone().or_else(|| g.rate_source.clone()),
                rate_fen, amount, ded, now, r.id, r.version],
        ).map_err(db_err)?;
        if rows != 1 { return Err("费用记录并发修改，请刷新后重试".into()); }
        total_deduction += ded;
    }
    Ok(total_deduction)
}

impl Default for RateDecision {
    fn default() -> Self {
        Self { rate_fen: None, weight_basis: None, rate_source: None, rate_id: None, override_reason: None, message: None, calc_mode: "weight".into() }
    }
}

pub fn assign(conn: &Connection, actor: &AuthProfile, input: FeeAssignInput) -> Result<FeeDocView, String> {
    require_permission(conn, actor, "fee.assign", "登记或调整费用信息")?;
    let sid = station_id(conn)?;
    if !["inbound", "outbound", "processing"].contains(&input.doc_kind.as_str()) {
        return Err("单据类型只能为入库、出库或加工".into());
    }
    let Some(doc) = load_doc(conn, &input.doc_kind, input.doc_id)? else { return Err("单据不存在".into()); };
    if doc.station_id != sid { return Err("单据不属于当前站点，不能跨站登记费用".into()); }
    if !doc.open { return Err(format!("单据 {} 当前为「{}」，不能登记或修改费用", doc.doc_no, doc.status)); }
    let item = get_item(conn, sid, input.fee_item_id)?.ok_or_else(|| "所选费用项目不存在或不属于本站".to_string())?;
    if item.enabled != 1 { return Err(format!("费用项目「{}」已停用，不能登记", item.name)); }
    if !scope_has(&item.doc_scope, &input.doc_kind) {
        return Err(format!("费用项目「{}」不适用于该单据类型", item.name));
    }
    // 加工单按投料行价格档分组计钱；授权改单价与入库/出库同一道闸门
    // （fee.assign＋fee.rate_override＋必填原因，只在本单完工落定前开放，按「项目×档」逐条改）。
    if input.doc_kind == "processing" {
        if input.fixed_amount_fen.is_some() {
            return Err("加工人工费按投料净重 × 价格档计价，不支持本单一口价；要固定单价请授权改本档单价".into());
        }
        let ovr = match input.override_rate_fen {
            None => None,
            Some(v) => {
                require_permission(conn, actor, "fee.rate_override", "授权修改本单加工费单价")?;
                if input.exempt { return Err("免收行不能同时改单价".into()); }
                if v <= 0 { return Err("授权改价必须大于 0".into()); }
                let reason = input.override_reason.as_deref().map(clean).filter(|s| !s.is_empty())
                    .ok_or_else(|| "授权改价必须填写改价原因".to_string())?;
                let key = input.rate_key.as_deref().map(clean).filter(|s| !s.is_empty())
                    .ok_or_else(|| "加工单改价必须指明价格档记录，请刷新后从台账行内发起".to_string())?;
                let hit = get_records_for(conn, "processing", doc.doc_id, Some(item.id))?
                    .into_iter().find(|r| r.rate_key == key && r.status != "voided");
                match hit {
                    None => return Err(format!("本单没有「{}」该价格档的费用记录，请刷新后重试", item.name)),
                    Some(r) if r.amount_fen > 0 => return Err("本单人工费已随完工落定，不能修改；请先红冲加工单".into()),
                    Some(_) => {}
                }
                Some((v, reason, key.to_string()))
            }
        };
        let pick = FeeCreateAssignment { fee_item_id: item.id, exempt: input.exempt, provider_id: input.provider_id, ..Default::default() };
        let mut part = processing_participants(conn, doc.doc_id)?;
        for extra in processing_tier_items(conn, doc.doc_id)? {
            if !part.contains(&extra) { part.push(extra); }
        }
        if !part.contains(&item.id) { part.push(item.id); }
        sync_processing_item(conn, actor, sid, doc.doc_id, &doc.doc_no, &doc.business_date, &item, Some(&part), false, Some(&pick))?;
        if let Some((v, reason, key)) = ovr {
            let now = now_iso();
            let rec = get_records_for(conn, "processing", doc.doc_id, Some(item.id))?
                .into_iter().find(|r| r.rate_key == key && r.status == "recorded")
                .ok_or_else(|| "本单该价格档的费用记录已被本次操作移除，请刷新后重试".to_string())?;
            let rows = conn.execute(
                "UPDATE fee_record SET rate_fen=?1, rate_source='override', override_reason=?2,
                    version=version+1, updated_at=?3 WHERE id=?4 AND version=?5",
                params![v, reason, now, rec.id, rec.version],
            ).map_err(db_err)?;
            if rows != 1 { return Err("费用记录并发修改，请刷新后重试".into()); }
        }
        return get_doc_view(conn, actor, &doc.doc_kind, doc.doc_id)?.ok_or_else(|| "登记后读取费用信息失败".to_string());
    }
    let existing = get_record_for(conn, &input.doc_kind, input.doc_id, item.id)?;
    if let Some(r) = &existing {
        if r.status == "voided" { return Err("该费用记录已随单据作废，不能修改".into()); }
        if r.status == "recorded" && r.amount_fen > 0 { return Err("本单已结算，费用金额已随结算锁定，不能修改".into()); }
        if r.version != input.expected_version { return Err("本单费用信息已被他人修改，请刷新后重试".into()); }
    } else if input.expected_version != 0 {
        return Err("该单据尚无此费用记录，首次登记请传版本 0".into());
    }
    let now = now_iso();
    let remark = input.remark.as_deref().map(clean).filter(|s| !s.is_empty());
    let (provider_id, provider_name, payer, final_rate, final_source, final_rid, final_reason, final_basis, final_calc, exempt_flag) = if input.exempt {
        if item.allow_exempt != 1 { return Err(format!("费用项目「{}」不允许免收", item.name)); }
        if input.fixed_amount_fen.is_some() { return Err("免收行不能同时登记一口价".into()); }
        (None, None, None, None, None, None, None, None, "weight".to_string(), 1i64)
    } else {
        let pid = input.provider_id.ok_or_else(|| format!("请选择「{}」的收款对象；免收请选择免收", item.name))?;
        let (pname, _) = validate_provider(conn, sid, pid)?;
        // 承担方固定取费用项目默认（default_payer 在 item_save 已校验），登记时不再逐单选择
        let payer = item.default_payer.clone();
        // 0071 本单一口价：记录级固定总价（一车不论重量），与授权改单价同一道闸门
        // （fee.rate_override＋必填原因）；与 override_rate_fen 二选一
        let fixed = match input.fixed_amount_fen {
            None => None,
            Some(v) => {
                if item.calc_unit == "trip" {
                    return Err(format!("费用项目「{}」按车次计费，本身就是每车固定总价；改总额请用授权改价", item.name));
                }
                if input.override_rate_fen.is_some() { return Err("一口价与本单改单价只能二选一".into()); }
                require_permission(conn, actor, "fee.rate_override", "登记本单一口价")?;
                if v <= 0 { return Err("一口价总额必须大于 0".into()); }
                let reason = input.override_reason.as_deref().map(clean).filter(|s| !s.is_empty())
                    .ok_or_else(|| "登记一口价必须填写原因".to_string())?;
                Some((v, reason))
            }
        };
        let override_rate = match (input.override_rate_fen, input.override_reason.as_deref().map(clean).filter(|s| !s.is_empty())) {
            (None, _) => None,
            (Some(_), None) => {
                require_permission(conn, actor, "fee.rate_override", "授权修改本单费用单价")?;
                return Err("授权改价必须填写改价原因".into());
            }
            (Some(v), Some(reason)) => {
                require_permission(conn, actor, "fee.rate_override", "授权修改本单费用单价")?;
                if v <= 0 { return Err("授权改价必须大于 0".into()); }
                Some((v, Some(reason)))
            }
        };
        let decision = match &fixed {
            Some((v, reason)) => RateDecision {
                rate_fen: Some(*v), weight_basis: None, rate_source: Some("override".into()),
                rate_id: None, override_reason: Some(reason.clone()), message: None, calc_mode: "fixed".into(),
            },
            None => resolve_rate(conn, sid, &input.doc_kind, &item, doc.variety_id, Some(pid), override_rate)?,
        };
        let key_changed = match &existing {
            Some(r) => r.provider_id != Some(pid) || r.is_exempt == 1 || r.variety_id != doc.variety_id,
            None => true,
        };
        // 锁价保持只作用于按重量档；一口价行每次按本次提交重写口径（切回按重量即重新取价）
        let locked = fixed.is_none() && !key_changed && input.override_rate_fen.is_none()
            && existing.as_ref().is_some_and(|r| r.calc_mode == "weight" && r.rate_source.is_some() && r.rate_fen.is_some());
        let (rate, source, rid, reason, basis, calc_mode) = if locked {
            let r = existing.as_ref().unwrap();
            (r.rate_fen, r.rate_source.clone(), r.rate_id, r.override_reason.clone(),
                r.weight_basis.clone().or_else(|| decision.weight_basis.clone()), r.calc_mode.clone())
        } else {
            let reason = if key_changed && decision.rate_source.as_deref() != Some("override") { None } else { decision.override_reason.clone() };
            (decision.rate_fen, decision.rate_source.clone(), decision.rate_id, reason,
                decision.weight_basis.clone(), decision.calc_mode.clone())
        };
        (Some(pid), Some(pname), Some(payer), rate, source, rid, reason, basis, calc_mode, 0i64)
    };
    // 免收行直接落 exempt，其余登记即 recorded 生效；金额仍由结算按最终重量重算，不再有待确认中间态
    let new_status = if exempt_flag == 1 { "exempt" } else { "recorded" };
    if let Some(r) = &existing {
        let next_version = r.version + 1;
        conn.execute(
            "UPDATE fee_record SET status=?18, is_exempt=?1, provider_id=?2, provider_name=?3,
                variety_id=?4, variety_name=?5, payer=?6, weight_basis=?7, rate_id=?8, rate_source=?9,
                rate_fen=?10, override_reason=?11, operator_id=?12, remark=?13, version=?14, updated_at=?15,
                calc_mode=?19
             WHERE id=?16 AND version=?17",
            params![exempt_flag, provider_id, provider_name, doc.variety_id, doc.variety_name, payer,
                final_basis, final_rid, final_source, final_rate, final_reason, actor.id, remark,
                next_version, now, r.id, r.version, new_status, final_calc],
        ).map_err(db_err)?;
    } else {
        conn.execute(
            "INSERT INTO fee_record (station_id, doc_kind, doc_id, doc_no, business_date, status,
                fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
                payer, calc_mode, weight_basis, rate_id, rate_source, rate_fen, override_reason, amount_fen, deduction_fen,
                operator_id, version, created_at, updated_at, remark)
             VALUES (?1,?2,?3,?4,?5,?23,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,0,0,?20,1,?21,?21,?22)",
            params![sid, input.doc_kind, doc.doc_id, doc.doc_no, doc.business_date, item.id, item.name,
                exempt_flag, provider_id, provider_name, doc.variety_id, doc.variety_name, payer,
                final_calc, final_basis, final_rid, final_source, final_rate, final_reason, actor.id, now, remark, new_status],
        ).map_err(db_err)?;
    }
    let price_desc = if final_calc == "fixed" && final_source.as_deref() == Some("override") {
        format!("一口价={:?}", final_rate)
    } else {
        format!("单价={:?}", final_rate)
    };
    let detail = format!(
        "{} {} {} → {}（{}）",
        doc.doc_no, item.name,
        if exempt_flag == 1 { "免收".to_string() } else { format!("收款对象 {}", provider_name.clone().unwrap_or_default()) },
        if exempt_flag == 1 { "免收".to_string() } else { format!("收款对象 {}", provider_name.unwrap_or_default()) },
        format!("承担方={} {}", payer.unwrap_or_default(), price_desc),
    );
    audit(conn, actor, if existing.is_some() { "fee.assign.update" } else { "fee.assign.create" }, "fee_record", &doc.doc_no, Some(&detail), None);
    get_doc_view(conn, actor, &doc.doc_kind, doc.doc_id)?.ok_or_else(|| "登记后读取费用信息失败".to_string())
}

/// 结算（入库）/完成出库（出库）时按最终净重/结算重重算该单全部已登记费用记录的金额，
/// 返回由对方承担、应从单据款项中代扣的合计（分）。必填费用项目未指派收款对象会整笔拒绝。
/// 0070 起费用登记即生效，这里只落金额，不再翻转任何「确认」状态。
pub fn finalize_doc_fees(
    conn: &Connection,
    actor: &AuthProfile,
    doc_kind: &str,
    doc_id: i64,
    weights: (Option<i64>, Option<i64>),
) -> Result<i64, String> {
    let sid = station_id(conn)?;
    let Some(doc) = load_doc(conn, doc_kind, doc_id)? else { return Err("单据不存在".into()); };
    if doc.station_id != sid { return Err("单据不属于当前站点".into()); }
    let now = now_iso();
    let mut st = conn.prepare(&format!("{ITEM_SELECT} WHERE station_id=?1 ORDER BY sort_order, id")).map_err(db_err)?;
    let all_items = st.query_map([sid], map_item).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    let mut total_deduction = 0i64;
    for item in all_items {
        if !scope_has(&item.doc_scope, doc_kind) { continue; }
        let rec = get_record_for(conn, doc_kind, doc_id, item.id)?;
        let Some(r) = rec else {
            if item.enabled == 1 && item.required_on_confirm == 1 {
                return Err(format!("请先登记费用「{}」的收款对象（或免收）再结算", item.name));
            }
            continue;
        };
        if r.status == "voided" || r.status == "exempt" { continue; }
        // recorded：金额已落定（重复结算/红冲后再结）只累计代扣，不再重算
        if r.amount_fen > 0 {
            if r.payer.as_deref() == Some("counterparty") { total_deduction += r.deduction_fen; }
            continue;
        }
        if r.provider_id.is_none() {
            return Err(format!("请先选择费用「{}」的收款对象（或免收）再结算", item.name));
        }
        let decision = if r.rate_source.is_some() && r.rate_fen.is_some() {
            RateDecision { rate_fen: r.rate_fen, weight_basis: if r.calc_mode == "fixed" { None } else { r.weight_basis.clone().or_else(|| item_basis(&item, None)) }, rate_source: r.rate_source.clone(), rate_id: r.rate_id, override_reason: r.override_reason.clone(), message: None, calc_mode: r.calc_mode.clone() }
        } else {
            resolve_rate(conn, sid, doc_kind, &item, r.variety_id.or(doc.variety_id), r.provider_id, None)?
        };
        let est = calc_estimate(&item, &decision, &doc, Some(weights), r.payer.as_deref());
        if est.weight_state != "ready" {
            return Err(est.message.clone().unwrap_or_else(|| format!("费用「{}」计费信息未齐备，无法结算", item.name)));
        }
        let basis = decision.weight_basis.clone();
        let rows = conn.execute(
            "UPDATE fee_record SET weight_01kg=?1, weight_basis=?2, rate_id=?3,
                rate_source=?4, rate_fen=?5, amount_fen=?6, deduction_fen=?7, version=version+1, updated_at=?8,
                provider_name=COALESCE((SELECT name FROM fee_provider WHERE id=provider_id), provider_name)
             WHERE id=?9 AND version=?10",
            params![est.weight_01kg, basis, decision.rate_id, decision.rate_source, decision.rate_fen,
                est.amount_fen, est.deduction_fen, now, r.id, r.version],
        ).map_err(db_err)?;
        if rows != 1 { return Err("费用记录并发修改，请刷新后重试".into()); }
        let _ = (&doc.close_hint, actor);
        total_deduction += est.deduction_fen;
    }
    Ok(total_deduction)
}

pub fn on_doc_void(conn: &Connection, actor: &AuthProfile, doc_kind: &str, doc_id: i64, doc_no: &str) -> Result<(), String> {
    let paid: i64 = conn.query_row(
        "SELECT COUNT(*) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id
         JOIN fee_record r ON r.id=d.fee_record_id
         WHERE r.doc_kind=?1 AND r.doc_id=?2 AND p.status='normal'",
        params![doc_kind, doc_id], |r| r.get(0),
    ).map_err(db_err)?;
    if paid > 0 { return Err("该单据的费用已有付款记录，请先撤销付款再作废".into()); }
    conn.execute(
        "UPDATE fee_record SET status='voided', version=version+1, updated_at=?1
         WHERE doc_kind=?2 AND doc_id=?3 AND status IN ('recorded','exempt')",
        params![now_iso(), doc_kind, doc_id],
    ).map_err(db_err)?;
    audit(conn, actor, "fee.void", "fee_record", doc_no, Some("随单据作废费用记录"), None);
    Ok(())
}

pub fn on_doc_variety_changed(conn: &Connection, actor: &AuthProfile, doc_kind: &str, doc_id: i64, doc_no: &str) -> Result<(), String> {
    let conf: i64 = conn.query_row(
        "SELECT COUNT(*) FROM fee_record WHERE doc_kind=?1 AND doc_id=?2 AND status='recorded' AND amount_fen > 0",
        params![doc_kind, doc_id], |r| r.get(0),
    ).map_err(db_err)?;
    if conf > 0 { return Err("该单据的费用金额已随结算落定，不能改品种；请先红冲或撤销结算".into()); }
    if doc_kind == "inbound" {
        conn.execute(
            "UPDATE fee_record SET variety_id=(SELECT variety_id FROM weigh_order WHERE id=?1),
                variety_name=(SELECT v.name FROM weigh_order o LEFT JOIN grain_variety v ON v.id=o.variety_id WHERE o.id=?1),
                version=version+1, updated_at=?2
             WHERE doc_kind='inbound' AND doc_id=?1 AND status='recorded' AND amount_fen = 0",
            params![doc_id, now_iso()],
        ).map_err(db_err)?;
    } else if doc_kind == "outbound" {
        conn.execute(
            "UPDATE fee_record SET variety_id=(SELECT variety_id FROM outbound_order WHERE id=?1),
                variety_name=(SELECT v.name FROM outbound_order o LEFT JOIN grain_variety v ON v.id=o.variety_id WHERE o.id=?1),
                version=version+1, updated_at=?2
             WHERE doc_kind='outbound' AND doc_id=?1 AND status='recorded' AND amount_fen = 0",
            params![doc_id, now_iso()],
        ).map_err(db_err)?;
    }
    let _ = (actor, doc_no);
    Ok(())
}

// ------------------------------------------------------------------------ 明细台账 / 汇总

#[derive(Debug, Default, Deserialize)]
pub struct FeeRecordFilters {
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub fee_item_id: Option<i64>,
    #[serde(default)]
    pub doc_kind: Option<String>,
    #[serde(default)]
    pub provider_id: Option<i64>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub variety_id: Option<i64>,
    #[serde(default)]
    pub payer: Option<String>,
    #[serde(default)]
    pub unpaid_only: Option<bool>,
    /// 按核销后的付款状态筛选：unpaid（分文未付）/ partial（部分付款）/ paid（已付清）。
    /// 只作用于金额已随结算落定（amount > 0）的记录；免收、未结算、作废不参与付款口径。
    #[serde(default)]
    pub payment_status: Option<String>,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub page: Option<i64>,
    #[serde(default)]
    pub page_size: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct FeeRecordSummary {
    pub car_count: i64,
    pub weight_01kg: i64,
    pub amount_fen: i64,
    pub deduction_fen: i64,
    pub station_cost_fen: i64,
    pub paid_fen: i64,
    pub unpaid_fen: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FeeRecordPage {
    pub rows: Vec<FeeRecordDto>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
    pub summary: FeeRecordSummary,
}

fn record_where(f: &FeeRecordFilters, sid: i64) -> (String, Vec<rusqlite::types::Value>) {
    let mut sql = String::from(" WHERE r.station_id = ?1");
    let mut vals: Vec<rusqlite::types::Value> = vec![sid.into()];
    if let Some(v) = f.date_from.as_deref().map(clean).filter(|s| !s.is_empty()) { sql.push_str(" AND r.business_date >= ?"); vals.push(v.into()); }
    if let Some(v) = f.date_to.as_deref().map(clean).filter(|s| !s.is_empty()) { sql.push_str(" AND r.business_date <= ?"); vals.push(v.into()); }
    if let Some(v) = f.fee_item_id { sql.push_str(" AND r.fee_item_id = ?"); vals.push(v.into()); }
    if let Some(v) = f.provider_id { sql.push_str(" AND r.provider_id = ?"); vals.push(v.into()); }
    if let Some(v) = f.variety_id { sql.push_str(" AND r.variety_id = ?"); vals.push(v.into()); }
    if let Some(v) = f.doc_kind.as_deref().map(clean).filter(|s| !s.is_empty()) {
        if ["inbound", "outbound", "processing"].contains(&v.as_str()) {
            sql.push_str(" AND r.doc_kind = ?"); vals.push(v.into());
        }
    }
    if let Some(v) = f.status.as_deref().map(clean).filter(|s| !s.is_empty()) {
        if ["recorded", "exempt", "voided"].contains(&v.as_str()) { sql.push_str(" AND r.status = ?"); vals.push(v.into()); }
    }
    if let Some(v) = f.payer.as_deref().map(clean).filter(|s| !s.is_empty()) {
        if v == "station" || v == "counterparty" { sql.push_str(" AND r.payer = ?"); vals.push(v.into()); }
    }
    if f.unpaid_only == Some(true) {
        sql.push_str(" AND r.status='recorded' AND r.amount_fen > COALESCE((SELECT SUM(d.amount_fen) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id WHERE d.fee_record_id=r.id AND p.status='normal'),0)");
    }
    if let Some(v) = f.payment_status.as_deref().map(clean).filter(|s| !s.is_empty()) {
        const PAID_SQL: &str = "COALESCE((SELECT SUM(d.amount_fen) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id WHERE d.fee_record_id=r.id AND p.status='normal'),0)";
        let clause = match v.as_str() {
            "unpaid" => Some(format!(" AND r.status='recorded' AND r.amount_fen > 0 AND {PAID_SQL} <= 0")),
            "partial" => Some(format!(" AND r.status='recorded' AND {PAID_SQL} > 0 AND {PAID_SQL} < r.amount_fen")),
            "paid" => Some(format!(" AND r.status='recorded' AND r.amount_fen > 0 AND {PAID_SQL} >= r.amount_fen")),
            _ => None,
        };
        if let Some(c) = clause { sql.push_str(&c); }
    }
    (sql, vals)
}

pub fn record_list(conn: &Connection, actor: &AuthProfile, f: FeeRecordFilters) -> Result<FeeRecordPage, String> {
    require_permission(conn, actor, "fee.view", "查看费用明细")?;
    let sid = station_id(conn)?;
    let (where_sql, vals) = record_where(&f, sid);
    let page = f.page.unwrap_or(1).max(1);
    let page_size = f.page_size.unwrap_or(50).clamp(1, 500);
    let total: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM fee_record r{where_sql}"), rusqlite::params_from_iter(vals.iter().cloned()), |r| r.get(0)).map_err(db_err)?;
    let order_sql = if f.sort.as_deref() == Some("asc") { " ORDER BY r.business_date, r.doc_no, r.id" } else { " ORDER BY r.business_date DESC, r.id DESC" };
    let mut sql = format!("{RECORD_SELECT}{where_sql}{order_sql} LIMIT ? OFFSET ?");
    let mut qvals = vals.clone();
    qvals.push((page_size as i64).into());
    qvals.push((((page - 1) * page_size) as i64).into());
    let mut st = conn.prepare(&sql).map_err(db_err)?;
    let rows = st.query_map(rusqlite::params_from_iter(qvals), map_record).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    // 汇总：按筛选范围全量算（不受分页影响）
    let mut all_sql = format!("{RECORD_SELECT}{where_sql}");
    if all_sql.is_empty() { all_sql = String::new(); }
    let mut st2 = conn.prepare(&format!("{all_sql}")).map_err(db_err)?;
    let all_rows = st2.query_map(rusqlite::params_from_iter(vals.iter().cloned()), map_record).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    let mut summary = FeeRecordSummary::default();
    for r in &all_rows {
        if r.status == "voided" { continue; }
        if r.status == "recorded" || r.status == "exempt" {
            summary.car_count += 1;
            summary.weight_01kg += r.weight_01kg.unwrap_or(0);
            summary.amount_fen += r.amount_fen;
            summary.deduction_fen += r.deduction_fen;
            summary.paid_fen += r.paid_fen;
            summary.unpaid_fen += r.unpaid_fen;
            if r.payer.as_deref() == Some("station") { summary.station_cost_fen += r.amount_fen; }
        }
    }
    Ok(FeeRecordPage { rows, total, page, page_size, summary })
}

#[derive(Debug, Clone, Serialize)]
pub struct FeeProviderSummaryRow {
    pub provider_id: i64,
    pub provider_name: String,
    pub provider_enabled: bool,
    pub car_count: i64,
    pub weight_01kg: i64,
    pub amount_fen: i64,
    pub paid_fen: i64,
    pub unpaid_fen: i64,
}

pub fn provider_summary(conn: &Connection, actor: &AuthProfile, f: FeeRecordFilters) -> Result<Vec<FeeProviderSummaryRow>, String> {
    require_permission(conn, actor, "fee.view", "查看费用汇总")?;
    let sid = station_id(conn)?;
    let (where_sql, vals) = record_where(&f, sid);
    let sql = format!(
        "SELECT r.provider_id, COALESCE(p.name, MAX(r.provider_name)), COALESCE(p.enabled, 1),
                COUNT(*), COALESCE(SUM(CASE WHEN r.status='recorded' THEN COALESCE(r.weight_01kg,0) ELSE 0 END),0),
                COALESCE(SUM(r.amount_fen),0),
                COALESCE(SUM(r.paid_fen),0),
                COALESCE(SUM(r.unpaid_fen),0)
         FROM (SELECT r.*, COALESCE((SELECT SUM(d.amount_fen) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id WHERE d.fee_record_id=r.id AND p.status='normal'),0) AS paid_fen,
                      r.amount_fen - COALESCE((SELECT SUM(d.amount_fen) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id WHERE d.fee_record_id=r.id AND p.status='normal'),0) AS unpaid_fen
               FROM fee_record r{where_sql} AND r.status='recorded' AND r.provider_id IS NOT NULL)
         r LEFT JOIN fee_provider p ON p.id = r.provider_id
         GROUP BY r.provider_id ORDER BY unpaid_fen DESC, r.provider_id"
    );
    let mut st = conn.prepare(&sql).map_err(db_err)?;
    let rows = st.query_map(rusqlite::params_from_iter(vals), |r| Ok(FeeProviderSummaryRow {
        provider_id: r.get(0)?, provider_name: r.get(1)?, provider_enabled: r.get::<_, i64>(2)? != 0,
        car_count: r.get(3)?, weight_01kg: r.get(4)?, amount_fen: r.get(5)?, paid_fen: r.get(6)?, unpaid_fen: r.get(7)?,
    })).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err);
    rows
}

// ------------------------------------------------------------------------ 付款

#[derive(Debug, Clone, Serialize)]
pub struct FeePaymentRow {
    pub id: i64, pub station_id: i64, pub pay_no: String, pub request_id: String,
    pub provider_id: i64, pub provider_name: String, pub amount_fen: i64,
    pub method: String, pub method_name: String, pub payer_account_id: Option<i64>,
    pub payer_account_name: Option<String>, pub payer_bank_name: Option<String>,
    pub payer_holder_name: Option<String>, pub payer_account_tail: Option<String>,
    pub trade_no: Option<String>, pub paid_at: String, pub operator_id: i64,
    pub operator_name: String, pub remark: Option<String>, pub status: String,
    pub revoked_at: Option<String>, pub revoked_by: Option<i64>, pub revoke_reason: Option<String>,
    pub created_at: String, pub detail_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FeePaymentDetailRow {
    pub id: i64, pub payment_id: i64, pub fee_record_id: i64, pub doc_no: String,
    pub business_date: String, pub vehicle_no: Option<String>, pub fee_item_name: String,
    pub weight_01kg: Option<i64>, pub rate_fen: Option<i64>, pub amount_fen: i64,
    pub paid_fen_before: i64, pub pay_amount_fen: i64, pub balance_after_fen: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FeePaymentDetailView { pub payment: FeePaymentRow, pub details: Vec<FeePaymentDetailRow> }

#[derive(Debug, Clone, Serialize, Default)]
pub struct FeePaymentSummary { pub paid_fen: i64, pub today_paid_fen: i64, pub month_paid_fen: i64, pub unpaid_all_fen: i64 }

#[derive(Debug, Clone, Serialize)]
pub struct FeePaymentPage { pub rows: Vec<FeePaymentRow>, pub total: i64, pub page: i64, pub page_size: i64, pub summary: FeePaymentSummary }

#[derive(Debug, Clone, Serialize)]
pub struct FeePayLine {
    pub record_id: i64, pub doc_no: String, pub business_date: String, pub vehicle_no: Option<String>,
    pub fee_item_name: String, pub weight_01kg: Option<i64>, pub rate_fen: Option<i64>,
    pub amount_fen: i64, pub paid_fen: i64, pub unpaid_fen: i64, pub pay_amount_fen: i64, pub balance_after_fen: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FeePayPreview { pub provider_id: i64, pub provider_name: String, pub amount_fen: i64, pub total_allocated_fen: i64, pub lines: Vec<FeePayLine> }

#[derive(Debug, Default, Deserialize)]
pub struct FeePayPreviewInput { pub provider_id: i64, pub record_ids: Vec<i64>, pub amount_fen: i64 }

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FeePayExpectedLine { pub record_id: i64, pub expected_unpaid_fen: i64, pub expected_pay_fen: i64 }

#[derive(Debug, Deserialize)]
pub struct FeePayInput {
    pub request_id: String, pub provider_id: i64, pub record_ids: Vec<i64>, pub amount_fen: i64,
    pub method: String, pub payer_account_id: Option<i64>, pub trade_no: Option<String>, pub remark: Option<String>,
    #[serde(default)]
    pub expected_allocations: Vec<FeePayExpectedLine>,
}

#[derive(Debug, Default, Deserialize)]
pub struct FeePaymentFilters {
    #[serde(default)] pub date_from: Option<String>,
    #[serde(default)] pub date_to: Option<String>,
    #[serde(default)] pub provider_id: Option<i64>,
    #[serde(default)] pub status: Option<String>,
    #[serde(default)] pub page: Option<i64>,
    #[serde(default)] pub page_size: Option<i64>,
}

fn load_payment(conn: &Connection, payment_id: i64) -> Result<Option<FeePaymentRow>, String> {
    conn.query_row(
        "SELECT p.id, p.station_id, p.pay_no, p.request_id, p.provider_id, p.provider_name, p.amount_fen,
                p.method, COALESCE(m.name, p.method), p.payer_account_id, p.payer_account_name,
                p.payer_bank_name, p.payer_holder_name, p.payer_account_tail, p.trade_no,
                p.paid_at, p.operator_id, COALESCE(u.display_name, CAST(p.operator_id AS TEXT)),
                p.remark, p.status, p.revoked_at, p.revoked_by, p.revoke_reason, p.created_at,
                (SELECT COUNT(*) FROM fee_payment_detail d WHERE d.payment_id=p.id)
         FROM fee_payment p
         LEFT JOIN payment_method_def m ON m.code = p.method
         LEFT JOIN user_account u ON u.id = p.operator_id
         WHERE p.id = ?1",
        [payment_id],
        |r| Ok(FeePaymentRow {
            id: r.get(0)?, station_id: r.get(1)?, pay_no: r.get(2)?, request_id: r.get(3)?,
            provider_id: r.get(4)?, provider_name: r.get(5)?, amount_fen: r.get(6)?,
            method: r.get(7)?, method_name: r.get(8)?, payer_account_id: r.get(9)?,
            payer_account_name: r.get(10)?, payer_bank_name: r.get(11)?, payer_holder_name: r.get(12)?,
            payer_account_tail: r.get(13)?, trade_no: r.get(14)?, paid_at: r.get(15)?,
            operator_id: r.get(16)?, operator_name: r.get(17)?, remark: r.get(18)?, status: r.get(19)?,
            revoked_at: r.get(20)?, revoked_by: r.get(21)?, revoke_reason: r.get(22)?,
            created_at: r.get(23)?, detail_count: r.get(24)?,
        }),
    ).optional().map_err(db_err)
}

fn payment_detail_rows(conn: &Connection, payment_id: i64) -> Result<Vec<FeePaymentDetailRow>, String> {
    let mut st = conn.prepare(
        "SELECT d.id, d.payment_id, d.fee_record_id, r.doc_no, r.business_date,
                CASE r.doc_kind WHEN 'inbound' THEN (SELECT vehicle_no FROM weigh_order WHERE id=r.doc_id)
                                WHEN 'outbound' THEN (SELECT vehicle_no FROM outbound_order WHERE id=r.doc_id)
                                ELSE NULL END,
                r.fee_item_name, r.weight_01kg, r.rate_fen, r.amount_fen, d.amount_fen, d.balance_after_fen
         FROM fee_payment_detail d JOIN fee_record r ON r.id = d.fee_record_id
         WHERE d.payment_id = ?1 ORDER BY r.business_date, r.id",
    ).map_err(db_err)?;
    let rows = st.query_map([payment_id], |r| {
        let rec_amount: i64 = r.get(9)?;
        let pay_amount: i64 = r.get(10)?;
        Ok(FeePaymentDetailRow {
            id: r.get(0)?, payment_id: r.get(1)?, fee_record_id: r.get(2)?, doc_no: r.get(3)?,
            business_date: r.get(4)?, vehicle_no: r.get(5)?, fee_item_name: r.get(6)?,
            weight_01kg: r.get(7)?, rate_fen: r.get(8)?, amount_fen: rec_amount,
            paid_fen_before: rec_amount - r.get::<_, i64>(11)? - pay_amount, pay_amount_fen: pay_amount,
            balance_after_fen: r.get(11)?,
        })
    }).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err);
    rows
}

fn payment_view(conn: &Connection, payment_id: i64) -> Result<Option<FeePaymentDetailView>, String> {
    let Some(payment) = load_payment(conn, payment_id)? else { return Ok(None); };
    Ok(Some(FeePaymentDetailView { details: payment_detail_rows(conn, payment_id)?, payment }))
}

fn build_allocation(conn: &Connection, sid: i64, provider_id: i64, record_ids: &[i64], amount_fen: i64) -> Result<(String, Vec<FeePayLine>), String> {
    if amount_fen <= 0 { return Err("付款金额必须大于 0".into()); }
    if record_ids.is_empty() { return Err("请至少选择一笔待付记录".into()); }
    let set: BTreeSet<i64> = record_ids.iter().copied().collect();
    if set.len() != record_ids.len() { return Err("所选记录存在重复，请刷新后重新选择".into()); }
    let ordered: Vec<i64> = set.into_iter().collect();
    let placeholders = vec!["?"; ordered.len()].join(",");
    let sql = format!(
        "SELECT r.id, r.doc_no, r.business_date,
                CASE r.doc_kind WHEN 'inbound' THEN (SELECT vehicle_no FROM weigh_order WHERE id=r.doc_id)
                                WHEN 'outbound' THEN (SELECT vehicle_no FROM outbound_order WHERE id=r.doc_id)
                                ELSE NULL END,
                r.fee_item_name, r.weight_01kg, r.rate_fen, r.amount_fen, r.provider_id, r.status, r.station_id,
                COALESCE((SELECT SUM(d.amount_fen) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id
                           WHERE d.fee_record_id=r.id AND p.status='normal'),0) AS paid_fen
         FROM fee_record r WHERE r.id IN ({placeholders}) ORDER BY r.business_date, r.id"
    );
    let mut st = conn.prepare(&sql).map_err(db_err)?;
    let rows = st.query_map(rusqlite::params_from_iter(ordered.iter()), |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?,
            r.get::<_, String>(4)?, r.get::<_, Option<i64>>(5)?, r.get::<_, Option<i64>>(6)?, r.get::<_, i64>(7)?,
            r.get::<_, Option<i64>>(8)?, r.get::<_, String>(9)?, r.get::<_, i64>(10)?, r.get::<_, i64>(11)?))
    }).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    if rows.len() != ordered.len() { return Err("部分所选记录不存在，请刷新后重新选择".into()); }
    for row in &rows {
        if row.10 != sid { return Err("所选记录包含跨站数据，不能合并付款".into()); }
        if row.8 != Some(provider_id) { return Err("所选记录不属于同一收款对象，不能合并付款".into()); }
        if row.9 != "recorded" { return Err(format!("单据 {} 的费用为免收或已作废，不能付款", row.1)); }
    }
    let provider_name: String = conn.query_row("SELECT name FROM fee_provider WHERE id=?1 AND station_id=?2", params![provider_id, sid], |r| r.get(0))
        .optional().map_err(db_err)?.ok_or_else(|| "收款对象不存在或不属于本站".to_string())?;
    let mut remaining = amount_fen;
    let mut lines = Vec::new();
    for row in rows {
        if remaining <= 0 { break; }
        let unpaid = (row.7 - row.11).max(0);
        if unpaid <= 0 { continue; }
        let pay = remaining.min(unpaid);
        remaining -= pay;
        lines.push(FeePayLine {
            record_id: row.0, doc_no: row.1, business_date: row.2, vehicle_no: row.3, fee_item_name: row.4,
            weight_01kg: row.5, rate_fen: row.6, amount_fen: row.7, paid_fen: row.11, unpaid_fen: unpaid,
            pay_amount_fen: pay, balance_after_fen: unpaid - pay,
        });
    }
    if remaining > 0 {
        return Err(format!("本次付款（{:.2}元）超过所选记录未付余额（{:.2}元），请刷新后确认",
            amount_fen as f64 / 100.0, (amount_fen - remaining) as f64 / 100.0));
    }
    Ok((provider_name, lines))
}

fn canonical_request(input: &FeePayInput) -> Result<String, String> {
    let mut ids = input.record_ids.clone(); ids.sort_unstable(); ids.dedup();
    serde_json::to_string(&serde_json::json!({
        "provider_id": input.provider_id, "record_ids": ids, "amount_fen": input.amount_fen,
        "method": clean(&input.method), "payer_account_id": input.payer_account_id,
        "trade_no": input.trade_no.as_deref().map(clean).filter(|s| !s.is_empty()),
        "remark": input.remark.as_deref().map(clean).filter(|s| !s.is_empty()),
    })).map_err(|e| format!("规范化付款请求失败：{e}"))
}

fn next_fee_pay_no(conn: &Connection) -> Result<String, String> {
    let code = station_code(conn)?;
    let period = Local::now().format("%Y%m").to_string();
    let cur: i64 = conn.query_row(
        "INSERT INTO seq_counter (prefix_key, current, step, updated_at) VALUES (?1, 1, 1, ?2)
         ON CONFLICT(prefix_key) DO UPDATE SET current = current + 1, updated_at = excluded.updated_at
         RETURNING current",
        params![format!("FY:{code}:{period}"), now_iso()], |r| r.get(0),
    ).map_err(|e| format!("生成费用付款单号失败：{e}"))?;
    Ok(format!("FY{code}{period}{cur:06}"))
}

pub fn pay_preview(conn: &Connection, actor: &AuthProfile, input: FeePayPreviewInput) -> Result<FeePayPreview, String> {
    require_permission(conn, actor, "fee.pay", "预览费用付款")?;
    let sid = station_id(conn)?;
    let (provider_name, lines) = build_allocation(conn, sid, input.provider_id, &input.record_ids, input.amount_fen)?;
    let total = lines.iter().map(|l| l.pay_amount_fen).sum();
    Ok(FeePayPreview { provider_id: input.provider_id, provider_name, amount_fen: input.amount_fen, total_allocated_fen: total, lines })
}

pub fn pay(conn: &Connection, actor: &AuthProfile, input: FeePayInput) -> Result<FeePaymentDetailView, String> {
    require_permission(conn, actor, "fee.pay", "登记费用付款")?;
    let sid = station_id(conn)?;
    let request_id = clean(&input.request_id);
    if request_id.is_empty() { return Err("付款请求号不能为空".into()); }
    let method = clean(&input.method);
    let is_direct: i64 = conn.query_row(
        "SELECT COUNT(*) FROM payment_method_def WHERE code=?1 AND is_active=1 AND kind='direct' AND code <> 'credit_writeoff'",
        [&method], |r| r.get(0),
    ).map_err(db_err)?;
    if is_direct == 0 { return Err(format!("付款方式「{method}」不是启用的资金渠道，不能用于费用付款")); }
    let payer: Option<PayerSnapshot> = fund_accounts::resolve_payer(conn, &method, input.payer_account_id)?;
    let payload = canonical_request(&input)?;
    let existing: Option<(i64, String, String)> = conn.query_row(
        "SELECT id, request_payload, pay_no FROM fee_payment WHERE station_id=?1 AND request_id=?2",
        params![sid, request_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional().map_err(db_err)?;
    if let Some((id, old_payload, _)) = existing {
        if old_payload != payload { return Err("同一请求号已用于另一笔付款，请刷新后重新提交".into()); }
        return payment_view(conn, id)?.ok_or_else(|| "原付款单读取失败".to_string());
    }
    let (provider_name, lines) = build_allocation(conn, sid, input.provider_id, &input.record_ids, input.amount_fen)?;
    if input.expected_allocations.is_empty() { return Err("付款须携带预览分配与每笔原余额，请刷新预览后重新确认".into()); }
    let mut expected = std::collections::BTreeMap::new();
    for e in &input.expected_allocations {
        if expected.insert(e.record_id, (e.expected_unpaid_fen, e.expected_pay_fen)).is_some() {
            return Err("预览分配包含重复记录，请刷新后重新确认".into());
        }
    }
    if expected.len() != lines.len() { return Err("余额已变化，请刷新后确认".into()); }
    for l in &lines {
        if expected.get(&l.record_id) != Some(&(l.unpaid_fen, l.pay_amount_fen)) { return Err("余额已变化，请刷新后确认".into()); }
    }
    let now = now_iso();
    let pay_no = next_fee_pay_no(conn)?;
    conn.execute(
        "INSERT INTO fee_payment (station_id, pay_no, request_id, request_payload, provider_id, provider_name,
            amount_fen, method, payer_account_id, trade_no, payer_account_name, payer_bank_name,
            payer_holder_name, payer_account_tail, paid_at, operator_id, remark, status, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,'normal',?15)",
        params![sid, pay_no, request_id, payload, input.provider_id, provider_name, input.amount_fen, method,
            payer.as_ref().map(|p| p.id),
            input.trade_no.as_deref().map(clean).filter(|s| !s.is_empty()),
            payer.as_ref().map(|p| p.name.as_str()),
            payer.as_ref().and_then(|p| p.bank_name.as_deref()),
            payer.as_ref().and_then(|p| p.holder_name.as_deref()),
            payer.as_ref().and_then(|p| p.account_tail.as_deref()),
            now, actor.id, input.remark.as_deref().map(clean).filter(|s| !s.is_empty())],
    ).map_err(db_err)?;
    let payment_id = conn.last_insert_rowid();
    for l in &lines {
        conn.execute(
            "INSERT INTO fee_payment_detail (payment_id, fee_record_id, amount_fen, balance_after_fen, created_at) VALUES (?1,?2,?3,?4,?5)",
            params![payment_id, l.record_id, l.pay_amount_fen, l.balance_after_fen, now],
        ).map_err(db_err)?;
    }
    audit(conn, actor, "fee.pay", "fee_payment", &pay_no, Some(&format!(
        "收款 {}，付款 {:.2} 元，核销 {} 笔（{}）", provider_name, input.amount_fen as f64 / 100.0, lines.len(),
        lines.iter().map(|l| l.doc_no.as_str()).collect::<Vec<_>>().join("、")
    )), None);
    payment_view(conn, payment_id)?.ok_or_else(|| "付款登记后读取失败".to_string())
}

fn payment_where(f: &FeePaymentFilters, sid: i64) -> (String, Vec<rusqlite::types::Value>) {
    let mut sql = String::from(" WHERE p.station_id = ?1");
    let mut vals: Vec<rusqlite::types::Value> = vec![sid.into()];
    if let Some(d) = f.date_from.as_deref().map(clean).filter(|s| !s.is_empty()) { sql.push_str(" AND substr(p.paid_at,1,10) >= ?"); vals.push(d.into()); }
    if let Some(d) = f.date_to.as_deref().map(clean).filter(|s| !s.is_empty()) { sql.push_str(" AND substr(p.paid_at,1,10) <= ?"); vals.push(d.into()); }
    if let Some(v) = f.provider_id { sql.push_str(" AND p.provider_id = ?"); vals.push(v.into()); }
    if let Some(s) = f.status.as_deref().map(clean).filter(|s| !s.is_empty()) {
        if s == "normal" || s == "revoked" { sql.push_str(" AND p.status = ?"); vals.push(s.into()); }
    }
    (sql, vals)
}

pub fn payment_list(conn: &Connection, actor: &AuthProfile, f: FeePaymentFilters) -> Result<FeePaymentPage, String> {
    require_permission(conn, actor, "fee.view", "查看费用付款记录")?;
    let sid = station_id(conn)?;
    let (where_sql, vals) = payment_where(&f, sid);
    let page = f.page.unwrap_or(1).max(1);
    let page_size = f.page_size.unwrap_or(50).clamp(1, 500);
    let total: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM fee_payment p{where_sql}"), rusqlite::params_from_iter(vals.iter().cloned()), |r| r.get(0)).map_err(db_err)?;
    let mut sql = format!(
        "SELECT p.id, p.station_id, p.pay_no, p.request_id, p.provider_id, p.provider_name, p.amount_fen,
                p.method, COALESCE(m.name, p.method), p.payer_account_id, p.payer_account_name,
                p.payer_bank_name, p.payer_holder_name, p.payer_account_tail, p.trade_no, p.paid_at,
                p.operator_id, COALESCE(u.display_name, CAST(p.operator_id AS TEXT)), p.remark, p.status,
                p.revoked_at, p.revoked_by, p.revoke_reason, p.created_at,
                (SELECT COUNT(*) FROM fee_payment_detail d WHERE d.payment_id=p.id)
         FROM fee_payment p LEFT JOIN payment_method_def m ON m.code=p.method LEFT JOIN user_account u ON u.id=p.operator_id
         {where_sql} ORDER BY p.paid_at DESC, p.id DESC LIMIT ? OFFSET ?"
    );
    let _ = &mut sql;
    let mut qvals = vals.clone();
    qvals.push((page_size as i64).into());
    qvals.push((((page - 1) * page_size) as i64).into());
    let mut st = conn.prepare(&sql).map_err(db_err)?;
    let rows = st.query_map(rusqlite::params_from_iter(qvals), |r| Ok(FeePaymentRow {
        id: r.get(0)?, station_id: r.get(1)?, pay_no: r.get(2)?, request_id: r.get(3)?,
        provider_id: r.get(4)?, provider_name: r.get(5)?, amount_fen: r.get(6)?, method: r.get(7)?,
        method_name: r.get(8)?, payer_account_id: r.get(9)?, payer_account_name: r.get(10)?,
        payer_bank_name: r.get(11)?, payer_holder_name: r.get(12)?, payer_account_tail: r.get(13)?,
        trade_no: r.get(14)?, paid_at: r.get(15)?, operator_id: r.get(16)?, operator_name: r.get(17)?,
        remark: r.get(18)?, status: r.get(19)?, revoked_at: r.get(20)?, revoked_by: r.get(21)?,
        revoke_reason: r.get(22)?, created_at: r.get(23)?, detail_count: r.get(24)?,
    })).map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
    let today_s = today();
    let month = today_s[..7].to_string();
    let summary = FeePaymentSummary {
        paid_fen: conn.query_row(&format!("SELECT COALESCE(SUM(p.amount_fen),0) FROM fee_payment p{where_sql} AND p.status='normal'"), rusqlite::params_from_iter(vals.iter().cloned()), |r| r.get(0)).map_err(db_err)?,
        today_paid_fen: conn.query_row("SELECT COALESCE(SUM(amount_fen),0) FROM fee_payment WHERE station_id=?1 AND status='normal' AND substr(paid_at,1,10)=?2", params![sid, today_s], |r| r.get(0)).map_err(db_err)?,
        month_paid_fen: conn.query_row("SELECT COALESCE(SUM(amount_fen),0) FROM fee_payment WHERE station_id=?1 AND status='normal' AND substr(paid_at,1,7)=?2", params![sid, month], |r| r.get(0)).map_err(db_err)?,
        unpaid_all_fen: conn.query_row("SELECT COALESCE(SUM(r.amount_fen - COALESCE((SELECT SUM(d.amount_fen) FROM fee_payment_detail d JOIN fee_payment p ON p.id=d.payment_id WHERE d.fee_record_id=r.id AND p.status='normal'),0)),0) FROM fee_record r WHERE r.station_id=?1 AND r.status='recorded'", [sid], |r| r.get(0)).map_err(db_err)?,
    };
    Ok(FeePaymentPage { rows, total, page, page_size, summary })
}

pub fn payment_get(conn: &Connection, actor: &AuthProfile, payment_id: i64) -> Result<Option<FeePaymentDetailView>, String> {
    require_permission(conn, actor, "fee.view", "查看费用付款详情")?;
    let sid = station_id(conn)?;
    let Some(view) = payment_view(conn, payment_id)? else { return Ok(None); };
    if view.payment.station_id != sid { return Err("付款单不属于当前站点".into()); }
    Ok(Some(view))
}

pub fn payment_revoke(conn: &Connection, actor: &AuthProfile, payment_id: i64, reason: &str) -> Result<FeePaymentDetailView, String> {
    require_permission(conn, actor, "fee.revoke", "撤销费用付款")?;
    let sid = station_id(conn)?;
    let reason = clean(reason);
    if reason.chars().count() < 4 { return Err("撤销原因不得少于 4 个字，须注明「登记错误」或「已退款」及凭据".into()); }
    let Some(payment) = load_payment(conn, payment_id)? else { return Err("付款单不存在".into()); };
    if payment.station_id != sid { return Err("付款单不属于当前站点".into()); }
    if payment.status == "revoked" { return payment_view(conn, payment_id)?.ok_or_else(|| "付款单读取失败".to_string()); }
    let now = now_iso();
    let rows = conn.execute("UPDATE fee_payment SET status='revoked', revoked_at=?1, revoked_by=?2, revoke_reason=?3 WHERE id=?4 AND status='normal'", params![now, actor.id, reason, payment_id]).map_err(db_err)?;
    if rows != 1 { return payment_view(conn, payment_id)?.ok_or_else(|| "付款单读取失败".to_string()); }
    let details = payment_detail_rows(conn, payment_id)?;
    audit(conn, actor, "fee.revoke", "fee_payment", &payment.pay_no, Some(&format!(
        "撤销 {} {:.2} 元，原因：{}；受影响记录：{}", payment.provider_name, payment.amount_fen as f64 / 100.0, reason,
        details.iter().map(|d| format!("{}（{:.2}元）", d.doc_no, d.pay_amount_fen as f64 / 100.0)).collect::<Vec<_>>().join("、")
    )), None);
    payment_view(conn, payment_id)?.ok_or_else(|| "撤销后读取付款单失败".to_string())
}

/// 某张单据上每个费用项目的记录摘要——打印模板按「单个费用项目 / 对应的工人」取值时读它。
///
/// 与 `fee_detail` 那段聚合文本同源（同一张 `fee_record`），但拆成一条条结构化的行：
/// 模板里绑的是 `fee:<fee_item_id>:amount` / `fee:<fee_item_id>:provider`，取值要能按项目 id
/// 精确找到「这一项」而不是在拼接好的中文句子里反解。已作废的不返回（作废记录不该再印上票）。
/// 只在单据详情（`orders::load_order_full` / `outbound::detail`）挂载，列表不查这一趟。
#[derive(Debug, Clone, Serialize)]
pub struct FeeLine {
    pub fee_item_id: i64,
    pub fee_item_name: String,
    /// 0074 加工单同项目多档时，标出这是哪一档（由 rate_key 反查费率档名）
    pub tier_name: Option<String>,
    pub status: String,
    pub is_exempt: i64,
    pub provider_id: Option<i64>,
    pub provider_name: Option<String>,
    pub payer: Option<String>,
    pub amount_fen: i64,
}

/// 读某张单据的费用记录摘要（按记录 id 顺序）。`doc_kind` 取 `inbound` / `outbound`。
///
/// 票面与台账吃的是**金额**，不是流程状态词：未结算单据上金额还没落定的行，
/// 按记录已锁定的单价 × 单据当前重量给出预估（与粮款「金额（预估）」同一口径）；
/// 单价或计费重量取不到才留 0（前端按「待结算」展示）。结算落定后一律是实额。
pub(crate) fn doc_lines(conn: &Connection, doc_kind: &str, doc_id: i64) -> Result<Vec<FeeLine>, String> {
    // 单据开放状态与现重：只有还开着的单才打预估；已结算/作废行一律用落库实额
    let (open, net, settle): (bool, Option<i64>, Option<i64>) = match doc_kind {
        "inbound" => conn
            .query_row(
                "SELECT status NOT IN ('voided','rejected','settled','paid','archived','reversed'), net_weight_01kg, settlement_weight_01kg
                   FROM weigh_order WHERE id=?1",
                params![doc_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional().map_err(db_err)?.unwrap_or((false, None, None)),
        "outbound" => conn
            .query_row(
                "SELECT status = 'draft', net_weight_01kg, NULL FROM outbound_order WHERE id=?1",
                params![doc_id], |r| Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?, r.get::<_, Option<i64>>(2)?)),
            )
            .optional().map_err(db_err)?.unwrap_or((false, None, None)),
        "processing" => conn
            .query_row(
                "SELECT status = 'draft', total_input_01kg, NULL FROM processing_order WHERE id=?1",
                params![doc_id], |r| Ok((r.get(0)?, r.get::<_, Option<i64>>(1)?, r.get::<_, Option<i64>>(2)?)),
            )
            .optional().map_err(db_err)?.unwrap_or((false, None, None)),
        _ => return Err("单据类型只能为入库、出库或加工".into()),
    };
    // 加工单按档分组，档名从费率表反查（同一项目多档时看得出是哪一档）
    let tier_names: std::collections::BTreeMap<i64, String> = if doc_kind == "processing" {
        let mut st = conn.prepare("SELECT id, tier_name FROM fee_rate").map_err(db_err)?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get::<_, String>(1)?)))
            .map_err(db_err)?.collect::<Result<Vec<_>, _>>().map_err(db_err)?;
        rows.into_iter().collect()
    } else { Default::default() };
    let groups = if doc_kind == "processing" {
        let mut part = processing_participants(conn, doc_id)?;
        for extra in processing_tier_items(conn, doc_id)? {
            if !part.contains(&extra) { part.push(extra); }
        }
        let part = if part.is_empty() { None } else { Some(part.as_slice()) };
        processing_fee_groups(conn, station_id(conn)?, doc_id, part, false)?
    } else { Vec::new() };
    let mut st = conn
        .prepare(
            "SELECT fee_item_id, fee_item_name, status, is_exempt, provider_id, provider_name, payer, amount_fen,
                    weight_basis, rate_fen, rate_key
               FROM fee_record
              WHERE doc_kind = ?1 AND doc_id = ?2 AND status <> 'voided'
              ORDER BY id",
        )
        .map_err(db_err)?;
    let rows = st
        .query_map(params![doc_kind, doc_id], |r| {
            let amount: i64 = r.get(7)?;
            let basis: Option<String> = r.get(8)?;
            let rate: Option<i64> = r.get(9)?;
            let item_id: i64 = r.get(0)?;
            let rate_key: String = r.get(10)?;
            // 加工按价格档各算各的；入库/出库沿用单据现重（按次计费预估＝单价本身）
            let w = if doc_kind == "processing" {
                groups.iter().find(|g| g.fee_item_id == item_id && g.rate_key == rate_key).map(|g| g.weight_01kg)
            } else {
                match basis.as_deref() {
                    None => Some(10_000),
                    Some("settlement") => if doc_kind == "outbound" { net } else { settle },
                    _ => net,
                }
            };
            let est = match (rate, w.filter(|x| *x > 0)) {
                (Some(rate), Some(w)) => (w * rate + 5000) / 10000,
                _ => 0,
            };
            let tier_name = rate_key.strip_prefix("r:").and_then(|v| v.parse::<i64>().ok())
                .and_then(|id| tier_names.get(&id)).cloned();
            Ok(FeeLine {
                fee_item_id: r.get(0)?,
                fee_item_name: r.get(1)?,
                tier_name,
                status: r.get(2)?,
                is_exempt: r.get(3)?,
                provider_id: r.get(4)?,
                provider_name: r.get(5)?,
                payer: r.get(6)?,
                amount_fen: if amount > 0 || !open { amount } else { est },
            })
        })
        .map_err(db_err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
}

// ------------------------------------------------------------------- Tauri 命令

fn cmd_actor(app: &AppHandle) -> Result<AuthProfile, String> {
    auth::current_actor(app).ok_or_else(|| "登录已失效或已锁屏，请先解锁再继续作业".to_string())
}

async fn spawn_read<T: Send + 'static>(app: AppHandle, what: &'static str, f: impl FnOnce(&Connection) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, f)).await.map_err(|e| format!("{what}任务失败：{e}"))?
}
async fn spawn_actor<T: Send + 'static>(app: AppHandle, what: &'static str, f: impl FnOnce(&Connection, &AuthProfile) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let pool = pool_of(&app)?;
    let actor = cmd_actor(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, |c| f(c, &actor))).await.map_err(|e| format!("{what}任务失败：{e}"))?
}

#[tauri::command]
pub async fn fee_item_list(app: AppHandle, filters: FeeItemFilters) -> Result<Vec<FeeItem>, String> {
    spawn_read(app, "读取费用项目", move |c| item_list(c, filters)).await
}
#[tauri::command]
pub async fn fee_item_save(app: AppHandle, input: FeeItemSaveInput) -> Result<FeeItem, String> {
    spawn_actor(app, "保存费用项目", move |c, a| item_save(c, a, input)).await
}
#[tauri::command]
pub async fn fee_provider_list(app: AppHandle, filters: FeeProviderFilters) -> Result<Vec<FeeProvider>, String> {
    spawn_read(app, "读取收款对象", move |c| provider_list(c, filters)).await
}
#[tauri::command]
pub async fn fee_provider_save(app: AppHandle, input: FeeProviderSaveInput) -> Result<FeeProvider, String> {
    spawn_actor(app, "保存收款对象", move |c, a| provider_save(c, a, input)).await
}
#[tauri::command]
pub async fn fee_rate_list(app: AppHandle, filters: FeeRateFilters) -> Result<Vec<FeeRate>, String> {
    spawn_actor(app, "读取费率规则", move |c, a| rate_list(c, filters, a)).await
}
#[tauri::command]
pub async fn fee_rate_save(app: AppHandle, input: FeeRateSaveInput) -> Result<FeeRate, String> {
    spawn_actor(app, "保存费率规则", move |c, a| rate_save(c, a, input)).await
}
#[tauri::command]
pub async fn fee_doc_get(app: AppHandle, input: FeeDocRef) -> Result<Option<FeeDocView>, String> {
    spawn_actor(app, "读取单据费用", move |c, a| get_doc_view(c, a, &input.doc_kind, input.doc_id)).await
}
#[tauri::command]
pub async fn fee_assign(app: AppHandle, input: FeeAssignInput) -> Result<FeeDocView, String> {
    spawn_actor(app, "登记费用信息", move |c, a| assign(c, a, input)).await
}
#[tauri::command]
pub async fn fee_preview(app: AppHandle, input: FeePreviewInput) -> Result<FeeDocView, String> {
    spawn_actor(app, "试算费用", move |c, a| preview(c, a, input)).await
}
#[tauri::command]
pub async fn fee_record_list(app: AppHandle, filters: FeeRecordFilters) -> Result<FeeRecordPage, String> {
    spawn_actor(app, "读取费用明细", move |c, a| record_list(c, a, filters)).await
}
#[tauri::command]
pub async fn fee_provider_summary(app: AppHandle, filters: FeeRecordFilters) -> Result<Vec<FeeProviderSummaryRow>, String> {
    spawn_actor(app, "读取费用汇总", move |c, a| provider_summary(c, a, filters)).await
}
#[tauri::command]
pub async fn fee_pay_preview(app: AppHandle, input: FeePayPreviewInput) -> Result<FeePayPreview, String> {
    spawn_actor(app, "预览费用付款", move |c, a| pay_preview(c, a, input)).await
}
#[tauri::command]
pub async fn fee_pay(app: AppHandle, input: FeePayInput) -> Result<FeePaymentDetailView, String> {
    spawn_actor(app, "登记费用付款", move |c, a| pay(c, a, input)).await
}
#[tauri::command]
pub async fn fee_payment_list(app: AppHandle, filters: FeePaymentFilters) -> Result<FeePaymentPage, String> {
    spawn_actor(app, "读取付款记录", move |c, a| payment_list(c, a, filters)).await
}
#[tauri::command]
pub async fn fee_payment_get(app: AppHandle, payment_id: i64) -> Result<Option<FeePaymentDetailView>, String> {
    spawn_actor(app, "读取付款详情", move |c, a| payment_get(c, a, payment_id)).await
}
#[tauri::command]
pub async fn fee_payment_revoke(app: AppHandle, payment_id: i64, reason: String) -> Result<FeePaymentDetailView, String> {
    spawn_actor(app, "撤销费用付款", move |c, a| payment_revoke(c, a, payment_id, &reason)).await
}
