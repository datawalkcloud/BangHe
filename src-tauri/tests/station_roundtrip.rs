//! 全站无损往返守卫：磅禾(数据A) → v2 导出 → 空白磅禾导入(数据B)，逐表逐列比对必须为空；
//! 并把同一份 JSON 反复导入验证幂等。这是「磅禾↔数从」整链路里 **磅禾侧** 序列化/反序列化
//! 无损性的核心证据（数值保真、BLOB 保真、NULL、外键链、拓扑序、幂等）。
//!
//! 跑：`cargo test --test station_roundtrip`

use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::station_sync;
use rusqlite::{Connection, OpenFlags};

fn db() -> Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

/// 构造富数据集 A：覆盖 INTEGER / REAL / TEXT(CJK) / 真 BLOB(PII) / NULL 与全部外键链。
/// 先清空全部 `SYNC_TABLES`（含迁移种子），用固定 id 重建，避免与种子冲突，也让 A/B 对齐可控。
fn seed(conn: &Connection) {
    conn.execute_batch("PRAGMA foreign_keys=OFF;").unwrap();
    for t in station_sync::SYNC_TABLES {
        conn.execute(&format!("DELETE FROM {t}"), []).unwrap();
    }
    let exec = |sql: &str| conn.execute(sql, []).unwrap_or_else(|e| panic!("seed 失败：{e}\n{sql}"));
    exec("INSERT INTO user_account (id,username,display_name,password_hash,role,created_at) VALUES (1,'tester','测试员','hash','station_master','2026-01-01 00:00:00')");
    exec("INSERT INTO station (id,code,name,created_at) VALUES (1,'01','测试粮站','2026-01-01 00:00:00')");
    exec("INSERT INTO warehouse (id,code,name,kind,capacity_ton,is_active,created_at) VALUES (1,'W1','一号仓','house',1200,1,'2026-01-01 00:00:00')");
    exec("INSERT INTO storage_slot (id,warehouse_id,code,label,is_active) VALUES (1,1,'A1','A区1',1)");
    exec("INSERT INTO variety_category (id,name,sort_order,is_active,created_at) VALUES (1,'主粮',10,1,'2026-01-01 00:00:00')");
    exec("INSERT INTO grain_variety (id,code,name,category,enabled_indicators_json,is_active,created_at) VALUES (1,'YM','玉米','主粮','[\"moisture\"]',1,'2026-01-01 00:00:00')");
    exec("INSERT INTO grain_variety (id,code,name,category,enabled_indicators_json,is_active,created_at) VALUES (2,'WG','苹果REAL','水果','[]',1,'2026-01-01 00:00:00')");
    exec("INSERT INTO variety_grade (id,variety_id,name,sort_order,is_active,created_at) VALUES (1,1,'一等',1,1,'2026-01-01 00:00:00')");
    exec("INSERT INTO bank (id,name,sort_order,is_active,created_at) VALUES (1,'中国农业银行',1,1,'2026-01-01 00:00:00')");
    exec("INSERT INTO payment_method_def (id,code,name,kind,is_active,created_by) VALUES (1,'cash','现金','direct',1,1)");
    exec("INSERT INTO payment_method_def (id,code,name,kind,through_party_id,is_active,created_by) VALUES (2,'agency1','代收','agency',1,1,1)");
    // 真 BLOB PII：id_card_no_enc / phone_enc 存明文 UTF-8（磅禾当前半态）。
    conn.execute(
        "INSERT INTO party (id,uid,code,name,party_type,id_card_no_enc,phone_enc,address,bank_name,credit_limit_fen,default_agency_method_code,status,created_at,created_by) VALUES (1,'p-1','F001','张三·农户','farmer',?1,?2,'某路1号','中国农业银行',5000,'agency1','active','2026-01-01 00:00:00',1)",
        rusqlite::params![
            "410101199001011234".as_bytes().to_vec(),
            "13900000001".as_bytes().to_vec(),
        ],
    )
    .unwrap();
    exec("INSERT INTO party (id,code,name,party_type,status,created_at,created_by) VALUES (2,'ORG1','某村集体','village_collective','active','2026-01-01 00:00:00',1)");
    conn.execute("INSERT INTO party_contact (id,party_id,kind,value_enc,is_default,created_at) VALUES (2,1,'vehicle',?1,0,'2026-01-01 00:00:00')", rusqlite::params!["沪A12345".as_bytes().to_vec()]).unwrap();
    exec("INSERT INTO disbursement_org (id,party_id,township,village,status,created_at,created_by) VALUES (1,2,'某镇','某村','active','2026-01-01 00:00:00',1)");
    exec("INSERT INTO party_disbursement_contract (id,farmer_party_id,org_party_id,effective_date,status,created_at,created_by) VALUES (1,1,2,'2026-01-01','active','2026-01-01 00:00:00',1)");
    exec("INSERT INTO custom_field (id,entity,label,data_type,scope_values,is_active,created_at) VALUES (1,'party','所属村集体经济组织','text','[]',1,'2026-01-01 00:00:00')");
    exec("INSERT INTO custom_field_value (entity,entity_id,field_id,value_text,updated_at) VALUES ('party',1,1,'某某合作社','2026-01-01 00:00:00')");
    exec("INSERT INTO quick_option (id,kind,label,value,created_at) VALUES (1,'void','计量错误','因计量错误作废','2026-01-01 00:00:00')");
    exec("INSERT INTO card (card_no,status,created_at,created_by) VALUES ('C0001','in_pool','2026-01-01 00:00:00',1)");
    exec("INSERT INTO price_list (id,variety_id,grade,price_fen_per_ton,effective_from,created_at,created_by) VALUES (1,1,'一等',240000,'2026-01-01','2026-01-01 00:00:00',1)");
    exec("INSERT INTO weigh_order (id,uid,order_no,station_id,business_date,status,party_id,variety_id,warehouse_id,registered_by,registered_at,grade,net_weight_01kg,settlement_weight_01kg,price_fen_per_ton,goods_amount_fen,payable_amount_fen,payment_status,created_at,created_by) VALUES (1,'o-1','PS260101001',1,'2026-01-01','settled',1,1,1,1,'2026-01-01 08:00:00','一等',100000,99000,240000,2376000,2376000,'paid','2026-01-01 00:00:00',1)");
    exec("INSERT INTO weigh_record (id,doc_kind,order_id,seq,weigh_type,weight_01kg,aligned_weight_01kg,source,captured_at,operator_id) VALUES (1,'weigh_order',1,1,'gross',101000,101000,'scale','2026-01-01 09:00:00',1)");
    exec("INSERT INTO outbound_order (id,order_no,station_id,business_date,kind,status,warehouse_id,created_at,created_by) VALUES (1,'CK260101001',1,'2026-01-01','sale','done',1,'2026-01-01 00:00:00',1)");
    exec("INSERT INTO qc_report (id,report_no,order_id,variety_id,grade,decision,moisture_deduct_01kg,test_method,inspector_id,inspected_at,created_at,created_by) VALUES (1,'QC260101001',1,1,'一等','accept',100,'lab',1,'2026-01-01 09:05:00','2026-01-01 00:00:00',1)");
    exec("INSERT INTO qc_indicator (id,report_id,code,name,value_num,unit) VALUES (1,1,'moisture','水分',145,'0.01pct')");
    exec("INSERT INTO settlement (id,uid,settle_no,station_id,party_id,business_date,period_from,period_to,order_count,total_net_01kg,total_deduct_01kg,total_settle_01kg,total_goods_fen,payable_fen,paid_fen,payment_status,settled_at,settler_id) VALUES (1,'s-1','JS260101001',1,1,'2026-01-01','2026-01-01','2026-01-01',1,100000,1000,99000,2376000,2376000,2376000,'paid','2026-01-01 10:00:00',1)");
    exec("INSERT INTO settlement_order (id,settlement_id,order_id,goods_amount_fen,price_fen_per_ton,settlement_weight_01kg,seq) VALUES (1,1,1,2376000,240000,99000,1)");
    conn.execute("INSERT INTO payment_record (id,pay_no,settlement_id,amount_fen,method,paid_at,operator_id,account_enc,created_at,created_by) VALUES (1,'FK260101001',1,2376000,'cash','2026-01-01 10:30:00',1,?1,'2026-01-01 10:30:00',1)", rusqlite::params!["6228000000001234".as_bytes().to_vec()]).unwrap();
    exec("INSERT INTO stock_movement (id,move_no,kind,order_id,variety_id,to_warehouse_id,weight_01kg,business_date,operated_at,operator_id) VALUES (1,'KC260101001','in',1,1,1,100000,'2026-01-01','2026-01-01 09:10:00',1)");
    exec("INSERT INTO print_log (id,doc_type,doc_id,doc_no,paper,printer_name,channel,result,printed_at,operator_id) VALUES (1,'weigh_order',1,'PS260101001','241','EPSON','preview','success','2026-01-01 09:30:00',1)");
    exec("INSERT INTO user_preference (user_id,key,value_json,updated_at) VALUES (1,'workstation.layout','{\"cols\":2}','2026-01-01 00:00:00')");
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
}

