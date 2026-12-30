//! 磅单工作台皮重 0 口径守卫（2026-12-23）：
//!  - 手动录入皮重允许为 0（只有净重、无毛重/皮重的线下单按「毛重列填净重、皮重手录 0」落库）；
//!  - 自动捕获（地磅 / 刷卡）毛重与皮重都不可为 0，手录毛重也不可为 0；
//!  - 手录皮重 0 是记账口径而非实测空车，不触发皮重容差警示，也不污染 `party.last_tare_01kg`。

use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::cards::{pool_register, RegisterInput};
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::orders::{
    capture, create_order, save_party, CaptureInput, CreateOrderInput, PartySaveInput,
};

fn db() -> Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

fn actor(id: i64, role: &str) -> AuthProfile {
    AuthProfile {
        id,
        username: format!("u{id}"),
        display_name: format!("测试{id}"),
        role: role.into(),
        must_change_pwd: false,
    }
}

fn order_no(conn: &Connection) -> String {
    let master = actor(1, "station_master");
    let party = save_party(
        conn,
        &master,
        PartySaveInput {
            id: None,
            name: Some("张零皮".into()),
            party_type: Some("farmer".into()),
            id_card_no: Some("341222199001011234".into()),
            phone: None,
            address: None,
            bank_name: None,
            bank_account: None,
            bank_account_name: None,
            default_agency_method_code: None,
            credit_limit_fen: None,
            default_warehouse_id: None,
            default_vehicle_no: None,
            last_tare_01kg: Some(12345),
            remark: None,
            id_card_verified: None,
            status: None,
            custom_values: None,
            operator_id: None,
        },
    )
    .expect("建档应成功")
    .id;
    let variety: i64 = conn
        .query_row("SELECT id FROM grain_variety ORDER BY id LIMIT 1", [], |r| r.get(0))
        .expect("种子品种");
    conn.execute(
        "INSERT INTO price_list (variety_id, grade, price_fen_per_ton, effective_from, effective_to, basis, made_by, created_at, created_by)
         VALUES (?1, '一等', 240000, '2026-01-01', '9999-12-31', '测试定价', 1, '2026-01-01T00:00:00.000+08:00', 1)",
        params![variety],
    )
    .unwrap();
    pool_register(
        conn,
        &master,
        RegisterInput { card_no: "04A2C0001".into(), label: None, remark: None, operator_id: None },
    )
    .expect("登记流转卡");

    create_order(
        conn,
        &actor(2, "weigher"),
        CreateOrderInput { fees: None,
            party_id: party,
            variety_id: Some(variety),
            vehicle_no: None,
            warehouse_id: None,
            slot_id: None,
            remark: None,
            card_no: Some("04A2C0001".into()),
            allow_no_card: false,
            registered_by: None,
            weight_source: "scale".into(),
            custom_values: None,
        },
    )
    .expect("制单应成功")
    .order_no
}

fn cap(no: &str, weigh_type: &str, weight_01kg: i64, source: &str) -> CaptureInput {
    CaptureInput {
        order_no: no.into(),
        weigh_type: weigh_type.into(),
        weight_01kg,
        source: source.into(),
        operator_id: None,
        raw_frame: None,
        has_photo: None,
        tare_override: None,
        tare_warning: None,
        frames: Vec::new(),
        tare_confirmed: Some("photo_matched".into()),
    }
}

#[test]
fn manual_zero_tare_succeeds_without_warning_or_history_pollution() {
    let conn = db();
    let no = order_no(&conn);
    let actor = actor(2, "weigher");
    capture(&conn, &actor, cap(&no, "gross", 50000, "scale")).unwrap().expect("毛重捕获");
    let o = capture(&conn, &actor, cap(&no, "tare", 0, "manual"))
        .unwrap()
        .expect("手录皮重 0 应被接受");

    assert_eq!((o.gross_weight_01kg, o.tare_weight_01kg, o.net_weight_01kg), (Some(50000), Some(0), Some(50000)));
    assert_eq!(o.weight_source, "manual", "手录皮重粘滞标记本单为手录");
    assert_eq!(o.tare_override_reason, None, "0 是记账口径，不该报皮重偏差超容差");
    let last_tare: i64 = conn
        .query_row("SELECT last_tare_01kg FROM party WHERE name = '张零皮'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(last_tare, 12345, "手录皮重 0 不得污染最近皮重基准");
    let audit: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM audit_log WHERE entity_no = ?1 AND action = 'tare.override'",
            [&no],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(audit, 0, "不该写皮重超容差审计");
    let tare_records: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM weigh_record WHERE doc_kind = 'weigh_order'
             AND order_id = (SELECT id FROM weigh_order WHERE order_no = ?1)
             AND weigh_type = 'tare' AND weight_01kg = 0 AND is_adopted = 1",
            [&no],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(tare_records, 1, "皮重 0 轨迹照常落库");
}

#[test]
fn auto_capture_zero_rejected_for_both_types() {
    let conn = db();
    let no = order_no(&conn);
    let actor = actor(2, "weigher");
    let e = capture(&conn, &actor, cap(&no, "gross", 0, "scale")).unwrap_err();
    assert!(e.contains("自动捕获"), "自动捕获毛重 0 应被拒：{e}");
    capture(&conn, &actor, cap(&no, "gross", 50000, "scale")).unwrap().expect("毛重捕获");
    let e = capture(&conn, &actor, cap(&no, "tare", 0, "scale")).unwrap_err();
    assert!(e.contains("自动捕获"), "自动捕获皮重 0 应被拒：{e}");
}

#[test]
fn manual_zero_gross_rejected() {
    let conn = db();
    let no = order_no(&conn);
    let actor = actor(2, "weigher");
    let e = capture(&conn, &actor, cap(&no, "gross", 0, "manual")).unwrap_err();
    assert!(e.contains("毛重必须大于 0"), "手录毛重 0 应被拒：{e}");
}
