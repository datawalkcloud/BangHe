//! RBAC 岗位权限矩阵（docs/design/03 §9.5 `role_permission`）。
//!
//! 口径：
//!  - **权限目录在代码里**（[`PERMISSION_CATALOG`]）：每个权限点对应一组后端命令/前端 `can()`，
//!    键名必须与 `src/lib/rbac-defaults.ts` 的 `PERMISSIONS` 键逐字一致。
//!  - **岗位 → 权限的授予关系在库里**（`role_permission` 表，0058 迁迁移灌入出厂默认）。
//!    站长在「系统与审计 → 员工与岗位 → 岗位权限矩阵」里勾选/取消，写入即时生效。
//!  - 后端命令一律用 [`check_permission`] 判权限，不再写死岗位名单——这样矩阵怎么改，
//!    命令层与前端 `can()` 就一起怎么走。
//!  - 兜底：站长必须保留 `setting.write`（否则谁也进不来改矩阵）；这条在 [`save_matrix`] 硬校验。
//!
//! `granted` 列按"有行且 granted=1 才算授予"读；取消勾选即删行。

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::auth::AuthProfile;
use crate::db::{locked, Db};
use crate::domain::enums::Role;

/// 权限目录（key, 现场话术）。顺序即矩阵展示顺序。
/// 键名与 `src/lib/rbac-defaults.ts` 的 `PERMISSIONS` 逐字一致；新增权限点两处 + 0058 之后的新迁移同改。
pub const PERMISSION_CATALOG: &[(&str, &str)] = &[
    ("order.create", "制单与登记"),
    ("order.void", "作废磅单"),
    ("order.delete", "物理删除磅单"),
    ("order.reverse", "红冲"),
    ("order.destination", "登记入仓去向"),
    ("order.grade", "调整等级"),
    ("order.variety", "调整品种"),
    ("order.post_settle", "结算后改单"),
    ("tare.override", "皮重越差放行"),
    ("price.edit", "维护价目表"),
    ("price.override", "改单价"),
    ("qc.save", "录入化验"),
    ("weigh.capture", "称重捕获"),
    ("weigh.manual", "称重手录"),
    ("settle.create", "结算与当场付款"),
    ("settle.credit", "挂账结算"),
    ("settle.revoke", "撤销结算单"),
    ("pay.record", "登记付款"),
    ("outbound.create", "销售单与登记出库单维护"),
    ("outbound.void", "作废销售单与登记出库单"),
    ("outbound.reverse", "红冲销售单与登记出库单"),
    ("stock.transfer.create", "库存调拨"),
    ("stock.transfer.reverse", "红冲库存调拨"),
    ("stock.count.create", "库存盘点"),
    ("stock.count.reverse", "红冲库存盘点"),
    ("stock.loss.create", "登记损耗"),
    ("stock.loss.reverse", "红冲损耗记录"),
    ("processing.manage", "加工单制单、完工与作废"),
    ("processing.reverse", "红冲加工单"),
    ("print", "打印"),
    ("reprint", "补打"),
    ("setting.write", "系统设置与基础档案"),
    ("data.export", "数据导出"),
    ("disburse.org", "代发资格管理"),
    ("disburse.contract", "代发签约管理"),
    ("disburse.designate", "指定代发收款方"),
    ("backup.manage", "备份管理"),
    ("backup.restore", "恢复备份"),
    ("device.manage", "设备管理"),
    ("card.manage", "流转卡登记与发卡"),
    ("card.admin", "流转卡注销与删除"),
    ("party.bank", "维护收款账户"),
    ("fee.manage", "卸货配置、工人与单价管理"),
    ("fee.assign", "磅单选卸货人与承担方"),
    ("fee.rate_override", "授权改本单卸货吨价"),
    ("fee.view", "卸货台账与付款记录查询打印"),
    ("fee.pay", "登记卸货工费付款"),
    ("fee.revoke", "撤销卸货工费付款"),
];

pub fn is_known_permission(key: &str) -> bool {
    PERMISSION_CATALOG.iter().any(|(p, _)| *p == key)
}

pub fn is_known_role(role: &str) -> bool {
    Role::VALUES.contains(&role)
}

