//! 磅单 Excel 导入守卫：按 docs/templates/磅禾-磅单导入模板.xlsx 的列契约，
//! 验证表头解析、身份二选一、皮重 0（只有净重）、金额换算与坏行跳过。

use std::path::Path;

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::order_import::{import_rows, preview_rows, read_xlsx_first_sheet};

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

fn table(rows: &[&[&str]]) -> Vec<Vec<String>> {
    rows.iter().map(|r| r.iter().map(|s| s.to_string()).collect()).collect()
}

const HEAD: [&str; 10] = [
    "业务日期", "售粮人姓名", "身份证号", "手机号", "品种", "毛重(kg)", "皮重(kg)", "单价(元/公斤)", "车牌号", "备注",
];

#[test]
fn real_template_imports_one_order() {
    let conn = db();
    let actor = actor();
    let t = read_xlsx_first_sheet(Path::new("../docs/templates/磅禾-磅单导入模板.xlsx")).expect("模板应可解析");
    let report = import_rows(&conn, &actor, &t).expect("导入应成功");
    assert_eq!(report.total, 1);
    assert_eq!(report.imported, 1);
    assert_eq!(report.failed, 0);
    let no = report.rows[0].order_no.clone().expect("应给出单号");

    let (status, gross, tare, net, settle, price, goods, payable, source): (String, i64, i64, i64, i64, i64, i64, i64, String) = conn
        .query_row(
            "SELECT status, gross_weight_01kg, tare_weight_01kg, net_weight_01kg, settlement_weight_01kg,
                    price_fen_per_ton, goods_amount_fen, payable_amount_fen, weight_source
             FROM weigh_order WHERE order_no = ?1",
            [&no],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)),
        )
        .expect("磅单应落库");
    assert_eq!(status, "to_settle");
    assert_eq!((gross, tare, net, settle), (61234, 15802, 45432, 45432));
    assert_eq!(price, 286000);
    // 4543.2 kg × 2.86 元/公斤 = 12,993.552 元 → 1,299,355 分
    assert_eq!(goods, 1299355);
    assert_eq!(payable, goods);
    assert_eq!(source, "manual");

    let records: i64 = conn
        .query_row("SELECT COUNT(*) FROM weigh_record WHERE order_id = (SELECT id FROM weigh_order WHERE order_no = ?1)", [&no], |r| r.get(0))
        .expect("轨迹查询");
    assert_eq!(records, 2, "毛/皮两条称重轨迹");
    let parties: i64 = conn.query_row("SELECT COUNT(*) FROM party", [], |r| r.get(0)).unwrap();
    assert_eq!(parties, 1, "自动建档一次");
}

#[test]
fn any_bad_row_rejects_whole_batch_and_writes_nothing() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    // 1) 合法：只有手机号 + 皮重 0（只有净重）
    t.push(table_row(["2026-12-20", "李只有手机", "", "13905581234", "玉米", "5000.0", "0", "2.50", "", ""]));
    // 2) 合法：只有身份证号
    t.push(table_row(["2026-12-21", "王有证号", "341222199001011238", "", "玉米", "3000.0", "0", "2.40", "", ""]));
    // 3) 坏行：身份证号与手机号都空
    t.push(table_row(["2026-12-21", "无身份", "", "", "玉米", "3000.0", "0", "2.40", "", ""]));
    // 4) 坏行：品种不存在
    t.push(table_row(["2026-12-21", "错品种", "", "13705581234", "不存在的粮", "3000.0", "0", "2.40", "", ""]));
    // 5) 坏行：皮重大于毛重
    t.push(table_row(["2026-12-21", "错重量", "", "13605581234", "玉米", "1000.0", "2000.0", "2.40", "", ""]));
    // 6) 坏行：身份证号校验位不正确
    t.push(table_row(["2026-12-21", "错证号", "341222199001011234", "", "玉米", "3000.0", "0", "2.40", "", ""]));

    let err = import_rows(&conn, &actor, &t).expect_err("存在不合法数据时整批拒绝");
    assert!(err.contains("导入已取消"), "应说明整批取消：{err}");
    assert!(err.contains("第 4 行") && err.contains("至少填一项"), "应点名第 4 行：{err}");
    assert!(err.contains("第 5 行") && err.contains("品种"), "应点名第 5 行：{err}");
    assert!(err.contains("第 6 行") && err.contains("皮重"), "应点名第 6 行：{err}");
    assert!(err.contains("第 7 行") && err.contains("校验位"), "应点名第 7 行：{err}");

    let orders: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    let parties: i64 = conn.query_row("SELECT COUNT(*) FROM party", [], |r| r.get(0)).unwrap();
    let records: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_record", [], |r| r.get(0)).unwrap();
    assert_eq!(orders, 0, "合法行也不能入库");
    assert_eq!(parties, 0, "不能留下自动建档");
    assert_eq!(records, 0, "不能留下称重轨迹");
}