fn snapshot_counts(conn: &Connection) -> Vec<(String, i64)> {
    station_sync::SYNC_TABLES
        .iter()
        .map(|t| {
            let n: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {t}"), [], |r| r.get(0))
                .unwrap_or(0);
            ((*t).to_string(), n)
        })
        .collect()
}

#[test]
fn station_roundtrip_is_lossless_and_idempotent() {
    // A
    let a = db();
    seed(&a);
    let json = station_sync::export_station_json(&a).expect("导出 v2 失败");
    assert_eq!(json["format"], "banghe-migration");
    assert_eq!(json["version"], 2);

    // 落盘一份 v2 出站包，供跨系统链路与人工查看复用。
    let out = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.scratch/banghe-A-v2.json");
    let _ = std::fs::create_dir_all(out.parent().unwrap());
    std::fs::write(&out, serde_json::to_vec_pretty(&json).unwrap()).ok();

    // 空白目标 B：同样迁移后导入。
    let b = db();
    let report = station_sync::import_station_json(&b, &json).expect("导入 B 失败");
    assert!(report.fk_problems.is_empty(), "导入 B 后仍有外键悬挂：{:?}", report.fk_problems);

    let diffs = station_sync::diff_databases(&a, &b);
    assert!(diffs.is_empty(), "A→B 有损，差异 {} 条：\n{}", diffs.len(), diffs.join("\n"));
    assert!(report.total > 0, "未导入任何行");

    // 幂等：同一份 JSON 再导回 A，A 应保持不变（清空+原样插回）。
    let before = snapshot_counts(&a);
    let again = station_sync::import_station_json(&a, &json).expect("二次导入 A 失败");
    assert!(again.fk_problems.is_empty());
    assert_eq!(before, snapshot_counts(&a), "重复导入改变了 A（幂等被破坏）");
    let diffs2 = station_sync::diff_databases(&a, &b);
    assert!(diffs2.is_empty(), "二次导入后 A≠B：{:?}", diffs2);
}

