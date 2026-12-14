//! 支付方式注册表（payment_method_def）的管理命令。
//! 内置 6 种 is_system=1：不可改名/改类型/删除；用户可新增自定义方式，
//! 其中 kind='agency' 即一条「代收付」方式（只绑收款单位，建批时读取档案账户），可增多条。
use crate::{
    auth::AuthProfile,
    db::migrate::now_iso,
    orders::{write_tx, SETTLE_ROLES},
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

/// 级联分组软上限：含叶子在内最多三层（如 乡镇 › 村）。结算点选界面按此优化，
/// 不让选一个村要连点四五下。超限即拒绝、不静默截断。
const MAX_DEPTH: usize = 3;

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
    /// 所属分组；None=顶层。代收/直付叶子与分组节点都可挂到一个 kind='group' 行下。
    pub parent_id: Option<i64>,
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
    /// 归入的分组。省略/`None`＝不改动归属；`Some(0)`＝移回顶层；`Some(>0)`＝移入该分组节点。
    #[serde(default)]
    pub parent_id: Option<i64>,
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
        parent_id: r.get(11)?,
    })
}

const COLS: &str = "SELECT m.id,m.code,m.name,m.kind,m.through_party_id,
    COALESCE(vp.name,''),m.tone,m.is_system,m.is_active,m.sort,m.remark,m.parent_id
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

/// 分组归属校验：`target` 必须存在、是 kind='group'、且不是自己。
fn require_group_parent(c: &Connection, target: i64, self_id: Option<i64>) -> Result<(), String> {
    if Some(target) == self_id {
        return Err("分组不能挂到自身".into());
    }
    let row: Option<String> = c
        .query_row("SELECT kind FROM payment_method_def WHERE id=?1", [target], |r| r.get(0))
        .optional()
        .map_err(db)?;
    match row.as_deref() {
        Some("group") => Ok(()),
        Some(_) => Err("只能归入分组节点，收款方式不能作为上级".into()),
        None => Err("上级分组不存在，请刷新后重试".into()),
    }
}

/// 某节点自身的子树高度（叶子=1，含一层子分组=2…），受 MAX_DEPTH 上界截断防脏数据死循环。
fn subtree_height(c: &Connection, id: i64) -> Result<usize, String> {
    let mut total = 1usize;
    let mut frontier = vec![id];
    let mut guard = 0usize;
    while !frontier.is_empty() && total < MAX_DEPTH + 1 {
        let mut next: Vec<i64> = Vec::new();
        for f in &frontier {
            let mut st = c
                .prepare("SELECT id FROM payment_method_def WHERE parent_id=?1")
                .map_err(db)?;
            let kids: Vec<i64> = st
                .query_map([f], |r| r.get::<_, i64>(0))
                .map_err(db)?
                .collect::<Result<_, _>>()
                .map_err(db)?;
            next.extend(kids);
        }
        if !next.is_empty() {
            total += 1;
        }
        frontier = next;
        guard += 1;
        if guard > MAX_DEPTH {
            break;
        }
    }
    Ok(total)
}

/// 把 node（None＝新建，无子树）挂进 parent_group 后，整棵子树最深能到第几层（含节点自身）。
/// 顺带沿上级链校验：每个上级都是分组，且 parent_group 不是 node 的后代（否则成环）。
fn would_depth(c: &Connection, node_id: Option<i64>, parent_group: i64) -> Result<usize, String> {
    let subtree = match node_id {
        Some(id) => subtree_height(c, id)?,
        None => 1,
    };
    let mut depth = 1usize; // parent_group 自身在第 1 层，往上数它挂在哪
    // parent_id 可空（顶层分组为 NULL）：必须按 Option<i64> 读，r.get::<i64> 撞 NULL 会抛
    // "Invalid column type Null"。行由 require_group_parent 保证存在，故不用 .optional()。
    let mut cur: Option<i64> = c
        .query_row("SELECT parent_id FROM payment_method_def WHERE id=?1", [parent_group], |r| r.get::<_, Option<i64>>(0))
        .map_err(db)?;
    while let Some(id) = cur {
        if node_id == Some(id) {
            return Err("不能把分组移动到自己的下级里，会形成环".into());
        }
        let is_group: String = c
            .query_row("SELECT kind FROM payment_method_def WHERE id=?1", [id], |r| r.get(0))
            .optional()
            .map_err(db)?
            .ok_or_else(|| "上级分组链路异常，请刷新后重试".to_string())?;
        if is_group != "group" {
            return Err("分组树层级异常".into());
        }
        depth += 1;
        cur = c
            .query_row("SELECT parent_id FROM payment_method_def WHERE id=?1", [id], |r| r.get::<_, Option<i64>>(0))
            .map_err(db)?;
    }
    Ok(subtree + depth)
}