#[test]
fn valid_rows_import_all_with_phone_only_and_zero_tare() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    // 1) 只有手机号 + 皮重 0（只有净重）
    t.push(table_row(["2026-12-20", "李只有手机", "", "13905581234", "玉米", "5000.0", "0", "2.50", "", ""]));
    // 2) 只有身份证号 + 复用同一农户（按姓名归并补齐身份）
    t.push(table_row(["2026-12-21", "李只有手机", "341222199001011238", "", "玉米", "3000.0", "0", "2.40", "", ""]));

    let report = import_rows(&conn, &actor, &t).expect("全部合法应整批导入成功");
    assert_eq!(report.total, 2);
    assert_eq!(report.imported, 2);
    assert_eq!(report.failed, 0);
    let parties: i64 = conn.query_row("SELECT COUNT(*) FROM party", [], |r| r.get(0)).unwrap();
    assert_eq!(parties, 1, "两行同一农户只建一次档案");

    let (gross, tare, net, goods): (i64, i64, i64, i64) = conn
        .query_row(
            "SELECT gross_weight_01kg, tare_weight_01kg, net_weight_01kg, goods_amount_fen
             FROM weigh_order WHERE order_no = ?1",
            [report.rows[0].order_no.as_ref().unwrap()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!((gross, tare, net), (50000, 0, 50000), "皮重 0 时净重等于毛重");
    assert_eq!(goods, 1250000, "5000 kg × 2.50 = 12500 元 = 1250000 分");
}

#[test]
fn write_phase_conflict_rolls_back_earlier_rows() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    // 第 1 行合法，会建档并写单
    t.push(table_row(["2026-12-20", "张冲突", "", "13905581234", "玉米", "5000.0", "0", "2.50", "", ""]));
    // 第 2 行字段都合法，但同名已有档案手机号不同 → 写阶段 resolve_party 报错
    t.push(table_row(["2026-12-21", "张冲突", "", "13805589999", "玉米", "3000.0", "0", "2.40", "", ""]));

    let err = import_rows(&conn, &actor, &t).expect_err("写阶段冲突也应整批回滚");
    assert!(err.contains("导入已取消") && err.contains("第 3 行"), "应点名失败行：{err}");
    assert!(err.contains("不一致"), "应保留档案冲突原因：{err}");
    let orders: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    let parties: i64 = conn.query_row("SELECT COUNT(*) FROM party", [], |r| r.get(0)).unwrap();
    assert_eq!(orders, 0, "第 1 行必须随保存点回滚");
    assert_eq!(parties, 0, "第 1 行的自动建档也必须回滚");
}

