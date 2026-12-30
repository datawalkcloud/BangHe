//! 损耗管理（docs/design/briefs/库存调拨-开发设计与验收 §7/§8）
//!
//! 损耗回答「哪次作业减少了多少」：一单一仓一品种，登记本站**已入账库存实际发生**
//! 的减少。两种算法（§7.1）：
//!
//!  - `before_after`——烘干/晾晒/筛选：填作业前后重量，损耗量 = 前重 − 后重；
//!  - `direct`——已知损耗量直接填，前后重量留空、损耗率显示「—」。
//!
//! 成功后一张损耗单 + **一条 out 流水** + 一条审计；既不产生销售额和应收款，
//! 也不改变采购结算（§7.1）。红冲反向补一条 in 指回原行。`stock_movement.kind`
//! 的预留值 `loss` 不用（§8.1：方向以增减为准，「损耗」语义由 loss_id 反查）。
//!
//! ## 防重复扣减的三道闸（§7.2）
//!
//!  1. **库存版本（revision）**：与盘点同一条纪律，弹窗拿着旧「当前库存」来确认会被拦。
//!  2. **可用量硬拦截**：损耗必须 > 0 且 ≤ 当前可用量；结存零/负、仓或品种停用直接拒。
//!     全部损耗（=可用量）须前端带 `confirm_full` 二次确认（§7.1）。
//!  3. **后续有效盘点挡住红冲**：损耗冲回会拆掉盘点基准，先撤最近那张（§8.1）。
//!
//! 同日同仓同品种同重量的提示是**核实引导不是拦截**（§7.2 末段：相同重量可能来自
//! 不同批次），由前端查列表给单号，用户确认后照常落单；请求重试仍走 request_id 幂等。

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::auth::AuthProfile;
use crate::domain::enums::{StockLossCalcMode, StockLossType};
use crate::orders::{audit_strict, next_no, read_only, write_tx};
use crate::stock::{map_move_row, MovementRow, MOVE_SELECT};
use crate::stock_transfer::ton_text;

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

/// 损耗类型的界面名（审计与流水备注用；值域在 `domain/enums.rs`）。
fn type_label(t: &StockLossType) -> &'static str {
    match t {
        StockLossType::Drying => "烘干损耗",
        StockLossType::Sunning => "晾晒损耗",
        StockLossType::Screening => "筛选除杂",
        StockLossType::Natural => "自然损耗",
        StockLossType::Mold => "霉变报损",
        StockLossType::Transport => "运输损耗",
        StockLossType::Other => "其他损耗",
    }
}

// ----------------------------------------------------------------------- 读

