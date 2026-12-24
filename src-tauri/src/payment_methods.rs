//! 支付方式注册表（payment_method_def）的管理命令。
//! 内置 6 种 is_system=1：不可改名/改类型/删除；用户可新增自定义**直付**渠道。
//!
//! `kind='agency'` 那批代收行自 0052/0053 起是**存量只读**：「这户的钱交给谁」改由
//! `disbursement_org` + `party_disbursement_contract` + `settlement.payee_choice` 回答，
//! 代收叶子在结算/付款侧已不可选，本模块也不再允许新建（见 [`save`] 的两道拒）。旧行留着
//! 只为让历史流水与旧凭证还能反查当初的代收主体，启停/删除照旧走 [`referenced`] 闸。
//! 同理，0051 的分组树（`kind='group'` / `parent_id`）由 0055 清干净后不再可写。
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
    pub tone: Option<String>,
    #[serde(default)]
    pub sort: Option<i64>,
    #[serde(default)]
    pub remark: Option<String>,
}

fn map_row(r: &Row<'_>) -> rusqlite::Result<MethodDef> {
    Ok(MethodDef {
        id: r.get(0)?,
        code: r.get(1)?,
        name: r.get(2)?,
        kind: r.get(3)?,
        through_party_id: r.get(4)?,
        through_party_name: r.get(5)?,
        tone: r.get(6)?,
        is_system: r.get(7)?,
        is_active: r.get(8)?,
        sort: r.get(9)?,
        remark: r.get(10)?,
    })
}

const COLS: &str = "SELECT m.id,m.code,m.name,m.kind,m.through_party_id,
    COALESCE(vp.name,''),m.tone,m.is_system,m.is_active,m.sort,m.remark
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

fn require_active_party(c: &Connection, pid: i64) -> Result<(), String> {
    c.query_row(
        "SELECT 1 FROM party WHERE id=?1 AND status='active' AND deleted_at IS NULL",
        [pid], |_| Ok(()),
    ).optional().map_err(db)?.ok_or_else(|| "请选择启用中的收款单位".into())
}

fn valid_code(code: &str) -> bool {
    let b = code.as_bytes();
    !b.is_empty()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

pub fn save(c: &Connection, actor: &AuthProfile, input: MethodSaveInput) -> Result<MethodDef, String> {
    let kind = input.kind.clone().unwrap_or_else(|| "direct".into());
    if !matches!(kind.as_str(), "direct" | "agency" | "group") {
        return Err("方式类型只能是直付或代收付".into());
    }
    if input.id.is_none() {
        // 分组树随 0055 退场：代收叶子在结算侧已不可选，分组就没有可分的东西了。
        if kind == "group" {
            return Err("支付方式不再支持分组，直接新增付款方式即可".into());
        }
        // 「这户的钱交给谁」自 0052 起由代发资格 + 签约回答，不再借用支付方式当主体。
        // 旧代收行仍可改名/启停/删除，只是不再新增。
        if kind == "agency" {
            return Err("代收方式已停用，请到「往来结算 › 代发组织」启用代发资格并签约".into());
        }
    }
    if let Some(name) = input.name.as_deref().map(str::trim) {
        if name.is_empty() {
            return Err("请填写支付方式名称".into());
        }
        // 同名会让结算下拉和按方式统计无法区分。旧数据未改名时仍可维护。
        if c.query_row(
            "SELECT EXISTS(SELECT 1 FROM payment_method_def WHERE name=?1 COLLATE NOCASE
             AND id<>coalesce(?2,-1) AND NOT EXISTS(SELECT 1 FROM payment_method_def WHERE id=?2 AND name=?1))",
            params![name, input.id], |r| r.get::<_, bool>(0)
        ).map_err(db)? {
            return Err("已有同名支付方式，请换一个名称".into());
        }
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
            if input.kind.as_ref().is_some_and(|k| k != &cur.kind) {
                return Err("已建立的支付方式不能更改类型".into());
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
            if let Some(pid) = input.through_party_id {
                if cur.kind != "agency" {
                    return Err("直付方式不能指定代收主体".into());
                }
                if Some(pid) != cur.through_party_id {
                    if referenced(c, &cur.code)? {
                        return Err("已有档案或单据使用此方式，不能改绑单位；新的代发关系请写到「往来结算 › 代发组织」".into());
                    }
                    require_active_party(c, pid)?;
                    push!("through_party_id", pid);
                }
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
            // 界面不要求用户编写内部标识。显式传码的旧调用仍然有效。
            let code = match input.code.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(s) => s.to_ascii_lowercase(),
                None => c.query_row("SELECT 'custom_' || lower(hex(randomblob(8)))", [], |r| r.get(0)).map_err(db)?,
            };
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
            // 走到这里只可能是直付渠道：代收与分组在 `input.id.is_none()` 那道闸门就已被拒。
            if input.through_party_id.is_some() {
                return Err("直付方式不能指定代收主体".into());
            }
            let sort = input.sort.unwrap_or_else(|| {
                c.query_row("SELECT COALESCE(MAX(sort),0)+10 FROM payment_method_def", [], |r| r.get(0)).unwrap_or(0)
            });
            let tone = input.tone.clone().filter(|t| !t.is_empty());
            c.execute(
                "INSERT INTO payment_method_def (code,name,kind,tone,is_system,is_active,sort,remark,created_at,created_by)
                 VALUES (?1,?2,?3,?4,0,1,?5,?6,?7,?8)",
                params![code, name, kind, tone, sort,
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

fn referenced(c: &Connection, code: &str) -> Result<bool, String> {
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM payment_record WHERE method=?1)
         OR EXISTS(SELECT 1 FROM settlement WHERE main_method=?1 OR agency_method_code=?1)
         OR EXISTS(SELECT 1 FROM weigh_order WHERE payment_method=?1)
         OR EXISTS(SELECT 1 FROM party WHERE default_agency_method_code=?1)",
        [code], |r| r.get::<_, bool>(0)).map_err(db)
}

/// 被任何单据/档案引用过的方式只能停用、不能删除（引用完整性 + 审计留痕）。
pub fn remove(c: &Connection, actor: &AuthProfile, id: i64) -> Result<String, String> {
    let cur = get_one(c, id)?;
    if cur.is_system == 1 {
        return Err("内置支付方式不能删除，可以停用".into());
    }
    if referenced(c, &cur.code)? {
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