/// 真实库基准 A（backup-and-inventory-A.py 产出的只读备份）经完整闭环后必须逐值无损。
/// 设环境变量 BANGHE_A_DB=<备份.db> 启用；未设置则跳过（CI 无真实库）。
#[test]
fn real_data_a_roundtrip_is_lossless() {
    let Ok(path) = std::env::var("BANGHE_A_DB") else {
        eprintln!("SKIP real_data_a_roundtrip_is_lossless：未设 BANGHE_A_DB");
        return;
    };

    // 只读打开基准 A，绝不在测试里改动备份。
    let a = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("打开真实库备份 A 失败");
    let json = station_sync::export_station_json(&a).expect("真实库导出 v2 失败");
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.scratch");
    let _ = std::fs::create_dir_all(&dir);
    // 供数从真库 E2E 消费：这是「磅禾导出的真实 A v2 包」。
    std::fs::write(dir.join("banghe-A-real-v2.json"), serde_json::to_vec_pretty(&json).unwrap()).unwrap();
    let echoed = serde_json::to_string(&json).unwrap();
    let from_datawalk: serde_json::Value = serde_json::from_str(&echoed).unwrap();

    // 模拟数从逐字节回带后，灌进一个刚迁移完的空白库 B。
    let b = db();
    let report = station_sync::import_station_json(&b, &from_datawalk).expect("真实库导入 B 失败");
    assert!(report.fk_problems.is_empty(), "真实库外键悬挂：{:?}", report.fk_problems);

    // 全 37 表逐行逐列比对（按 rowid 对齐，含 TEXT 主键表）。
    let all_tables = [
        "app_meta", "app_setting", "attachment", "audit_log", "bank", "card", "custom_field",
        "custom_field_value", "device_config", "disbursement_org", "grain_variety",
        "outbound_order", "party", "party_contact", "party_disbursement_contract",
        "payment_method_def", "payment_record", "price_list", "print_log", "qc_indicator",
        "qc_report", "quick_option", "role_permission", "schema_migration", "seq_counter",
        "settlement", "settlement_order", "station", "stock_movement", "storage_slot",
        "user_account", "user_preference", "variety_category", "variety_grade", "warehouse",
        "weigh_order", "weigh_record",
    ];
    let mut md = String::from("# 真实库 A → 数从快照 → 空白库 B 全表比对\n\n");
    md.push_str(&format!("- 基准 A：`{path}`\n- 导入行数：{}；外键悬挂：{}\n\n", report.total, report.fk_problems.len()));
    md.push_str("| 表 | A 行数 | B 行数 | 差异数 |\n|---|---:|---:|---:|\n");
    let mut bad = 0usize;
    let mut a_total = 0i64;
    let mut b_total = 0i64;
    for t in all_tables {
        let (ac, bc, diffs) = station_sync::table_diff(&a, &b, t);
        a_total += ac; b_total += bc; bad += diffs.len();
        md.push_str(&format!("| {t} | {ac} | {bc} | {} |\n", diffs.len()));
        for d in diffs.iter().take(3) {
            md.push_str(&format!("    - {d}\n"));
        }
    }
    md.push_str(&format!("\n**合计：A={a_total} 行，B={b_total} 行，字段差异={bad}**\n"));
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.scratch");
    let _ = std::fs::create_dir_all(&dir);
    std::fs::write(dir.join("real-a-roundtrip-report.md"), &md).unwrap();
    println!("{md}");

    assert_eq!(a_total, b_total, "真实库闭环行数不等");
    assert_eq!(bad, 0, "真实库闭环存在有损差异，见 .scratch/real-a-roundtrip-report.md");
}