#[derive(Debug, Clone, Serialize)]
pub struct StockLossRow {
    pub id: i64,
    pub loss_no: String,
    pub business_date: String,
    pub warehouse_id: i64,
    pub warehouse_name: String,
    pub variety_id: i64,
    pub variety_name: String,
    pub loss_type: String,
    pub calc_mode: String,
    /// 作业前重量（direct 录入时为空）
    pub before_weight_01kg: Option<i64>,
    /// 作业后重量（本次作业产出，不是整仓实盘数，§7.1 加粗提醒）
    pub after_weight_01kg: Option<i64>,
    pub loss_01kg: i64,
    /// 前后水分（0~100，仅烘干/晾晒选填，只作追溯不扣重）
    pub moisture_before: Option<f64>,
    pub moisture_after: Option<f64>,
    /// 确认前后的整仓结存快照
    pub balance_before_01kg: i64,
    pub balance_after_01kg: i64,
    pub status: String,
    pub remark: Option<String>,
    pub operator_id: i64,
    pub operator_name: String,
    pub operated_at: String,
    pub reverse_reason: Option<String>,
    pub reversed_by: Option<i64>,
    pub reversed_by_name: Option<String>,
    pub reversed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StockLossDetail {
    #[serde(flatten)]
    pub loss: StockLossRow,
    /// 确认一条 out；红冲再补一条 in。
    pub movements: Vec<MovementRow>,
}

pub(crate) const LOSS_SELECT: &str = "SELECT l.id, l.loss_no, l.business_date,
        l.warehouse_id, w.name,
        l.variety_id, v.name,
        l.loss_type, l.calc_mode,
        l.before_weight_01kg, l.after_weight_01kg, l.loss_01kg,
        l.moisture_before, l.moisture_after,
        l.balance_before_01kg, l.balance_after_01kg,
        l.status, l.remark,
        l.operator_id, COALESCE(u.display_name, '—'), l.operated_at,
        l.reverse_reason, l.reversed_by, ru.display_name, l.reversed_at
   FROM stock_loss l
   JOIN warehouse w ON w.id = l.warehouse_id
   JOIN grain_variety v ON v.id = l.variety_id
   LEFT JOIN user_account u  ON u.id  = l.operator_id
   LEFT JOIN user_account ru ON ru.id = l.reversed_by";

fn map_loss_row(r: &rusqlite::Row) -> rusqlite::Result<StockLossRow> {
    Ok(StockLossRow {
        id: r.get(0)?,
        loss_no: r.get(1)?,
        business_date: r.get(2)?,
        warehouse_id: r.get(3)?,
        warehouse_name: r.get(4)?,
        variety_id: r.get(5)?,
        variety_name: r.get(6)?,
        loss_type: r.get(7)?,
        calc_mode: r.get(8)?,
        before_weight_01kg: r.get(9)?,
        after_weight_01kg: r.get(10)?,
        loss_01kg: r.get(11)?,
        moisture_before: r.get(12)?,
        moisture_after: r.get(13)?,
        balance_before_01kg: r.get(14)?,
        balance_after_01kg: r.get(15)?,
        status: r.get(16)?,
        remark: r.get(17)?,
        operator_id: r.get(18)?,
        operator_name: r.get(19)?,
        operated_at: r.get(20)?,
        reverse_reason: r.get(21)?,
        reversed_by: r.get(22)?,
        reversed_by_name: r.get(23)?,
        reversed_at: r.get(24)?,
    })
}

pub fn load_row(conn: &Connection, id: i64) -> Result<Option<StockLossRow>, String> {
    conn.query_row(&format!("{LOSS_SELECT} WHERE l.id = ?1"), params![id], map_loss_row)
        .optional()
        .map_err(|e| format!("读取损耗单失败：{e}"))
}

fn loss_movements(conn: &Connection, loss_id: i64) -> Result<Vec<MovementRow>, String> {
    let sql = format!("{MOVE_SELECT} WHERE m.loss_id = ?1 ORDER BY m.id");
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取损耗流水失败：{e}"))?;
    stmt.query_map(params![loss_id], map_move_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取损耗流水失败：{e}"))
}

fn load_detail(conn: &Connection, id: i64) -> Result<StockLossDetail, String> {
    let row = load_row(conn, id)?.ok_or_else(|| "损耗单不存在".to_string())?;
    let movements = loss_movements(conn, id)?;
    Ok(StockLossDetail { loss: row, movements })
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct LossFilters {
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub warehouse_id: Option<i64>,
    #[serde(default)]
    pub variety_id: Option<i64>,
    #[serde(default)]
    pub loss_type: Option<String>,
    /// done 有效 / reversed 已红冲（空＝全部）
    #[serde(default)]
    pub status: Option<String>,
    /// 损耗量精确匹配（弹窗「同日同量」查重改服务端过滤，复查 §6）
    #[serde(default)]
    pub loss_01kg: Option<i64>,
    #[serde(default)]
    pub page: Option<i64>,
    #[serde(default)]
    pub page_size: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LossPage {
    pub rows: Vec<StockLossRow>,
    pub total: i64,
    /// 有效损耗合计（全筛选范围，排除已红冲，§7.1）
    pub loss_sum_01kg: i64,
}

fn loss_where(f: &LossFilters) -> (String, Vec<Box<dyn rusqlite::ToSql>>) {
    let mut where_sql = String::from(" WHERE 1 = 1");
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let mut n = 0usize;
    let mut push = |frag: &str, val: Box<dyn rusqlite::ToSql>| {
        n += 1;
        where_sql.push_str(&frag.replace('$', &format!("?{n}")));
        args.push(val);
    };
    if let Some(w) = f.warehouse_id {
        push(" AND l.warehouse_id = $", Box::new(w));
    }
    if let Some(v) = f.variety_id {
        push(" AND l.variety_id = $", Box::new(v));
    }
    if let Some(d) = f.date_from.clone().filter(|s| !s.is_empty()) {
        push(" AND l.business_date >= $", Box::new(d));
    }
    if let Some(d) = f.date_to.clone().filter(|s| !s.is_empty()) {
        push(" AND l.business_date <= $", Box::new(d));
    }
    if let Some(t) = f.loss_type.as_deref().filter(|s| *s != "all" && !s.is_empty()) {
        push(" AND l.loss_type = $", Box::new(t.to_string()));
    }
    if let Some(s) = f.status.as_deref().filter(|s| *s != "all" && !s.is_empty()) {
        push(" AND l.status = $", Box::new(s.to_string()));
    }
    if let Some(w) = f.loss_01kg {
        push(" AND l.loss_01kg = $", Box::new(w));
    }
    (where_sql, args)
}

pub fn list(conn: &Connection, f: &LossFilters) -> Result<LossPage, String> {
    let page = f.page.unwrap_or(1).max(1);
    let size = f.page_size.unwrap_or(50).clamp(1, 2000);
    let (where_sql, mut args) = loss_where(f);

    let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(1) FROM stock_loss l{where_sql}"),
            rusqlite::params_from_iter(args.iter()),
            |r| r.get(0),
        )
        .map_err(|e| format!("统计损耗记录失败：{e}"))?;

    let summary_where = format!("{where_sql} AND l.status = 'done'");
    let loss_sum_01kg: i64 = conn
        .query_row(
            &format!("SELECT COALESCE(SUM(l.loss_01kg), 0) FROM stock_loss l{summary_where}"),
            rusqlite::params_from_iter(args.iter()),
            |r| r.get(0),
        )
        .map_err(|e| format!("汇总损耗量失败：{e}"))?;

    let n = args.len();
    args.push(Box::new(size));
    args.push(Box::new((page - 1) * size));
    let sql = format!(
        "{LOSS_SELECT}{where_sql} ORDER BY l.operated_at DESC, l.id DESC LIMIT ?{} OFFSET ?{}",
        n + 1,
        n + 2
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取损耗记录失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), map_loss_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取损耗记录失败：{e}"))?;
    Ok(LossPage { rows, total, loss_sum_01kg })
}

// ----------------------------------------------------------------------- 写

#[derive(Debug, Clone, Deserialize)]
pub struct LossCreateInput {
    pub request_id: String,
    /// 允许补录过去日期，禁止未来（§7.1；与调拨同一取舍）
    pub business_date: String,
    pub warehouse_id: i64,
    pub variety_id: i64,
    pub revision: String,
    pub loss_type: String,
    pub calc_mode: String,
    pub before_weight_01kg: Option<i64>,
    pub after_weight_01kg: Option<i64>,
    /// direct 模式的损耗量；before_after 模式由前重−后重算出，不接受前端值
    pub loss_01kg: Option<i64>,
    pub moisture_before: Option<f64>,
    pub moisture_after: Option<f64>,
    pub remark: Option<String>,
    /// 「本次将扣光该仓该品种全部库存」的二次确认标记（§7.1 全部损耗）
    pub confirm_full: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LossReverseInput {
    pub loss_id: i64,
    pub request_id: String,
    pub reason: String,
}

fn same_content(cur: &StockLossRow, input: &LossCreateInput) -> bool {
    let opt_eq = |a: Option<i64>, b: Option<i64>| a == b;
    let moist_eq = |a: Option<f64>, b: Option<f64>| match (a, b) {
        (Some(x), Some(y)) => (x - y).abs() < f64::EPSILON,
        (None, None) => true,
        _ => false,
    };
    // direct 模式的载荷就是损耗量本身——漏比它，同号「2 吨改 3 吨」会被当成同内容取回原单
    // （复查 §2 实测）；before_after 的前后重量已覆盖最终量，无需再比。
    let same_loss = cur.calc_mode != "direct" || cur.loss_01kg == input.loss_01kg.unwrap_or(i64::MIN);
    cur.business_date == input.business_date
        && cur.warehouse_id == input.warehouse_id
        && cur.variety_id == input.variety_id
        && cur.loss_type == input.loss_type
        && cur.calc_mode == input.calc_mode
        && same_loss
        && opt_eq(cur.before_weight_01kg, input.before_weight_01kg)
        && opt_eq(cur.after_weight_01kg, input.after_weight_01kg)
        && moist_eq(cur.moisture_before, input.moisture_before)
        && moist_eq(cur.moisture_after, input.moisture_after)
        && cur.remark.clone().unwrap_or_default() == input.remark.clone().unwrap_or_default().trim()
}

fn require_active_warehouse(conn: &Connection, id: i64) -> Result<String, String> {
    let row: Option<(String, i64, Option<String>)> = conn
        .query_row(
            "SELECT name, is_active, deleted_at FROM warehouse WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取仓房档案失败：{e}"))?;
    let Some((name, active, deleted)) = row else {
        return Err("仓房不存在，请重新选择".into());
    };
    if deleted.is_some() || active != 1 {
        return Err(format!("仓房「{name}」已停用，不能登记损耗"));
    }
    Ok(name)
}

fn require_active_variety(conn: &Connection, id: i64) -> Result<String, String> {
    let row: Option<(String, i64, Option<String>)> = conn
        .query_row(
            "SELECT name, is_active, deleted_at FROM grain_variety WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取品种档案失败：{e}"))?;
    let Some((name, active, deleted)) = row else {
        return Err("品种不存在，请重新选择".into());
    };
    if deleted.is_some() || active != 1 {
        return Err(format!("品种「{name}」已停用，不能登记损耗"));
    }
    Ok(name)
}

fn check_date(raw: &str) -> Result<String, String> {
    let d = raw.trim().to_string();
    // 真实日历校验（复查 §6，与调拨同一手法）：chrono 的 %m/%d 会放过不补零的
    // "2026-1-1"，解析结果还要规范化回比对；2025-02-30 这类不存在日期直接拒
    let parsed = chrono::NaiveDate::parse_from_str(&d, "%Y-%m-%d")
        .ok()
        .filter(|x| x.format("%Y-%m-%d").to_string() == d);
    if parsed.is_none() {
        return Err("业务日期无效，格式应为 YYYY-MM-DD 且是真实存在的日期".into());
    }
    if d > today() {
        return Err(format!("业务日期 {d} 晚于今天，不能往未来记账"));
    }
    Ok(d)
}

/// 水分只陪烘干/晾晒（§7.1），且 0~100；其余类型传了直接拒——静默丢弃会让人以为记下了。
fn check_moisture(t: &StockLossType, raw: Option<f64>, side: &str) -> Result<Option<f64>, String> {
    let Some(m) = raw else { return Ok(None) };
    if !matches!(t, StockLossType::Drying | StockLossType::Sunning) {
        return Err(format!("只有烘干、晾晒可以记录{side}水分；其他类型请直接清空"));
    }
    if m < 0.0 || m > 100.0 || !m.is_finite() {
        return Err(format!("{side}水分必须在 0% 到 100% 之间"));
    }
    Ok(Some(m))
}

/// 确认损耗：算量、核版本、核可用量、写单 + 一条 out 流水 + 审计，同一事务。
pub fn create(conn: &Connection, actor: &AuthProfile, input: &LossCreateInput) -> Result<StockLossDetail, String> {
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("请求标识缺失，请关闭弹窗重新打开后再试".into());
    }
    let business_date = check_date(&input.business_date)?;
    let wh_name = require_active_warehouse(conn, input.warehouse_id)?;
    let var_name = require_active_variety(conn, input.variety_id)?;
    let t = <StockLossType as std::str::FromStr>::from_str(&input.loss_type)
        .map_err(|_| "损耗类型不在值域内，请重新选择".to_string())?;
    let mode = <StockLossCalcMode as std::str::FromStr>::from_str(&input.calc_mode)
        .map_err(|_| "计算方式不在值域内，请重新选择".to_string())?;

    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM stock_loss WHERE request_id = ?1",
            params![request_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("核对请求标识失败：{e}"))?;
    if let Some(id) = existing {
        let cur = load_row(conn, id)?.ok_or_else(|| "读取已有损耗单失败".to_string())?;
        // 幂等口径是「同操作人 + 同标识 + 同内容」（§3.3.2）：别人占用的号不能冒领
        if cur.operator_id != actor.id {
            return Err(format!(
                "请求标识已由他人用于损耗单 {}，不能冒用；请重新打开弹窗生成新请求",
                cur.loss_no
            ));
        }
        if same_content(&cur, input) {
            return load_detail(conn, id);
        }
        return Err(format!(
            "请求标识已用于损耗单 {}（{} {} 损耗 {} 吨），不能用它提交另一张内容不同的单；请重新打开弹窗生成新请求",
            cur.loss_no,
            cur.warehouse_name,
            cur.variety_name,
            ton_text(cur.loss_01kg)
        ));
    }

    // 类型附加闸门（§7.1）：「其他」必填说明
    let remark = input.remark.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if t == StockLossType::Other && remark.is_none() {
        return Err("损耗类型选「其他」时必须填写说明：这次损耗到底是什么".into());
    }

    // 算损耗量——**服务端重算**，before_after 不接受前端差值（§8.1 禁止前端指定最终差额）
    let (before, after, loss) = match mode {
        StockLossCalcMode::BeforeAfter => {
            let Some(b) = input.before_weight_01kg else {
                return Err("前后重量计算必须填作业前重量".into());
            };
            let Some(a) = input.after_weight_01kg else {
                return Err("前后重量计算必须填作业后重量".into());
            };
            if b <= 0 {
                return Err("作业前重量必须大于 0；什么都没作业就不要登记损耗".into());
            }
            if a < 0 {
                return Err("作业后重量不能为负".into());
            }
            if a >= b {
                return Err("作业后重量必须小于作业前重量；没有减少就没有损耗，请先核查是否填反".into());
            }
            (Some(b), Some(a), b - a)
        }
        StockLossCalcMode::Direct => {
            let Some(l) = input.loss_01kg else {
                return Err("直接登记损耗量时必须填写损耗重量".into());
            };
            if l <= 0 {
                return Err("损耗重量必须大于 0；没有损耗就不要登记".into());
            }
            (None, None, l)
        }
    };
    let moisture_before = check_moisture(&t, input.moisture_before, "作业前")?;
    let moisture_after = check_moisture(&t, input.moisture_after, "作业后")?;

    let snap = crate::stock::snapshot(conn, input.warehouse_id, input.variety_id)?;
    if input.revision.is_empty() {
        return Err("缺少库存版本，弹窗取数可能失败；请关闭后重新打开".into());
    }
    if input.revision != snap.revision {
        return Err(format!(
            "库存自取数后已变化，当前账面 {} 吨，无法按旧数值扣减；请重新核对库存并重新确认",
            ton_text(snap.balance_01kg),
        ));
    }
    let available = snap.balance_01kg;
    // 结存零/负数不可报损（§7.1；与「先盘亏再报损」的重复扣减防线同族）
    if available <= 0 {
        return Err(format!(
            "{wh}{var}当前可用 {n} 吨，没有已入账库存可以扣减；请先核实账面",
            wh = wh_name,
            var = var_name,
            n = ton_text(available.max(0)),
        ));
    }
    // before_after 模式的前重也受可用量约束（§7.1：作业前重量不超过可用库存）
    if let Some(b) = before {
        if b > available {
            return Err(format!(
                "{wh_name}{var_name}当前可用 {a} 吨，作业前重量 {b} 吨超过了它；38 吨这类数字是本次作业后的产出重量，不是整仓库存",
                a = ton_text(available),
                b = ton_text(b),
            ));
        }
    }
    if loss > available {
        return Err(format!(
            "{wh_name}{var_name}当前可用 {a} 吨，无法扣减损耗 {l} 吨",
            a = ton_text(available),
            l = ton_text(loss),
        ));
    }
    if loss == available && !input.confirm_full {
        return Err(format!(
            "本次将扣光 {wh_name}{var_name} 全部 {a} 吨库存，请核对无误后勾选「确认全部损耗」再提交",
            a = ton_text(available),
        ));
    }

    let loss_no = next_no(conn, "SH")?;
    let now = now_iso();

    conn.execute(
        "INSERT INTO stock_loss (loss_no, request_id, business_date, warehouse_id, variety_id,
                loss_type, calc_mode, before_weight_01kg, after_weight_01kg, loss_01kg,
                moisture_before, moisture_after, revision,
                balance_before_01kg, balance_after_01kg, status, remark, operator_id, operated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 'done', ?16, ?17, ?18)",
        params![
            loss_no,
            request_id,
            business_date,
            input.warehouse_id,
            input.variety_id,
            t.to_string(),
            mode.to_string(),
            before,
            after,
            loss,
            moisture_before,
            moisture_after,
            snap.revision,
            available,
            available - loss,
            remark,
            actor.id,
            now,
        ],
    )
    .map_err(|e| {
        if e.to_string().contains("stock_loss.request_id") {
            "同一请求正在处理中，请稍候重试；若已成功请直接查看损耗管理列表".to_string()
        } else {
            format!("写入损耗单失败：{e}")
        }
    })?;
    let id = conn.last_insert_rowid();

