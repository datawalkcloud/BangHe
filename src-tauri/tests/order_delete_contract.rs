//! 磅单物理删除守卫：级联清理、已付款闸门、审计快照与合并结算重算。

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::order_delete::{delete_order, OrderDeleteInput};
use banghe_lib::order_import::{import_rows, read_xlsx_first_sheet};
use std::path::Path;

fn db() -> rusqlite::Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

fn actor() -> AuthProfile {
    AuthProfile {
        id: 1,
        username: "admin".into(),
        display_name: "站长".into(),
        role: "station_master".into(),
        must_change_pwd: false,
    }
}

fn import_one(conn: &rusqlite::Connection) -> String {
    let t = read_xlsx_first_sheet(Path::new("../docs/templates/磅禾-磅单导入模板.xlsx")).expect("模板应可解析");
    let report = import_rows(conn, &actor(), &t).expect("导入应成功");
    report.rows[0].order_no.clone().expect("应给出单号")
}

fn input(no: &str, reason: &str, confirm_paid: bool) -> OrderDeleteInput {
    OrderDeleteInput { order_no: no.into(), reason: reason.into(), confirm_paid }
}

#[test]
fn delete_imported_order_cascades_and_audits() {
    let conn = db();
    let no = import_one(&conn);
    let oid: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no = ?1", [&no], |r| r.get(0)).unwrap();
    conn.execute(
        "INSERT INTO print_log (doc_type, doc_id, doc_no, paper, printer_name, channel, result, printed_at, operator_id)
         VALUES ('weigh_order', ?1, ?2, 'A4', '测试打印机', 'preview', 'success', '2026-12-23T10:00:00+08:00', 1)",
        rusqlite::params![oid, no],
    ).unwrap();

    let report = delete_order(&conn, None, &actor(), input(&no, "导入重复了整批，清掉重导", false))
        .expect("删除应成功")
        .expect("应返回报告");
    assert_eq!(report.order_no, no);
    assert_eq!(report.deleted_weigh_records, 2);
    assert_eq!(report.deleted_print_logs, 1);

    let left: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order WHERE order_no = ?1", [&no], |r| r.get(0)).unwrap();
    assert_eq!(left, 0, "磅单行应物理消失");
    let records: i64 = conn.query_row(
        "SELECT COUNT(*) FROM weigh_record WHERE doc_kind = 'weigh_order' AND order_id = ?1", [oid], |r| r.get(0),
    ).unwrap();
    assert_eq!(records, 0, "称重轨迹应一并清理");
    let prints: i64 = conn.query_row("SELECT COUNT(*) FROM print_log WHERE doc_id = ?1", [oid], |r| r.get(0)).unwrap();
    assert_eq!(prints, 0, "打印日志应一并清理");

    let (action, reason, before): (String, String, String) = conn
        .query_row(
            "SELECT action, reason, before_json FROM audit_log WHERE entity = 'weigh_order' AND entity_no = ?1 AND action = 'order.delete'",
            [&no], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .expect("必须留下删除审计");
    assert_eq!(action, "order.delete");
    assert!(reason.contains("导入重复了整批"));
    let snapshot: serde_json::Value = serde_json::from_str(&before).unwrap();
    assert_eq!(snapshot["order"]["order_no"], no, "审计快照应含被删磅单整行");
    assert_eq!(snapshot["weigh_records"].as_array().unwrap().len(), 2);
}

#[test]
fn paid_order_requires_extra_confirmation_and_longer_reason() {
    let conn = db();
    let no = import_one(&conn);
    let oid: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no = ?1", [&no], |r| r.get(0)).unwrap();
    let pid: i64 = conn.query_row("SELECT party_id FROM weigh_order WHERE id = ?1", [oid], |r| r.get(0)).unwrap();
    let bid: String = conn.query_row("SELECT business_date FROM weigh_order WHERE id = ?1", [oid], |r| r.get(0)).unwrap();
    let payable: i64 = conn.query_row("SELECT payable_amount_fen FROM weigh_order WHERE id = ?1", [oid], |r| r.get(0)).unwrap();

    conn.execute(
        "INSERT INTO settlement (settle_no, station_id, party_id, business_date, period_from, period_to,
             order_count, total_net_01kg, total_deduct_01kg, total_settle_01kg, total_goods_fen,
             total_deduction_fen, total_advance_fen, payable_fen, paid_fen, payment_status,
             status, settled_at, settler_id)
         VALUES ('JS-DEL-1', 1, ?1, ?2, ?2, ?2, 1, 1000, 0, 1000, ?3, 0, 0, ?3, 0, 'unpaid', 'normal', '2026-12-23T10:00:00+08:00', 1)",
        rusqlite::params![pid, bid, payable],
    ).unwrap();
    let sid: i64 = conn.query_row("SELECT id FROM settlement WHERE settle_no = 'JS-DEL-1'", [], |r| r.get(0)).unwrap();
    conn.execute(
        "INSERT INTO settlement_order (settlement_id, order_id, goods_amount_fen, price_fen_per_ton, settlement_weight_01kg, seq)
         VALUES (?1, ?2, ?3, 286000, 4543, 1)",
        rusqlite::params![sid, oid, payable],
    ).unwrap();
    conn.execute(
        "INSERT INTO payment_record (pay_no, settlement_id, order_id, amount_fen, method, paid_at, operator_id, created_at, created_by)
         VALUES ('FK-DEL-1', ?1, ?2, ?3, 'cash', '2026-12-23T10:05:00+08:00', 1, '2026-12-23T10:05:00+08:00', 1)",
        rusqlite::params![sid, oid, payable],
    ).unwrap();
    conn.execute("UPDATE weigh_order SET status = 'paid', payment_status = 'paid', paid_amount_fen = ?1, settled_at = '2026-12-23T10:00:00+08:00' WHERE id = ?2",
        rusqlite::params![payable, oid]).unwrap();

    let err = delete_order(&conn, None, &actor(), input(&no, "录错了想删掉", false)).unwrap_err();
    assert!(err.contains("付款流水"), "未确认应拒删并点明付款流水：{err}");

    let err = delete_order(&conn, None, &actor(), input(&no, "确认删掉吧", true)).unwrap_err();
    assert!(err.contains("12 个字"), "已付款原因长度应更严：{err}");

    let report = delete_order(
        &conn, None, &actor(),
        input(&no, "银行回单与磅单完全对不上，已核对付款流水并线下冲正后删除", true),
    ).expect("确认后应可删除").unwrap();
    assert_eq!(report.deleted_payments, 1, "付款流水应一并清理");
    assert_eq!(report.deleted_settlements, vec!["JS-DEL-1"]);
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM settlement", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM payment_record", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
}