fn valid_code(code: &str) -> bool {
    let b = code.as_bytes();
    !b.is_empty()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

pub fn save(c: &Connection, actor: &AuthProfile, input: MethodSaveInput) -> Result<MethodDef, String> {
    let kind = input.kind.clone().unwrap_or_else(|| "direct".into());
    if !matches!(kind.as_str(), "direct" | "agency" | "group") {
        return Err("方式类型只能是直付、代收或分组".into());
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
                if input.parent_id.is_some() {
                    return Err("内置支付方式不能归入分组".into());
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
                        return Err("已有档案或单据使用此方式，请为其他单位新增支付方式".into());
                    }
                    require_active_party(c, pid)?;
                    push!("through_party_id", pid);
                }
            }
            // 归组 / 移动 / 回顶层：Some(0)=顶层，Some(>0)=移入该分组。省略则不动归属。
            // 只改 parent_id 不动 code/through_party_id，历史单据引用不受影响。
            if let Some(req) = input.parent_id {
                let want = if req == 0 { None } else { Some(req) };
                if want != cur.parent_id {
                    match want {
                        None => push!("parent_id", None::<i64>),
                        Some(pg) => {
                            require_group_parent(c, pg, Some(id))?;
                            if would_depth(c, Some(id), pg)? > MAX_DEPTH {
                                return Err("分组层级过多，最多三级（如 乡镇 › 村）".into());
                            }
                            push!("parent_id", pg);
                        }
                    }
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
            let through_party_id = match kind.as_str() {
                "agency" => {
                    let pid = input.through_party_id.ok_or("请选择收款单位")?;
                    require_active_party(c, pid)?;
                    Some(pid)
                }
                // 分组节点只是导航容器，不绑收款单位（CHECK 也禁止）
                "group" => {
                    if input.through_party_id.is_some() {
                        return Err("分组节点不能指定收款单位".into());
                    }
                    None
                }
                _ => None,
            };
            // 归组：None/Some(0)＝顶层；Some(>0)＝挂到该分组下，新建无子树只校验自身深度。
            let parent_id = match input.parent_id {
                None | Some(0) => None,
                Some(p) => {
                    require_group_parent(c, p, None)?;
                    if would_depth(c, None, p)? > MAX_DEPTH {
                        return Err("分组层级过多，最多三级（如 乡镇 › 村）".into());
                    }
                    Some(p)
                }
            };
            let sort = input.sort.unwrap_or_else(|| {
                c.query_row("SELECT COALESCE(MAX(sort),0)+10 FROM payment_method_def", [], |r| r.get(0)).unwrap_or(0)
            });
            let tone = input.tone.clone().filter(|t| !t.is_empty());
            c.execute(
                "INSERT INTO payment_method_def (code,name,kind,through_party_id,parent_id,tone,is_system,is_active,sort,remark,created_at,created_by)
                 VALUES (?1,?2,?3,?4,?5,?6,0,1,?7,?8,?9,?10)",
                params![code, name, kind, through_party_id, parent_id, tone, sort,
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
    if cur.kind == "group" {
        // 删分组：先把直属子节点上挂到本组的父级（或顶层），再删本组——绝不级联删代收方式，
        // 免得把仍在使用、但此刻没被引用的方式一并抹掉。子节点 code 不变，历史单据无影响。
        c.execute(
            "UPDATE payment_method_def SET parent_id=?2, updated_at=?3 WHERE parent_id=?1",
            params![id, cur.parent_id, now_iso()],
        )
        .map_err(db)?;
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