    // 一条出仓流水（§7.1 成功形状）：kind=out 扣本仓，正重量存 loss_01kg
    conn.execute(
        "INSERT INTO stock_movement (kind, from_warehouse_id, loss_id, variety_id, weight_01kg,
                business_date, operated_at, operator_id, remark)
         VALUES ('out', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            input.warehouse_id,
            id,
            input.variety_id,
            loss,
            business_date,
            now,
            actor.id,
            format!("库存损耗 {loss_no}：{}", type_label(&t)),
        ],
    )
    .map_err(|e| format!("写入损耗流水失败：{e}"))?;

    audit_strict(
        conn,
        actor,
        "stock.loss.create",
        "stock_loss",
        &loss_no,
        Some(&format!(
            "登记{label}：{wh_name} {var_name} 损耗 {} 吨（扣减后 {after_wh} 吨，{business_date}）",
            ton_text(loss),
            after_wh = ton_text(available - loss),
            label = type_label(&t),
        )),
        None,
    )?;
    load_detail(conn, id)
}

/// 同仓同品种在损耗**确认之后**还有有效盘点——损耗冲回会拆掉盘点的账，先撤最近那张
/// （§7.2 时间倒序纪律）。盘点与损耗是两张独立表，自增 id 互相不可比：同毫秒先后无法
/// 分辨时**保守拦截**（复查 §5），宁可不冲也不留下对不上的盘点基准。
fn later_valid_count(conn: &Connection, cur: &StockLossRow) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT count_no FROM stock_count
          WHERE warehouse_id = ?1 AND variety_id = ?2 AND status = 'done' AND operated_at >= ?3
          ORDER BY operated_at DESC, id DESC LIMIT 1",
        params![cur.warehouse_id, cur.variety_id, cur.operated_at],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(|e| format!("核对后续盘点失败：{e}"))
}