#[test]
fn phone_occupied_by_other_party_falls_back_to_id_card() {
    let conn = db();
    let actor = actor();
    // 档案里先有「村集体1」占着手机号 15669970129（无身份证号）
    conn.execute(
        "INSERT INTO party (name, party_type, phone_enc, status, created_at, created_by) VALUES ('村集体1', 'village_collective', '15669970129', 'active', '2026-01-01', 1)",
        [],
    )
    .unwrap();
    let mut t = table(&[&HEAD]);
    // 同手机号 + 姓名不同 + 填了合法身份证号 → 以证号为准建档，手机号不落档
    t.push(table_row(["2026-12-21", "张建耶", "341222199001011238", "15669970129", "玉米", "3000.0", "0", "2.40", "", ""]));
    let report = import_rows(&conn, &actor, &t).expect("填了证号应以证号为准继续导入");
    assert_eq!(report.imported, 1);
    assert!(report.rows[0].message.contains("占用"), "应提示手机号被占用未入档：{}", report.rows[0].message);
    let (phone, fp): (Option<String>, Option<String>) = conn
        .query_row("SELECT phone_enc, id_card_no_fp FROM party WHERE name = '张建耶'", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .expect("应按证号为张建耶建档");
    assert_eq!(phone, None, "被占用的手机号不能写入新档案");
    assert!(fp.is_some(), "证号指纹应落档");
    let collective_orders: i64 = conn
        .query_row("SELECT COUNT(*) FROM weigh_order WHERE party_id = (SELECT id FROM party WHERE name = '村集体1')", [], |r| r.get(0))
        .unwrap();
    assert_eq!(collective_orders, 0, "不能误挂到村集体档案下");
}

#[test]
fn phone_only_name_mismatch_still_rejects_whole_batch() {
    let conn = db();
    let actor = actor();
    conn.execute(
        "INSERT INTO party (name, party_type, phone_enc, status, created_at, created_by) VALUES ('村集体1', 'village_collective', '15669970129', 'active', '2026-01-01', 1)",
        [],
    )
    .unwrap();
    let mut t = table(&[&HEAD]);
    t.push(table_row(["2026-12-21", "张建耶", "", "15669970129", "玉米", "3000.0", "0", "2.40", "", ""]));
    let err = import_rows(&conn, &actor, &t).expect_err("只填手机号且撞名字应拒绝");
    assert!(err.contains("占用") && err.contains("村集体1"), "应说清手机号被谁占用：{err}");
    let orders: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    assert_eq!(orders, 0);
}

#[test]
fn preview_reports_all_columns_and_never_writes() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    t.push(table_row(["2026-12-20", "李只有手机", "", "13905581234", "玉米", "5000.0", "0", "2.50", "皖K12345", "备注一"]));
    t.push(table_row(["2026-12-21", "错证号", "341222199001011234", "", "玉米", "3000.0", "0", "2.40", "", ""]));

    let pv = preview_rows(&conn, &actor, &t).expect("预览应返回逐行结果");
    assert_eq!(pv.total, 2);
    assert_eq!(pv.valid, 1);
    assert_eq!(pv.invalid, 1, "有一行不合法");
    assert_eq!(pv.headers.len(), 10, "展示全部 10 列");
    assert_eq!(pv.rows[0].cells, vec!["2026-12-20", "李只有手机", "", "13905581234", "玉米", "5000.0", "0", "2.50", "皖K12345", "备注一"]);
    assert!(pv.rows[0].ok);
    assert!(!pv.rows[1].ok && pv.rows[1].message.contains("校验位"));
    assert_eq!(pv.rows[1].cells.len(), 10);

    let orders: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    let parties: i64 = conn.query_row("SELECT COUNT(*) FROM party", [], |r| r.get(0)).unwrap();
    assert_eq!((orders, parties), (0, 0), "预览只读，不写库不建档");
}

#[test]
fn preview_simulates_party_conflict_and_rolls_back() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    t.push(table_row(["2026-12-20", "张冲突", "", "13905581234", "玉米", "5000.0", "0", "2.50", "", ""]));
    t.push(table_row(["2026-12-21", "张冲突", "", "13805589999", "玉米", "3000.0", "0", "2.40", "", ""]));
    let pv = preview_rows(&conn, &actor, &t).expect("预览应返回逐行结果");
    assert_eq!(pv.valid, 1);
    assert_eq!(pv.invalid, 1, "写阶段冲突应在预览阶段暴露");
    assert!(!pv.rows[1].ok && pv.rows[1].message.contains("不一致"), "{}", pv.rows[1].message);
    let orders: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    let parties: i64 = conn.query_row("SELECT COUNT(*) FROM party", [], |r| r.get(0)).unwrap();
    assert_eq!((orders, parties), (0, 0), "演练写入必须整体回滚");
}

fn table_row<const N: usize>(vals: [&str; N]) -> Vec<String> {
    vals.iter().map(|s| s.to_string()).collect()
}

