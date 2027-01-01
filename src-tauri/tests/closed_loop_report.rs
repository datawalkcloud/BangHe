//! 全流程闭环测试报告：磅禾(A) → v2 导出 → 数从权威快照 passthrough（逐字节回带，.NET 真库已证）→
//! 空磅禾导入 → 磅禾(B)。对**全部 38 张表**逐行逐列比对，产出 markdown 报告并说明每处不一致的原因。
//!
//! 跑：`cargo test --test closed_loop_report -- --nocapture`

use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::station_sync::{self, SNAPSHOT_TABLES, SYNC_TABLES};
use rusqlite::Connection;

fn db() -> Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

/// 核心业务表；新加商品画像/袋型也纳入闭环比对。
const ALL_TABLES: &[&str] = &[
    "app_meta", "app_setting", "attachment", "audit_log", "bank", "bag_type", "card", "custom_field", "custom_field_value",
    "device_config", "disbursement_org", "fund_account", "grain_variety", "product_purchase_profile", "product_sale_profile",
    "outbound_order", "party", "party_contact",
    "party_disbursement_contract", "payment_method_def", "payment_record", "price_list", "print_log",
    "qc_indicator", "qc_report", "quick_option", "role_permission", "schema_migration", "seq_counter",
    "settlement", "settlement_order", "station", "stock_movement", "storage_slot", "user_account",
    "user_preference", "variety_category", "variety_grade", "warehouse", "weigh_order", "weigh_record",
];