/// 红冲损耗：done→reversed，追加一条 in 流水（reversal_of 指回原 out 行）。
/// 回仓不产生负库存风险，但要过「后续有效盘点」闸门（§8.1/§9 R02）。
pub fn reverse(conn: &Connection, actor: &AuthProfile, input: &LossReverseInput) -> Result<StockLossDetail, String> {
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("请求标识缺失，请关闭弹窗重新打开后再试".into());
    }
    let reason = input.reason.trim().to_string();
    if reason.is_empty() {
        return Err("红冲原因必须填写，这次损耗为什么不算了，审计要看得懂".into());
    }

    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM stock_loss WHERE reverse_request_id = ?1",
            params![request_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("核对请求标识失败：{e}"))?;
    if let Some(id) = existing {
        if id != input.loss_id {
            return Err("请求标识已用于另一张损耗单的红冲，不能复用；请重新打开弹窗生成新请求".into());
        }
        let cur = load_row(conn, id)?.ok_or_else(|| "读取已红冲损耗单失败".to_string())?;
        if cur.reversed_by != Some(actor.id) {
            return Err("该红冲请求由他人发起，不能冒用；请重新打开弹窗生成新请求".into());
        }
        // 原因属于业务内容：同标识换说法要拒（复查 §2，与调拨同一纪律）
        if cur.reverse_reason.as_deref() != Some(reason.as_str()) {
            return Err("请求标识已用于本单红冲，但原因与已落账的不一致，不能复用；请重新打开弹窗生成新请求".into());
        }
        return load_detail(conn, id);
    }

    let cur = load_row(conn, input.loss_id)?.ok_or_else(|| "损耗单不存在".to_string())?;
    if cur.status == "reversed" {
        return Err("本单已红冲，不能再次红冲".into());
    }
    if let Some(no) = later_valid_count(conn, &cur)? {
        return Err(format!(
            "{} {}在这次损耗之后已有有效盘点单 {no}：请先核实并红冲最近那张盘点，再冲这张损耗（§7.2 按时间倒序处理）",
            cur.warehouse_name, cur.variety_name,
        ));
    }

    // 原始流水必须完整核对（复查 §5，参照调拨）：方向、仓房端别、重量、品种，
    // 任一与主单不符都说明底账坏了——冲回量按主单算，凭坏账冲会留下未抵消的差额
    let orig: Option<(i64, String, Option<i64>, Option<i64>, i64, Option<i64>)> = conn
        .query_row(
            "SELECT id, kind, from_warehouse_id, to_warehouse_id, weight_01kg, variety_id
               FROM stock_movement WHERE loss_id = ?1 AND reversal_of_id IS NULL",
            params![cur.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(|e| format!("读取损耗原始流水失败：{e}"))?;
    let Some((orig_id, kind, from_wh, to_wh, weight, var)) = &orig else {
        return Err("本单在库存账里缺少流水，不能红冲；请先让站长核查数据".to_string());
    };
    if kind != "out"
        || from_wh != &Some(cur.warehouse_id)
        || to_wh != &None
        || *weight != cur.loss_01kg
        || *var != Some(cur.variety_id)
    {
        return Err(format!(
            "原始{kind}流水 #{orig_id} 与主单不符（方向/仓房端别/重量/品种对不上），不能红冲；请先让站长核查数据"
        ));
    }

    let now = now_iso();
    let changed = conn
        .execute(
            "UPDATE stock_loss SET status = 'reversed', reverse_request_id = ?2, reverse_reason = ?3,
                    reversed_by = ?4, reversed_at = ?5
              WHERE id = ?1 AND status = 'done'",
            params![cur.id, request_id, reason, actor.id, now],
        )
        .map_err(|e| format!("红冲失败：{e}"))?;
    if changed == 0 {
        return Err("本单刚被红冲，不能重复操作".into());
    }

    conn.execute(
        "INSERT INTO stock_movement (kind, to_warehouse_id, loss_id, variety_id, weight_01kg,
                reversal_of_id, business_date, operated_at, operator_id, remark)
         VALUES ('in', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            cur.warehouse_id,
            cur.id,
            cur.variety_id,
            cur.loss_01kg,
            orig_id,
            today(),
            now,
            actor.id,
            format!("红冲损耗 {}：损耗回仓", cur.loss_no),
        ],
    )
    .map_err(|e| format!("写红冲流水失败：{e}"))?;

    audit_strict(
        conn,
        actor,
        "stock.loss.reverse",
        "stock_loss",
        &cur.loss_no,
        Some(&format!(
            "红冲损耗 {}：{} {} 冲回 {} 吨；原因：{reason}",
            cur.loss_no,
            cur.warehouse_name,
            cur.variety_name,
            ton_text(cur.loss_01kg),
        )),
        None,
    )?;
    load_detail(conn, cur.id)
}

// ------------------------------------------------------------------- Tauri 命令

#[tauri::command]
pub async fn stock_loss_create(app: AppHandle, input: LossCreateInput) -> Result<StockLossDetail, String> {
    write_tx(&app, move |conn, actor| create(conn, actor, &input), "stock.loss.create", "登记库存损耗").await
}

#[tauri::command]
pub async fn stock_loss_list(app: AppHandle, input: LossFilters) -> Result<LossPage, String> {
    read_only(&app, move |conn| list(conn, &input), "损耗记录读取").await
}

#[tauri::command]
pub async fn stock_loss_detail(app: AppHandle, id: i64) -> Result<StockLossDetail, String> {
    read_only(&app, move |conn| load_detail(conn, id), "损耗单读取").await
}

#[tauri::command]
pub async fn stock_loss_reverse(app: AppHandle, input: LossReverseInput) -> Result<StockLossDetail, String> {
    write_tx(&app, move |conn, actor| reverse(conn, actor, &input), "stock.loss.reverse", "红冲损耗记录").await
}