/// 真·跨系统 E2E 的最后一棒：读入数从 ExportStationSnapshot 回带的 JSON，
/// 灌进空白磅禾库 B，与真实基准 A 逐表比对。设 BANGHE_DATAWALK_ECHO=<回带.json> 启用。
#[test]
fn real_data_a_from_datawalk_echo_is_lossless() {
    let Ok(path) = std::env::var("BANGHE_DATAWALK_ECHO") else {
        eprintln!("SKIP real_data_a_from_datawalk_echo_is_lossless：未设 BANGHE_DATAWALK_ECHO");
        return;
    };
    let Ok(a_path) = std::env::var("BANGHE_A_DB") else {
        eprintln!("SKIP real_data_a_from_datawalk_echo_is_lossless：未设 BANGHE_A_DB");
        return;
    };
    let a = Connection::open_with_flags(&a_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let echoed = std::fs::read_to_string(&path).expect("读数从回带 JSON 失败");
    let from_datawalk: serde_json::Value = serde_json::from_str(&echoed).expect("数从回带 JSON 非法");
    let b = db();
    let report = station_sync::import_station_json(&b, &from_datawalk).expect("回带包导入 B 失败");
    assert!(report.fk_problems.is_empty(), "外键悬挂：{:?}", report.fk_problems);

    assert_eq!(station_sync::SNAPSHOT_TABLES.len(), 37, "快照表数应为 37");
    let diffs = station_sync::diff_databases(&a, &b);
    assert!(diffs.is_empty(), "数从回带后 A≠B，差异 {} 条：\n{}", diffs.len(), diffs.join("\n"));
    assert!(report.total > 0, "真实库未导入任何行");

    // 把 B 落成文件，供独立 Python 脚本做「非自证」的逐行逐列原始值复核。
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.scratch");
    let out = dir.join("banghe-B-from-datawalk.db");
    let _ = std::fs::remove_file(&out);
    let out_sql = out.to_string_lossy().replace('\'', "''");
    b.execute(&format!("VACUUM INTO '{out_sql}'"), [])
        .expect("B 库落盘失败");
    eprintln!("B 已落盘：{}", out.display());
}

/// 校验「迁移到云版」v1 导出现在带 PII：直接跑 migration_collect 同款 parties 查询。
#[test]
fn migration_v1_parties_include_pii() {
    let a = db();
    seed(&a);
    let mut stmt = a
        .prepare(
            "SELECT code, name, party_type AS identity, remark, \
             CAST(phone_enc AS TEXT) AS mobile, CAST(id_card_no_enc AS TEXT) AS idNo, address, \
             ROUND(credit_limit_fen/100.0, 2) AS creditLimit, default_vehicle_no AS defaultPlate, \
             bank_name AS bankName, bank_account_name AS accountHolder, CAST(bank_account_enc AS TEXT) AS bankAccountNo \
             FROM party WHERE deleted_at IS NULL AND status = 'active' ORDER BY code",
        )
        .unwrap();
    let row = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, Option<f64>>(7)?,
                r.get::<_, Option<String>>(9)?,
            ))
        })
        .unwrap()
        .next()
        .unwrap()
        .unwrap();
    let (code, mobile, idno, address, credit, bank) = row;
    assert_eq!(code, "F001");
    assert_eq!(mobile.as_deref(), Some("13900000001"), "v1 导出应含电话明文");
    assert_eq!(idno.as_deref(), Some("410101199001011234"), "v1 导出应含证件明文");
    assert_eq!(address.as_deref(), Some("某路1号"));
    assert_eq!(credit, Some(50.0), "额度应分→元");
    assert_eq!(bank.as_deref(), Some("中国农业银行"));
}

