//! RBAC 岗位权限矩阵契约：默认授权、自定义保存即时生效、站长兜底与登录会话投影。
use std::collections::BTreeMap;

use rusqlite::Connection;

use banghe_lib::auth::{authenticate, hash_password, AuthProfile, Kind};
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::rbac::{self, RbacMatrixInput};

fn db() -> Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

fn profile(role: &str) -> AuthProfile {
    AuthProfile {
        id: 1,
        username: "admin".into(),
        display_name: "管理员".into(),
        role: role.into(),
        must_change_pwd: false,
    }
}

fn input(grants: &[(&str, &[&str])]) -> RbacMatrixInput {
    let mut map = BTreeMap::new();
    for (role, perms) in grants {
        map.insert(role.to_string(), perms.iter().map(|s| s.to_string()).collect());
    }
    RbacMatrixInput { grants: map }
}

#[test]
fn default_matrix_is_seeded_for_every_role() {
    let conn = db();
    let matrix = rbac::load_matrix(&conn).unwrap();
    let total = matrix.permissions.len();
    assert!(total >= 30, "权限目录应包含全套业务权限点，实际 {total}");
    for role in banghe_lib::domain::enums::Role::VALUES {
        assert!(matrix.grants.contains_key(*role), "矩阵应覆盖岗位 {role}");
    }
    assert_eq!(matrix.grants["station_master"].len(), total, "站长出厂默认拥有全部权限点");
    assert!(matrix.grants["weigher"].contains(&"qc.save".to_string()), "磅员默认具备化验录入");
    assert!(!matrix.grants["registrar"].contains(&"qc.save".to_string()), "登记员默认不含化验录入");
    assert!(matrix.grants["cashier"].contains(&"pay.record".to_string()));
    assert!(!matrix.grants["viewer"].contains(&"pay.record".to_string()));
}

#[test]
fn saved_custom_matrix_takes_effect_immediately_and_is_audited() {
    let conn = db();
    let master = profile("station_master");
    assert!(!rbac::has_permission(&conn, "weigher", "order.grade"));
    assert!(rbac::has_permission(&conn, "weigher", "qc.save"));

    // 给磅员勾上「调整等级」、取消「作废磅单」；只提交磅员一个岗位，其余岗位保持原样
    let next = rbac::save_matrix(
        &conn,
        &master,
        input(&[("weigher", &["order.create", "qc.save", "order.grade"])]),
    )
    .unwrap();
    assert_eq!(
        next.grants["weigher"],
        vec!["order.create".to_string(), "order.grade".to_string(), "qc.save".to_string()],
        "保存后按目录顺序回读，且只改被提交的岗位"
    );
    assert!(rbac::has_permission(&conn, "weigher", "order.grade"), "新授予的权限立即生效");
    assert!(!rbac::has_permission(&conn, "weigher", "order.void"), "取消的权限立即收回");
    assert!(rbac::has_permission(&conn, "registrar", "order.void"), "未提交的岗位不受影响");

    let err = rbac::check_permission(&conn, &profile("weigher"), "order.void", "作废磅单").unwrap_err();
    assert!(err.contains("岗位") && err.contains("order.void"), "拒绝文案要点清缺的权限：{err}");

    let audits: i64 = conn
        .query_row(
            "SELECT count(*) FROM audit_log WHERE action = 'rbac.update' AND entity = 'role_permission'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(audits, 1, "改权限矩阵必须落一条审计");
}

#[test]
fn station_master_must_keep_setting_write() {
    let conn = db();
    let master = profile("station_master");
    let before = rbac::load_matrix(&conn).unwrap().grants["station_master"].clone();
    let err = rbac::save_matrix(&conn, &master, input(&[("station_master", &["order.create"])])).unwrap_err();
    assert!(err.contains("setting.write"), "必须说明站长保留的权限点：{err}");
    let after = rbac::load_matrix(&conn).unwrap().grants["station_master"].clone();
    assert_eq!(before, after, "校验失败不得改动库里矩阵");
}

#[test]
fn unknown_role_or_permission_is_rejected() {
    let conn = db();
    let master = profile("station_master");
    assert!(rbac::save_matrix(&conn, &master, input(&[("auditor", &["order.create"])])).is_err());
    assert!(rbac::save_matrix(&conn, &master, input(&[("weigher", &["order.nonexistent"])])).is_err());
}

#[test]
fn login_session_projects_permissions_from_matrix() {
    let conn = db();
    let hash = hash_password("pw123456").unwrap();
    conn.execute(
        "INSERT INTO user_account (username, display_name, password_hash, role, must_change_pwd, is_active, created_at)
         VALUES ('w1', '测试磅员', ?1, 'weigher', 0, 1, '2026-01-01T00:00:00+08:00')",
        rusqlite::params![hash],
    )
    .unwrap();
    let out = authenticate(&conn, "w1", "pw123456", Kind::Login, None);
    assert!(out.ok, "测试账号应能登录：{:?}", out.error);
    let perms = out.session.expect("登录应返回会话").permissions;
    assert!(perms.contains(&"qc.save".to_string()), "会话应带上磅员默认的化验录入权限：{perms:?}");
    assert!(!perms.contains(&"order.delete".to_string()), "未授予的权限点不能出现");
}