/// 富数据集 A：覆盖多行、NULL、空串、CJK、真 BLOB(PII)、REAL、大整数、全外键链。
fn seed_rich(conn: &Connection) {
    conn.execute_batch("PRAGMA foreign_keys=OFF;").unwrap();
    for t in SYNC_TABLES {
        conn.execute(&format!("DELETE FROM {t}"), []).unwrap();
    }
    let e = |sql: &str| conn.execute(sql, []).unwrap_or_else(|er| panic!("seed 失败：{er}\n{sql}"));
    e("INSERT INTO user_account (id,username,display_name,password_hash,role,created_at) VALUES (1,'tester','测试员','hash','station_master','2026-01-01 00:00:00')");
    e("INSERT INTO station (id,code,name,created_at) VALUES (1,'01','测试粮站','2026-01-01 00:00:00')");
    e("INSERT INTO warehouse (id,code,name,kind,capacity_ton,is_active,created_at) VALUES (1,'W1','一号仓','house',1200,1,'2026-01-01 00:00:00')");
    e("INSERT INTO warehouse (id,code,name,kind,is_active,created_at) VALUES (2,'W2','露天堆场',NULL,1,'2026-01-01 00:00:00')"); // kind/capacity NULL
    e("INSERT INTO storage_slot (id,warehouse_id,code,label,is_active) VALUES (1,1,'A1','A区1',1)");
    e("INSERT INTO storage_slot (id,warehouse_id,code,is_active) VALUES (2,2,'B1',1)"); // label NULL
    e("INSERT INTO variety_category (id,name,sort_order,is_active,created_at) VALUES (1,'主粮',10,1,'2026-01-01 00:00:00')");
    e("INSERT INTO grain_variety (id,code,name,category,enabled_indicators_json,is_active,created_at) VALUES (1,'YM','玉米','主粮','[\"moisture\"]',1,'2026-01-01 00:00:00')");
    e("INSERT INTO grain_variety (id,code,name,enabled_indicators_json,is_active,created_at) VALUES (2,'WG','苹果·REAL','[]',1,'2026-01-01 00:00:00')"); // category NULL
    e("INSERT INTO variety_grade (id,variety_id,name,sort_order,is_active,created_at) VALUES (1,1,'一等',1,1,'2026-01-01 00:00:00')");
    e("INSERT INTO bank (id,name,sort_order,is_active,created_at) VALUES (1,'中国农业银行',1,1,'2026-01-01 00:00:00')");
    e("INSERT INTO payment_method_def (id,code,name,kind,is_active,created_by) VALUES (1,'cash','现金','direct',1,1)");
    // 张三：含 PII blob；李四：PII 全 NULL（测空值往返）。
    conn.execute(
        "INSERT INTO party (id,uid,code,name,party_type,id_card_no_enc,phone_enc,address,bank_name,credit_limit_fen,default_agency_method_code,status,created_at,created_by) VALUES (1,'p-1','F001','张三·农户','farmer',?1,?2,'某路1号','中国农业银行',5000,NULL,'active','2026-01-01 00:00:00',1)",
        rusqlite::params!["410101199001011234".as_bytes().to_vec(), "13900000001".as_bytes().to_vec()],
    ).unwrap();
    e("INSERT INTO party (id,uid,code,name,party_type,status,created_at,created_by) VALUES (2,'p-2','F002','李四·空档','farmer','active','2026-01-01 00:00:00',1)"); // 无 PII/地址/额度
    conn.execute("INSERT INTO party_contact (id,party_id,kind,value_enc,is_default,created_at) VALUES (1,1,'vehicle',?1,1,'2026-01-01 00:00:00')", rusqlite::params!["沪A12345".as_bytes().to_vec()]).unwrap();
    e("INSERT INTO custom_field (id,entity,label,data_type,scope_values,is_active,created_at) VALUES (1,'party','所属村集体经济组织','text','[]',1,'2026-01-01 00:00:00')");
    e("INSERT INTO custom_field_value (entity,entity_id,field_id,value_text,updated_at) VALUES ('party',1,1,'某某合作社','2026-01-01 00:00:00')");
    e("INSERT INTO quick_option (id,kind,label,value,created_at) VALUES (1,'void','计量错误','因计量错误作废','2026-01-01 00:00:00')");
    e("INSERT INTO card (card_no,status,created_at,created_by) VALUES ('C0001','in_pool','2026-01-01 00:00:00',1)");
    e("INSERT INTO price_list (id,variety_id,grade,price_fen_per_ton,effective_from,created_at,created_by) VALUES (1,1,'一等',240000,'2026-01-01','2026-01-01 00:00:00',1)");
    e("INSERT INTO weigh_order (id,uid,order_no,station_id,business_date,status,party_id,variety_id,warehouse_id,registered_by,registered_at,grade,net_weight_01kg,settlement_weight_01kg,price_fen_per_ton,goods_amount_fen,payable_amount_fen,payment_status,created_at,created_by) VALUES (1,'o-1','PS260101001',1,'2026-01-01','settled',1,1,1,1,'2026-01-01 08:00:00','一等',100000,99000,240000,2376000,2376000,'paid','2026-01-01 00:00:00',1)");
    e("INSERT INTO weigh_order (id,uid,order_no,station_id,business_date,status,party_id,registered_by,registered_at,net_weight_01kg,payment_status,created_at,created_by) VALUES (2,'o-2','PS260101002',1,'2026-01-02','draft',2,1,'2026-01-02 08:00:00',0,'not_required','2026-01-02 00:00:00',1)"); // 大量 NULL 列
    e("INSERT INTO weigh_record (id,doc_kind,order_id,seq,weigh_type,weight_01kg,aligned_weight_01kg,source,captured_at,operator_id) VALUES (1,'weigh_order',1,1,'gross',101000,101000,'scale','2026-01-01 09:00:00',1)");
    e("INSERT INTO qc_report (id,report_no,order_id,variety_id,grade,decision,moisture_deduct_01kg,test_method,inspector_id,inspected_at,created_at,created_by) VALUES (1,'QC260101001',1,1,'一等','accept',100,'lab',1,'2026-01-01 09:05:00','2026-01-01 00:00:00',1)");
    e("INSERT INTO qc_indicator (id,report_id,code,name,value_num,unit) VALUES (1,1,'moisture','水分',145,'0.01pct')");
    e("INSERT INTO settlement (id,uid,settle_no,station_id,party_id,business_date,period_from,period_to,order_count,total_net_01kg,total_deduct_01kg,total_settle_01kg,total_goods_fen,payable_fen,paid_fen,payment_status,settled_at,settler_id) VALUES (1,'s-1','JS260101001',1,1,'2026-01-01','2026-01-01','2026-01-01',1,100000,1000,99000,2376000,2376000,2376000,'paid','2026-01-01 10:00:00',1)");
    e("INSERT INTO settlement_order (id,settlement_id,order_id,goods_amount_fen,price_fen_per_ton,settlement_weight_01kg,seq) VALUES (1,1,1,2376000,240000,99000,1)");
    conn.execute("INSERT INTO payment_record (id,pay_no,settlement_id,amount_fen,method,paid_at,operator_id,account_enc,created_at,created_by) VALUES (1,'FK260101001',1,2376000,'cash','2026-01-01 10:30:00',1,?1,'2026-01-01 10:30:00',1)", rusqlite::params!["6228000000001234".as_bytes().to_vec()]).unwrap();
    e("INSERT INTO stock_movement (id,move_no,kind,order_id,variety_id,to_warehouse_id,weight_01kg,business_date,operated_at,operator_id) VALUES (1,'KC260101001','in',1,1,1,100000,'2026-01-01','2026-01-01 09:10:00',1)");
    e("INSERT INTO outbound_order (id,order_no,station_id,business_date,kind,status,warehouse_id,created_at,created_by) VALUES (1,'CK260101001',1,'2026-01-01','sale','done',1,'2026-01-01 00:00:00',1)");
    e("INSERT INTO print_log (id,doc_type,doc_id,doc_no,paper,printer_name,channel,result,printed_at,operator_id) VALUES (1,'weigh_order',1,'PS260101001','241','EPSON','preview','success','2026-01-01 09:30:00',1)");
    e("INSERT INTO user_preference (user_id,key,value_json,updated_at) VALUES (1,'workstation.layout','{\"cols\":2}','2026-01-01 00:00:00')");
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
}