#[test]
fn missing_header_is_rejected() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    t[0].remove(9); // 少一列备注
    t.push(table_row(["2026-12-20", "张三", "", "13905581234", "玉米", "1000", "0", "2.5", "", ""]));
    let err = import_rows(&conn, &actor, &t).unwrap_err();
    assert!(err.contains("备注"), "应点名缺失列：{err}");
}

#[test]
fn reimporting_same_load_is_blocked_even_if_price_changed() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    t.push(table_row(["2026-12-20", "李重复", "", "13905581234", "玉米", "5000.0", "0", "2.50", "皖K12345", "第一次"]));
    let report = import_rows(&conn, &actor, &t).expect("首次导入应成功");
    assert_eq!(report.imported, 1);
    let first_no = report.rows[0].order_no.clone().unwrap();

    // 同一车换个单价、换个车牌写法、换个备注再次导入：仍应被认定为重复
    let mut t2 = table(&[&HEAD]);
    t2.push(table_row(["2026-12-20", "李重复", "", "13905581234", "玉米", "5000.0", "0", "2.80", "皖K99999", "改价重导"]));
    let pv = preview_rows(&conn, &actor, &t2).expect("预览应返回逐行结果");
    assert_eq!((pv.valid, pv.invalid), (0, 1), "已有同车数据时预览应标为不通过");
    assert!(!pv.rows[0].ok);
    assert!(pv.rows[0].message.contains("疑似重复导入"), "应说明重复：{}", pv.rows[0].message);
    assert!(pv.rows[0].message.contains(&first_no), "应点名已有单号：{}", pv.rows[0].message);

    let err = import_rows(&conn, &actor, &t2).expect_err("重复导入应整批拒绝");
    assert!(err.contains("导入已取消") && err.contains("第 2 行") && err.contains("疑似重复导入"), "{err}");
    let orders: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    assert_eq!(orders, 1, "不能写入第二张重复磅单");

    // 同一天同一农户但毛重不同（真的是另一车）应放行
    let mut t3 = table(&[&HEAD]);
    t3.push(table_row(["2026-12-20", "李重复", "", "13905581234", "玉米", "5100.0", "0", "2.50", "", ""]));
    let report = import_rows(&conn, &actor, &t3).expect("不同重量的另一车应允许导入");
    assert_eq!(report.imported, 1);
}

#[test]
fn duplicate_rows_inside_one_file_are_rejected() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    t.push(table_row(["2026-12-20", "李表内", "", "13905581234", "玉米", "5000.0", "0", "2.50", "", ""]));
    t.push(table_row(["2026-12-20", "李表内", "", "13905581234", "玉米", "5000.0", "0", "2.50", "", ""]));
    let pv = preview_rows(&conn, &actor, &t).expect("预览应返回逐行结果");
    assert_eq!((pv.valid, pv.invalid), (1, 1), "表内重复的后面一行应不通过");
    assert!(pv.rows[0].ok);
    assert!(!pv.rows[1].ok && pv.rows[1].message.contains("与第 2 行"), "{}", pv.rows[1].message);

    let err = import_rows(&conn, &actor, &t).expect_err("表内重复应整批拒绝");
    assert!(err.contains("第 3 行") && err.contains("与第 2 行"), "{err}");
    let orders: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    let parties: i64 = conn.query_row("SELECT COUNT(*) FROM party", [], |r| r.get(0)).unwrap();
    assert_eq!((orders, parties), (0, 0), "表内重复时整批不写入、不建档");
}

#[test]
fn voided_order_does_not_block_reimport() {
    let conn = db();
    let actor = actor();
    let mut t = table(&[&HEAD]);
    t.push(table_row(["2026-12-20", "李作废", "", "13905581234", "玉米", "5000.0", "0", "2.50", "", ""]));
    import_rows(&conn, &actor, &t).expect("首次导入应成功");
    conn.execute("UPDATE weigh_order SET status = 'voided'", []).unwrap();
    let report = import_rows(&conn, &actor, &t).expect("原单已作废后应允许重新导入");
    assert_eq!(report.imported, 1);
    let orders: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    assert_eq!(orders, 2, "作废单保留，另立一张新单");
}