fn catalog_order(perms: &mut Vec<String>) {
    perms.sort_by_key(|p| PERMISSION_CATALOG.iter().position(|(k, _)| k == p).unwrap_or(usize::MAX));
}

/// 某岗位是否被授予某权限点。表里没有行 / granted != 1 / 查库失败一律按无权处理（拒绝）。
pub fn has_permission(conn: &Connection, role: &str, permission: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM role_permission WHERE role = ?1 AND permission = ?2 AND granted = 1)",
        params![role, permission],
        |r| r.get::<_, i64>(0),
    )
    .map(|v| v == 1)
    .unwrap_or(false)
}

/// 某岗位当前被授予的权限点（按目录顺序）。
pub fn permissions_for(conn: &Connection, role: &str) -> Vec<String> {
    let mut out: Vec<String> = conn
        .prepare("SELECT permission FROM role_permission WHERE role = ?1 AND granted = 1")
        .and_then(|mut st| {
            st.query_map(params![role], |r| r.get::<_, String>(0))
                .map(|rows| rows.filter_map(Result::ok).collect())
        })
        .unwrap_or_default();
    catalog_order(&mut out);
    out
}

/// 具备某权限点的岗位（用于报错时告诉现场该找谁）。
pub fn roles_with_permission(conn: &Connection, permission: &str) -> Vec<String> {
    Role::VALUES
        .iter()
        .filter(|r| has_permission(conn, r, permission))
        .map(|r| r.to_string())
        .collect()
}

/// 命令层统一权限闸门：无权时报清楚「岗位 + 缺的权限 + 当前哪些岗位有」。
pub fn check_permission(conn: &Connection, actor: &AuthProfile, permission: &str, what: &str) -> Result<(), String> {
    if has_permission(conn, &actor.role, permission) {
        return Ok(());
    }
    let holders = roles_with_permission(conn, permission);
    let need = if holders.is_empty() {
        format!("权限「{permission}」当前未授予任何岗位，请站长到「员工与岗位 → 岗位权限矩阵」配置")
    } else {
        format!("需要：{}（{permission}）", holders.join(" / "))
    };
    Err(format!("岗位「{}」无权{what}，{need}", actor.role))
}

// ------------------------------------------------------------------------ 矩阵读写