#[test]
fn closed_loop_full_report() {
    let a = db();
    seed_rich(&a);
    let json = station_sync::export_station_json(&a).expect("导出失败");

    // 落盘（= 送数从的包）。用独立文件名，避免与其它用例并发写同一路径造成假差异。
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.scratch");
    std::fs::create_dir_all(&dir).unwrap();
    let pkg = dir.join("banghe-A-v2-closed-loop.json");
    std::fs::write(&pkg, serde_json::to_vec_pretty(&json).unwrap()).unwrap();

    // 数从 passthrough = 逐字节回带（.NET 真库测试已证 ExportStationSnapshot == 入参）。
    let echoed = std::fs::read_to_string(&pkg).unwrap();
    let from_datawalk: serde_json::Value = serde_json::from_str(&echoed).unwrap();

    let b = db();
    let report = station_sync::import_station_json(&b, &from_datawalk).expect("导入 B 失败");

    let mut md = String::new();
    md.push_str("# 磅禾↔数从↔磅禾 闭环全量比对（A vs B）\n\n");
    md.push_str(&format!("- 导入行数合计：{}；外键悬挂：{}\n", report.total, report.fk_problems.len()));
    md.push_str("- 表 | 纳入快照 | A行数 | B行数 | 字段差异数 | 结论\n|---|---|---|---|---|---|\n");

    let mut sync_bad = 0usize;
    let (mut a_total, mut b_total) = (0i64, 0i64);
    let (mut a_biz, mut b_biz) = (0i64, 0i64);
    for t in ALL_TABLES {
        let in_sync = SNAPSHOT_TABLES.contains(t);
        let (ac, bc, diffs) = station_sync::table_diff(&a, &b, t);
        a_total += ac; b_total += bc;
        if in_sync { a_biz += ac; b_biz += bc; }
        sync_bad += diffs.len();
        let verdict = if diffs.is_empty() { "一致".to_string() } else { format!("差异{}", diffs.len()) };
        md.push_str(&format!("| {t} | {} | {ac} | {bc} | {} | {verdict} |\n", if in_sync { "是" } else { "否" }, diffs.len()));
        // 差异列名归集（说明框架表差异性质）。
        let mut colset = std::collections::BTreeSet::new();
        for d in &diffs {
            if let Some(rest) = d.split('.').nth(1) { colset.insert(rest.split(':').next().unwrap_or("").to_string()); }
        }
        if !colset.is_empty() {
            md.push_str(&format!("    - 差异列：{:?}；样例：{}\n", colset, diffs.first().map(|x| x.as_str()).unwrap_or("")));
        }
    }

    std::fs::write(dir.join("closed-loop-report.md"), &md).unwrap();
    println!("{md}");
    println!("TOTALS: A全表={a_total} B全表={b_total} | 快照表 A={a_biz} B={b_biz} | 字段差异={sync_bad}");

    // 行数守恒：闭环不改行数。
    assert_eq!(a_total, b_total, "全表总行数不等");
    assert_eq!(a_biz, b_biz, "快照表总行数不等");

    // 全部 38 张表必须逐值无损——框架表不再是「预期差异」。
    assert_eq!(sync_bad, 0, "闭环存在有损差异，见报告");
    assert!(report.fk_problems.is_empty(), "外键悬挂：{:?}", report.fk_problems);
}