#[test]
fn merged_settlement_recomputed_when_one_order_deleted() {
    let conn = db();
    let rows = vec![
        vec!["业务日期", "售粮人姓名", "身份证号", "手机号", "品种", "毛重(kg)", "皮重(kg)", "单价(元/公斤)", "车牌号", "备注"]
            .into_iter().map(String::from).collect::<Vec<_>>(),
        vec!["2026-12-20", "合并结算甲", "", "13905581111", "玉米", "5000.0", "0", "2.50", "", ""]
            .into_iter().map(String::from).collect::<Vec<_>>(),
        vec!["2026-12-21", "合并结算甲", "", "13905581111", "玉米", "3000.0", "0", "2.40", "", ""]
            .into_iter().map(String::from).collect::<Vec<_>>(),
    ];
    let report = import_rows(&conn, &actor(), &rows).expect("两行应导入成功");
    assert_eq!(report.imported, 2);
    let no1 = report.rows[0].order_no.clone().unwrap();
    let no2 = report.rows[1].order_no.clone().unwrap();
    let id1: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no = ?1", [&no1], |r| r.get(0)).unwrap();
    let id2: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no = ?1", [&no2], |r| r.get(0)).unwrap();
    let pid: i64 = conn.query_row("SELECT party_id FROM weigh_order WHERE id = ?1", [id1], |r| r.get(0)).unwrap();
    let g1: i64 = conn.query_row("SELECT goods_amount_fen FROM weigh_order WHERE id = ?1", [id1], |r| r.get(0)).unwrap();
    let g2: i64 = conn.query_row("SELECT goods_amount_fen FROM weigh_order WHERE id = ?1", [id2], |r| r.get(0)).unwrap();
    conn.execute(
        "INSERT INTO settlement (settle_no, station_id, party_id, business_date, period_from, period_to,
             order_count, total_net_01kg, total_deduct_01kg, total_settle_01kg, total_goods_fen,
             total_deduction_fen, total_advance_fen, payable_fen, paid_fen, payment_status,
             status, settled_at, settler_id)
         VALUES ('JS-MERGE-1', 1, ?1, '2026-12-21', '2026-12-20', '2026-12-21',
                 2, 80000, 0, 80000, ?2, 0, 0, ?2, 0, 'unpaid', 'normal', '2026-12-21T10:00:00+08:00', 1)",
        rusqlite::params![pid, g1 + g2],
    ).unwrap();
    let sid: i64 = conn.query_row("SELECT id FROM settlement WHERE settle_no = 'JS-MERGE-1'", [], |r| r.get(0)).unwrap();
    for (seq, oid, goods) in [(1, id1, g1), (2, id2, g2)] {
        conn.execute(
            "INSERT INTO settlement_order (settlement_id, order_id, goods_amount_fen, price_fen_per_ton, settlement_weight_01kg, seq)
             VALUES (?1, ?2, ?3, 250000, 5000, ?4)",
            rusqlite::params![sid, oid, goods, seq],
        ).unwrap();
    }

    let rep = delete_order(&conn, None, &actor(), input(&no1, "这张重复导入了，删掉保留另一张", false))
        .expect("删除应成功").unwrap();
    assert!(rep.deleted_settlements.is_empty(), "合并结算单不应被整单删掉");

    let (count, goods, payable): (i64, i64, i64) = conn
        .query_row("SELECT order_count, total_goods_fen, payable_fen FROM settlement WHERE id = ?1", [sid], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .unwrap();
    assert_eq!(count, 1);
    assert_eq!(goods, g2);
    assert_eq!(payable, g2);
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM settlement_order WHERE settlement_id = ?1", [sid], |r| r.get::<_, i64>(0)).unwrap(), 1);
}

#[test]
fn missing_order_returns_none_and_short_reason_rejected() {
    let conn = db();
    assert!(delete_order(&conn, None, &actor(), input("BD-不存在", "随便删掉这张单", false)).unwrap().is_none());
    let no = import_one(&conn);
    let err = delete_order(&conn, None, &actor(), input(&no, "删", false)).unwrap_err();
    assert!(err.contains("6 个字"));
    let left: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 1, "拒绝时不应动库");
}