#[derive(Debug, Clone, Serialize)]
pub struct PermissionMeta {
    pub key: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RbacMatrix {
    /// 固定权限目录（顺序稳定）
    pub permissions: Vec<PermissionMeta>,
    /// role → 已授予权限点；始终包含全部内置岗位
    pub grants: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RbacMatrixInput {
    /// 要更新的岗位及其权限点集合（未出现的岗位保持原样）
    pub grants: BTreeMap<String, Vec<String>>,
}

pub fn load_matrix(conn: &Connection) -> Result<RbacMatrix, String> {
    let permissions = PERMISSION_CATALOG
        .iter()
        .map(|(key, label)| PermissionMeta { key: key.to_string(), label: label.to_string() })
        .collect();
    let mut grants = BTreeMap::new();
    for role in Role::VALUES {
        grants.insert(role.to_string(), permissions_for(conn, role));
    }
    Ok(RbacMatrix { permissions, grants })
}

fn audit_matrix(conn: &Connection, actor: &AuthProfile, reason: &str) {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "未知机器".into());
    let client_info = format!("{host} / banghe {}", env!("CARGO_PKG_VERSION"));
    let result = conn.execute(
        "INSERT INTO audit_log (at, actor_id, actor_name, action, entity, entity_no, reason, result, client_info)
         VALUES (?1, ?2, ?3, 'rbac.update', 'role_permission', NULL, ?4, 'ok', ?5)",
        params![crate::db::migrate::now_iso(), actor.id, actor.display_name, reason, client_info],
    );
    if let Err(e) = result {
        eprintln!("[banghe] 权限矩阵审计写入失败：{e}");
    }
}

/// 校验并保存权限矩阵（调用方负责事务与权限闸门）。
pub fn save_matrix(conn: &Connection, actor: &AuthProfile, input: RbacMatrixInput) -> Result<RbacMatrix, String> {
    let before = load_matrix(conn)?;
    let mut final_grants = before.grants.clone();
    let mut clean: Vec<(String, Vec<String>)> = Vec::new();

    for (role, perms) in &input.grants {
        if !is_known_role(role) {
            return Err(format!("岗位「{role}」不存在"));
        }
        let mut set = BTreeSet::new();
        for p in perms {
            if !is_known_permission(p) {
                return Err(format!("权限点「{p}」不存在"));
            }
            set.insert(p.clone());
        }
        let mut ordered: Vec<String> = set.into_iter().collect();
        catalog_order(&mut ordered);
        final_grants.insert(role.clone(), ordered.clone());
        clean.push((role.clone(), ordered));
    }

    // 兜底：改完矩阵若把站长自己的 `setting.write` 也取消了，就再没人能进矩阵把它勾回来
    let master_keeps_settings = final_grants
        .get("station_master")
        .is_some_and(|v| v.iter().any(|p| p == "setting.write"));
    if !master_keeps_settings {
        return Err("站长必须保留「系统设置与基础档案」权限（setting.write），否则将无人能再调整权限矩阵".into());
    }

    let mut changes: Vec<String> = Vec::new();
    for (role, old) in &before.grants {
        if let Some(new) = final_grants.get(role) {
            if old != new {
                let added: Vec<&str> = new.iter().filter(|p| !old.contains(p)).map(String::as_str).collect();
                let removed: Vec<&str> = old.iter().filter(|p| !new.contains(p)).map(String::as_str).collect();
                let mut seg = vec![role.clone()];
                if !added.is_empty() {
                    seg.push(format!("+{}", added.join(",")));
                }
                if !removed.is_empty() {
                    seg.push(format!("-{}", removed.join(",")));
                }
                changes.push(seg.join(" "));
            }
        }
    }
    if changes.is_empty() {
        return Ok(before);
    }

    for (role, perms) in clean {
        conn.execute("DELETE FROM role_permission WHERE role = ?1", params![role])
            .map_err(|e| format!("清空旧权限失败：{e}"))?;
        for p in perms {
            conn.execute(
                "INSERT INTO role_permission (role, permission, granted) VALUES (?1, ?2, 1)",
                params![role, p],
            )
            .map_err(|e| format!("写入新权限失败：{e}"))?;
        }
    }
    audit_matrix(conn, actor, &format!("岗位权限矩阵：{}", changes.join("；")));
    load_matrix(conn)
}

// ------------------------------------------------------------------- Tauri 命令

fn pool_of(app: &AppHandle) -> Result<std::sync::Arc<std::sync::Mutex<Connection>>, String> {
    app.try_state::<Db>()
        .map(|d| d.shared())
        .ok_or_else(|| "数据库尚未就绪（启动迁移未完成）".to_string())
}

/// 读权限矩阵（登录页/系统设置页用；读不设岗，与其它读命令同口径）。
#[tauri::command]
pub async fn rbac_matrix_get(app: AppHandle) -> Result<RbacMatrix, String> {
    let pool = pool_of(&app)?;
    tauri::async_runtime::spawn_blocking(move || locked(&pool, load_matrix))
        .await
        .map_err(|e| format!("读取权限矩阵任务失败：{e}"))?
}

/// 保存权限矩阵。需要 `setting.write`；保存成功后就地刷新当前会话的权限清单，
/// 界面无需重新登录即可按新矩阵显隐按钮。
#[tauri::command]
pub async fn rbac_matrix_set(app: AppHandle, input: RbacMatrixInput) -> Result<RbacMatrix, String> {
    let pool = pool_of(&app)?;
    let actor = crate::auth::current_actor(&app)
        .ok_or_else(|| "登录已失效或已锁屏，请先解锁再继续作业".to_string())?;
    if actor.must_change_pwd {
        return Err("当前账号尚未完成首登改密，不能修改权限矩阵".into());
    }
    let task_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        locked(&pool, |conn| {
            check_permission(conn, &actor, "setting.write", "修改权限矩阵")?;
            let out = save_matrix(conn, &actor, input)?;
            crate::auth::refresh_session_permissions(&task_app, conn);
            Ok(out)
        })
    })
    .await
    .map_err(|e| format!("保存权限矩阵任务失败：{e}"))?
}
