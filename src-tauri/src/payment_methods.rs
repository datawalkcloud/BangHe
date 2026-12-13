//! 支付方式注册表（payment_method_def）的管理命令。
//! 内置 6 种 is_system=1：不可改名/改类型/删除；用户可新增自定义方式，
//! 其中 kind='agency' 即一条「代收付」方式（绑一个代收主体 + 收款账户），可增多条。
use crate::{
    auth::AuthProfile,
    db::migrate::now_iso,
    orders::{write_tx, SETTLE_ROLES},
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

fn db(e: rusqlite::Error) -> String {
    format!("支付方式读写失败：{e}")
}

#[derive(Serialize)]
pub struct MethodDef {
    pub id: i64,
    pub code: String,
    pub name: String,
    pub kind: String,
    pub through_party_id: Option<i64>,
    pub through_party_name: String,
    pub bank_account_name: String,
    pub bank_name: String,
    /// 收款账号，列表态一律脱敏（末四位）
    pub account: String,
    pub tone: Option<String>,
    pub is_system: i64,
    pub is_active: i64,
    pub sort: i64,
    pub remark: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MethodSaveInput {
    #[serde(default)]
    pub id: Option<i64>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub through_party_id: Option<i64>,
    #[serde(default)]
    pub bank_account_name: Option<String>,
    #[serde(default)]
    pub bank_name: Option<String>,
    /// 明文账号；空串＝不改（更新时）／未填（新增 agency 时报错）
    #[serde(default)]
    pub account: Option<String>,
    #[serde(default)]
    pub tone: Option<String>,
    #[serde(default)]
    pub sort: Option<i64>,
    #[serde(default)]
    pub remark: Option<String>,
}

fn mask(s: &str) -> String {
    let n = s.chars().count();
    if n == 0 {
        return String::new();
    }
    if n <= 4 {
        return "****".into();
    }
    format!("**** {}", s.chars().skip(n - 4).collect::<String>())
}

fn map_row(r: &Row<'_>) -> rusqlite::Result<MethodDef> {
    Ok(MethodDef {
        id: r.get(0)?,
        code: r.get(1)?,
        name: r.get(2)?,
        kind: r.get(3)?,
        through_party_id: r.get(4)?,
        through_party_name: r.get(5)?,
        bank_account_name: r.get(6)?,
        bank_name: r.get(7)?,
        account: mask(&r.get::<_, Option<String>>(8)?.unwrap_or_default()),
        tone: r.get(9)?,
        is_system: r.get(10)?,
        is_active: r.get(11)?,
        sort: r.get(12)?,
        remark: r.get(13)?,
    })
}

const COLS: &str = "SELECT m.id,m.code,m.name,m.kind,m.through_party_id,
    COALESCE(vp.name,''),COALESCE(m.bank_account_name,''),COALESCE(m.bank_name,''),
    CAST(m.bank_account_enc AS TEXT),m.tone,m.is_system,m.is_active,m.sort,m.remark
    FROM payment_method_def m LEFT JOIN party vp ON vp.id=m.through_party_id";

fn get_one(c: &Connection, id: i64) -> Result<MethodDef, String> {
    c.query_row(&format!("{COLS} WHERE m.id=?1"), [id], map_row)
        .optional()
        .map_err(db)?
        .ok_or_else(|| "支付方式不存在".to_string())
}

pub fn list(c: &Connection) -> Result<Vec<MethodDef>, String> {
    let mut st = c
        .prepare(&format!("{COLS} ORDER BY m.is_system DESC, m.sort, m.id"))
        .map_err(db)?;
    let rows = st.query_map([], map_row).map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

fn valid_code(code: &str) -> bool {
    let b = code.as_bytes();
    !b.is_empty()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

pub fn save(c: &Connection, actor: &AuthProfile, input: MethodSaveInput) -> Result<MethodDef, String> {
    let kind = input.kind.clone().unwrap_or_else(|| "direct".into());
    if !matches!(kind.as_str(), "direct" | "agency") {
        return Err("方式类型只能是直付或代收".into());
    }
    match input.id {
        Some(id) => {
            let cur = get_one(c, id)?;
            if cur.is_system == 1 {
                // 内置方式：只允许启停（走 toggle），不许改码/名/类型
                if input.code.is_some() || input.name.is_some() || input.kind.is_some() {
                    return Err("内置支付方式不可修改编码、名称或类型".into());
                }
            }
            let mut sets: Vec<String> = Vec::new();
            let mut vals: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
            macro_rules! push {
                ($col:expr, $val:expr) => {{
                    sets.push(format!("{} = ?{}", $col, vals.len() + 1));
                    vals.push(Box::new($val));
                }};
            }
            if let Some(n) = input.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                push!("name", n.to_string())
            }
            if let Some(k) = input.kind.clone() {
                push!("kind", k)
            }
            if let Some(t) = input.tone.clone() {
                push!("tone", if t.is_empty() { None::<String> } else { Some(t) })
            }
            if let Some(s) = input.sort {
                push!("sort", s)
            }
            if let Some(rm) = input.remark.as_deref() {
                push!("remark", if rm.trim().is_empty() { None } else { Some(rm.trim().to_string()) })
            }
            // agency 相关：代收主体 + 银行资料
            let eff_kind = input.kind.clone().unwrap_or_else(|| cur.kind.clone());
            if eff_kind == "agency" {
                let party_id = input.through_party_id.unwrap_or(cur.through_party_id.unwrap_or(0));
                if party_id == 0
                    || !c.query_row("SELECT EXISTS(SELECT 1 FROM party WHERE id=?1 AND status='active' AND deleted_at IS NULL)", [party_id], |r| r.get::<_, bool>(0)).map_err(db)?
                {
                    return Err("请选择一个有效的代收主体（启用中的档案）".into());
                }
                push!("through_party_id", party_id);
                if let Some(bn) = input.bank_name.as_deref() {
                    push!("bank_name", bn.trim().to_string())
                }
                if let Some(ban) = input.bank_account_name.as_deref() {
                    push!("bank_account_name", ban.trim().to_string())
                }
                if let Some(acct) = input.account.as_deref().map(str::trim) {
                    if !acct.is_empty() {
                        push!("bank_account_enc", acct.as_bytes().to_vec())
                    }
                }
            } else if input.through_party_id.is_some() {
                return Err("直付方式不能指定代收主体".into());
            }
            if !sets.is_empty() {
                push!("updated_at", now_iso());
                vals.push(Box::new(id));
                let sql = format!("UPDATE payment_method_def SET {} WHERE id = ?{}", sets.join(", "), vals.len());
                c.execute(&sql, rusqlite::params_from_iter(vals.iter().map(|b| b.as_ref()))).map_err(db)?;
            }
            crate::system::try_audit(c, actor, "pmd.update", "payment_method_def", &cur.code, "修改支付方式")?;
            get_one(c, id)
        }
        None => {
            let code = input.code.clone().unwrap_or_default().trim().to_ascii_lowercase();
            if !valid_code(&code) {
                return Err("编码只能用英文小写、数字与下划线".into());
            }
            let name = input.name.clone().unwrap_or_default().trim().to_string();
            if name.is_empty() {
                return Err("方式名称必填".into());
            }
            let dup: bool = c
                .query_row("SELECT EXISTS(SELECT 1 FROM payment_method_def WHERE code=?1)", [&code], |r| r.get::<_, bool>(0))
                .map_err(db)?;
            if dup {
                return Err(format!("编码「{code}」已存在"));
            }
            let mut through_party_id: Option<i64> = None;
            let mut bank_name: Option<String> = None;
            let mut bank_account_name: Option<String> = None;
            let mut acct: Option<Vec<u8>> = None;
            if kind == "agency" {
                let pid = input.through_party_id.unwrap_or(0);
                if pid == 0
                    || !c.query_row("SELECT EXISTS(SELECT 1 FROM party WHERE id=?1 AND status='active' AND deleted_at IS NULL)", [pid], |r| r.get::<_, bool>(0)).map_err(db)?
                {
                    return Err("代收方式必须选择一个有效的代收主体".into());
                }
                let bn = input.bank_name.clone().unwrap_or_default().trim().to_string();
                let acc = input.account.clone().unwrap_or_default().trim().to_string();
                if bn.is_empty() || acc.is_empty() {
                    return Err("代收方式必须填写开户银行与收款账号".into());
                }
                through_party_id = Some(pid);
                bank_name = Some(bn);
                bank_account_name = Some(input.bank_account_name.clone().unwrap_or_default().trim().to_string());
                acct = Some(acc.into_bytes());
            }
            let sort = input.sort.unwrap_or_else(|| {
                c.query_row("SELECT COALESCE(MAX(sort),0)+10 FROM payment_method_def", [], |r| r.get(0)).unwrap_or(0)
            });
            let tone = input.tone.clone().filter(|t| !t.is_empty());
            c.execute(
                "INSERT INTO payment_method_def (code,name,kind,through_party_id,bank_account_name,bank_name,bank_account_enc,tone,is_system,is_active,sort,remark,created_at,created_by)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,0,1,?9,?10,?11,?12)",
                params![code, name, kind, through_party_id, bank_account_name, bank_name, acct, tone, sort,
                        input.remark.as_deref().map(str::trim).filter(|s| !s.is_empty()), now_iso(), actor.id],
            )
            .map_err(db)?;
            let id = c.last_insert_rowid();
            crate::system::try_audit(c, actor, "pmd.create", "payment_method_def", &code, "新增支付方式")?;
            get_one(c, id)
        }
    }
}

pub fn set_active(c: &Connection, actor: &AuthProfile, id: i64, active: bool) -> Result<MethodDef, String> {
    let cur = get_one(c, id)?;
    c.execute("UPDATE payment_method_def SET is_active=?1, updated_at=?2 WHERE id=?3", params![active as i64, now_iso(), id]).map_err(db)?;
    crate::system::try_audit(c, actor, if active { "pmd.enable" } else { "pmd.disable" }, "payment_method_def", &cur.code, "启停支付方式")?;
    get_one(c, id)
}

/// 被任何单据/档案引用过的方式只能停用、不能删除（引用完整性 + 审计留痕）。
pub fn remove(c: &Connection, actor: &AuthProfile, id: i64) -> Result<String, String> {
    let cur = get_one(c, id)?;
    if cur.is_system == 1 {
        return Err("内置支付方式不能删除，可以停用".into());
    }
    let referenced: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM payment_record WHERE method=?1)
         OR EXISTS(SELECT 1 FROM settlement WHERE main_method=?1 OR agency_method_code=?1)
         OR EXISTS(SELECT 1 FROM weigh_order WHERE payment_method=?1)
         OR EXISTS(SELECT 1 FROM party WHERE default_agency_method_code=?1)
         OR EXISTS(SELECT 1 FROM agency_payment WHERE method_code=?1)",
        [&cur.code], |r| r.get::<_, bool>(0)).map_err(db)?;
    if referenced {
        return Err("该支付方式已被单据或档案引用，不能删除，请改为停用".into());
    }
    c.execute("DELETE FROM payment_method_def WHERE id=?1", [id]).map_err(db)?;
    crate::system::try_audit(c, actor, "pmd.delete", "payment_method_def", &cur.code, "删除支付方式")?;
    Ok(cur.code)
}

#[tauri::command]
pub async fn payment_method_list(app: AppHandle) -> Result<Vec<MethodDef>, String> {
    write_tx(&app, |c, _| list(c), SETTLE_ROLES, "查看支付方式").await
}
#[tauri::command]
pub async fn payment_method_save(app: AppHandle, input: MethodSaveInput) -> Result<MethodDef, String> {
    write_tx(&app, move |c, a| save(c, a, input), SETTLE_ROLES, "保存支付方式").await
}
#[tauri::command]
pub async fn payment_method_set_active(app: AppHandle, id: i64, active: bool) -> Result<MethodDef, String> {
    write_tx(&app, move |c, a| set_active(c, a, id, active), SETTLE_ROLES, "启停支付方式").await
}
#[tauri::command]
pub async fn payment_method_delete(app: AppHandle, id: i64) -> Result<String, String> {
    write_tx(&app, move |c, a| remove(c, a, id), SETTLE_ROLES, "删除支付方式").await
}