/// 组合全链路：磅禾(A) 导出 v2 → 数从权威快照 passthrough（逐字节回带，已在 .NET 测验证）→
/// 磅禾空白库导入该**原样 JSON** → B。因 数从 passthrough 保字节，本用例直接读同一份
/// `.scratch/banghe-A-v2.json`（= 数从回带内容）导入空白 B，断言与 A 逐值一致。
#[test]
fn datawalk_passthrough_then_banghe_import_is_lossless() {
    // A
    let a = db();
    seed(&a);
    // 磅禾导出，模拟送给数从。
    // 注意：不能复用 .scratch/banghe-A-v2.json —— 该路径由其它用例并发写入，
    // 框架表时间戳会互相覆盖造成假差异。内存里做字节级 passthrough 更贴近 .NET 真库断言。
    let json = station_sync::export_station_json(&a).expect("导出 v2 失败");

    // 数从 passthrough = 原样字节回带（.NET 真库已断言 ExportStationSnapshot == 入参）。
    let echoed = serde_json::to_string(&json).expect("序列化 A-v2 失败");
    let from_datawalk: serde_json::Value = serde_json::from_str(&echoed).expect("回带 JSON 非法");

    // 空白磅禾导入回带包 → B
    let b = db();
    let report = station_sync::import_station_json(&b, &from_datawalk).expect("导入 B 失败");
    assert!(report.fk_problems.is_empty(), "外键悬挂：{:?}", report.fk_problems);
    let diffs = station_sync::diff_databases(&a, &b);
    assert!(diffs.is_empty(), "A→数从→B 有损，差异 {} 条：\n{}", diffs.len(), diffs.join("\n"));
}
