//! 农户签约与粮款代发的行为守卫
//! （03 §9.37/§9.38/§9.16/§9.18；docs/design/briefs/农户签约与粮款代发-产品规划.md 的验收表）
//!
//! 这套用例钉的是**钱的方向**，一处松了就是要命的事：
//!  1. 签约有效期不重叠（每户同一时点至多一家），换签保留旧行——「当初凭什么算给他代发」必须翻得回；
//!  2. 指定组织**只进待付清单、不记支出**；未签约的农户当场结清一步都不多（不能被新功能拖慢收粮）；
//!  3. 一次组织汇款只有一个收款主体、一个账户、一种渠道，逐票合计必须等于实付，任何一票不过整批回滚；
//!  4. 部分付款之后锁定收款主体；重放同一请求不能记成两笔；
//!  5. 存量：旧「默认代收方式」只生成**待核对名单**，不自动签约、不新增流水、不动金额。

use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::disbursement::{
    batch_breakdown, designate, enable_org, effective_contract, list_active_orgs, list_orgs, org_batches, org_contracts, org_get, org_pending,
    party_contracts, reconcile_confirm, reconcile_pending, review_unbacked, save_contract, set_org_status, terminate_contract, update_org,
    ContractSaveInput, ContractTerminateInput, DesignateInput, OrgEnableInput, OrgStatusInput, OrgUpdateInput, ReconcileConfirmInput,
    ReconcileConfirmItem,
};
use banghe_lib::orders::{capture, create_order, save_party, settle, CaptureInput, CreateOrderInput, PartySaveInput, SettleInput};
use banghe_lib::settlements::{pay_batch, pay_org_batch, BatchPayInput, BatchPayLine, OrgPayInput};

fn db() -> Connection {
    let conn = in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本");
    conn.execute("UPDATE app_setting SET value_json = 'false' WHERE key = 'card_required_on_create'", [])
        .unwrap();
    conn
}

fn actor(id: i64, role: &str) -> AuthProfile {
    AuthProfile { id, username: format!("u{id}"), display_name: format!("测试{id}"), role: role.into(), must_change_pwd: false }
}

/// 0056：银行转账必须能解析到可用付款账户；测试里按需插一个启用的银行资金账户。
fn test_bank_account(conn: &Connection) -> Option<i64> {
    let _ = conn.execute(
        "INSERT OR IGNORE INTO fund_account (code, name, method_code, bank_account_type, bank_name, account_name, account_no_enc, account_tail, is_default, enabled, created_at, created_by)
         VALUES ('ZJTEST', '测试基本户', 'bank', 'basic', '中国农业银行', '测试粮站', X'00', '6852', 1, 1, '2026-01-01T00:00:00.000+08:00', 1)",
        [],
    );
    conn.query_row("SELECT id FROM fund_account WHERE code = 'ZJTEST'", [], |r| r.get(0)).ok()
}

/// user_account 外键要求真实行：站长=1（0002 种子），磅员/出纳另建。
fn ensure_users(conn: &Connection) {
    for (u, role) in [("w2", "weigher"), ("cash", "cashier"), ("reg", "registrar")] {
        conn.execute(
            "INSERT INTO user_account (username, display_name, password_hash, role, is_active, created_at)
             VALUES (?1, ?1, '!x', ?2, 1, '2026-01-01T00:00:00.000+08:00')",
            params![u, role],
        )
        .unwrap();
    }
}

fn party(conn: &Connection, name: &str, id_card: &str, ptype: &str, bank_account: Option<&str>) -> i64 {
    save_party(
        conn,
        &actor(1, "station_master"),
        PartySaveInput {
            id: None,
            name: Some(name.into()),
            party_type: Some(ptype.into()),
            id_card_no: Some(id_card.into()),
            phone: None,
            address: None,
            bank_name: Some("中国农业银行西华县支行".into()),
            bank_account: bank_account.map(str::to_string),
            bank_account_name: Some(name.into()),
            default_agency_method_code: None,
            credit_limit_fen: None,
            default_warehouse_id: None,
            default_vehicle_no: None,
            last_tare_01kg: None,
            remark: None,
            id_card_verified: None,
            status: None,
            custom_values: None,
            operator_id: None,
        },
    )
    .expect("建档应成功")
    .id
}

fn wheat(conn: &Connection) -> i64 {
    conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap()
}

/// 一家启用中的代发组织（默认带银行账号，账户尾号 3826）。
fn org(conn: &Connection, name: &str, id_card: &str, account: &str) -> i64 {
    let id = party(conn, name, id_card, "village_collective", Some(account));
    enable_org(
        conn,
        &actor(1, "station_master"),
        OrgEnableInput { party_id: id, township: Some("西华街道".into()), village: Some(name.into()), remark: None },
    )
    .expect("启用代发资格应成功");
    id
}

fn sign(conn: &Connection, farmer: i64, org_id: i64, effective: &str, expiry: Option<&str>) -> Result<i64, String> {
    save_contract(
        conn,
        &actor(5, "registrar"),
        ContractSaveInput {
            farmer_party_id: farmer,
            org_party_id: org_id,
            effective_date: effective.into(),
            expiry_date: expiry.map(str::to_string),
            agreement_no: None,
            remark: None,
            replace: false,
        },
    )
    .map(|c| c.id)
}

/// 走完 制单 → 毛重 → 皮重 → 结算，返回结算单号。
/// 净重恒 100000（0.1kg = 10 t），单价按目标金额倒推，于是**应付正好 = `payable_fen`**。
fn settle_ticket(conn: &Connection, farmer: i64, payable_fen: i64, pay_now: bool, payee_choice: Option<&str>) -> String {
    let variety = wheat(conn);
    let price = payable_fen / 10;
    // 刷皮重要有单价（回皮核对闸），所以先给这一单落一条挂牌价：单价按目标应付倒推
    // （净重恒 10 t），于是结算金额正好等于 `payable_fen`。**只插不删**——旧行可能被
    // 已生成的磅单按 price_list_id 引用，删它会撞外键；取价按 effective_from DESC, id DESC，
    // 新插这条自然赢。
    conn.execute(
        "INSERT INTO price_list (variety_id, grade, price_fen_per_ton, effective_from, effective_to, basis, made_by, created_at, created_by)
         VALUES (?1, '一等', ?2, '2020-01-01', '9999-12-31', '测试定价', 1, '2026-01-01T00:00:00.000+08:00', 1)",
        params![variety, price],
    )
    .unwrap();
    let no = create_order(
        conn,
        &actor(1, "weigher"),
        CreateOrderInput { fees: None,
            party_id: farmer,
            variety_id: Some(variety),
            vehicle_no: Some("豫A12345".into()),
            warehouse_id: None,
            slot_id: None,
            remark: None,
            card_no: None,
            allow_no_card: false,
            registered_by: None,
            weight_source: "scale".into(),
            custom_values: None,
        },
    )
    .expect("制单应成功")
    .order_no;
    for (wt, w) in [("gross", 200000i64), ("tare", 100000)] {
        capture(
            conn,
            &actor(2, "weigher"),
            CaptureInput {
                order_no: no.clone(),
                weigh_type: wt.into(),
                weight_01kg: w,
                source: "scale".into(),
                operator_id: None,
                raw_frame: None,
                has_photo: Some(false),
                tare_override: None,
                tare_warning: None,
                frames: Vec::new(),
                tare_confirmed: Some("photo_matched".into()),
            },
        )
        .unwrap()
        .expect("单应存在");
    }
    let r = settle(
        conn,
        &actor(4, "cashier"),
        SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,
            order_no: no,
            price_fen_per_ton: price,
            package_deduct_01kg: 0,
            moisture_deduct_01kg: 0,
            impurity_deduct_01kg: 0,
            other_deduct_01kg: 0,
            deduction_fee_fen: 0,
            pay_now,
            paid_amount_fen: None,
            payment_method: "cash".into(),
            settler_id: None,
            price_list_id: None,
            price_override_reason: None,
            party_signed: Some(true),
            grade: None,
            payee_choice: payee_choice.map(str::to_string),
        },
    )
    .expect("结算应成功")
    .expect("单应存在");
    r.settlement.settle_no
}

fn pay_org(conn: &Connection, org_id: i64, lines: &[(&str, i64)], total_fen: i64, method: &str, trade_no: &str) -> Result<String, String> {
    pay_org_batch(
        conn,
        &actor(4, "cashier"),
        OrgPayInput { payee_account_id: None, payer_account_id: if method == "bank" { test_bank_account(conn) } else { None }, expected_account_tail: None,
            confirm_terminated: false, org_party_id: org_id,
            lines: lines.iter().map(|(no, fen)| BatchPayLine { settle_no: no.to_string(), amount_fen: *fen }).collect(),
            method: method.into(),
            total_fen,
            trade_no: Some(trade_no.into()),
            operator_id: None,
            remark: None,
        },
    )
    .map(|r| r.batch_no)
}

fn settle_row(conn: &Connection, settle_no: &str) -> banghe_lib::orders::Settlement {
    banghe_lib::settlements::settlement_detail(conn, settle_no)
        .expect("读取应成功")
        .expect("结算单应存在")
        .settlement
}

/// 该结算单覆盖的付款流水（逐票分摊后每条一行）。
fn pay_rows(conn: &Connection, settle_no: &str) -> Vec<(String, i64, Option<i64>, Option<String>)> {
    banghe_lib::settlements::settlement_detail(conn, settle_no)
        .unwrap()
        .unwrap()
        .payments
        .into_iter()
        .map(|p| (p.method, p.amount_fen, p.payee_party_id, p.payee_purpose))
        .collect()
}

// ==================================================================== 签约

/// 验收 1：未签约农户照常售粮结清；签约后同期再签第二家必须被拒，换签保留旧行。
#[test]
fn unsigned_farmer_pays_on_the_spot_and_overlap_is_refused() {
    let conn = db();
    ensure_users(&conn);
    let farmer = party(&conn, "张三", "341204199301272113", "farmer", Some("6220001"));
    let a = org(&conn, "三桥村集体经济组织", "91410000A", "6220003826");
    let b = org(&conn, "二道村集体经济组织", "91410000B", "6220009999");

    // 没签约：当场结清一步都不多，归属写"付给本人"
    let no = settle_ticket(&conn, farmer, 300_000, true, None);
    let s = settle_row(&conn, &no);
    assert_eq!(s.payee_choice, "self", "未签约当场付款的归属应是本人，实际：{}", s.payee_choice);
    assert_eq!(s.paid_fen, 300_000);

    // 签甲（长期），再同期签乙 → 拒绝，且库里不该有乙那份
    sign(&conn, farmer, a, "2026-01-01", None).expect("首签应成功");
    let e = sign(&conn, farmer, b, "2026-06-01", None).unwrap_err();
    assert!(e.contains("三桥村") && e.contains("换签"), "要说出被谁占到什么时候，实际：{e}");
    assert_eq!(party_contracts(&conn, farmer).unwrap().len(), 1, "被拒的签约不该落库");

    // 换签：旧约保留并终止，新约在册 —— 历史两行都在
    let replaced = save_contract(
        &conn,
        &actor(5, "registrar"),
        ContractSaveInput {
            farmer_party_id: farmer,
            org_party_id: b,
            effective_date: "2026-06-01".into(),
            expiry_date: None,
            agreement_no: Some("XY-2026-02".into()),
            remark: None,
            replace: true,
        },
    )
    .expect("换签应成功");
    let all = party_contracts(&conn, farmer).unwrap();
    assert_eq!(all.len(), 2, "换签必须保留旧行");
    assert_eq!(all.iter().filter(|c| c.status == "terminated").count(), 1, "旧约应被终止而非删除");
    assert!(all.iter().find(|c| c.status == "terminated").unwrap().terminate_reason.as_deref().unwrap_or("").contains("二道村"));
    assert_eq!(effective_contract(&conn, farmer, &banghe_lib::disbursement::today_str()).unwrap().unwrap().id, replaced.id);
}

/// 验收 5：甲换签为乙，同时存在「未指定 / 已指定甲 / 已付甲」三类单——
/// 未指定单改推荐乙，原指定甲的单不许被自动改判，历史已付款保持甲。
#[test]
fn resignation_recommends_new_org_but_never_moves_existing_tickets() {
    let conn = db();
    ensure_users(&conn);
    let farmer = party(&conn, "王五", "341204199301272133", "farmer", None);
    let a = org(&conn, "甲村集体经济组织", "91410000C", "6220001111");
    let b = org(&conn, "乙村集体经济组织", "91410000D", "6220002222");
    sign(&conn, farmer, a, "2020-01-01", None).unwrap();

    // ① 未指定（结算时明确选了"付款时再定"）
    let unset = settle_ticket(&conn, farmer, 300_000, false, Some("unset"));
    assert_eq!(settle_row(&conn, &unset).payee_party_id, None, "选了付款时再定就不该指定");
    // ② 已指定甲 + ③ 已付甲一部分
    let designated = settle_ticket(&conn, farmer, 400_000, false, Some("org"));
    assert_eq!(settle_row(&conn, &designated).payee_party_id, Some(a), "本单明确选了由签约组织代发");
    pay_org(&conn, a, &[(&designated, 200_000)], 200_000, "bank", "SN-1").expect("部分付款应登记");

    // 换签到乙（旧约保留并终止）
    save_contract(
        &conn,
        &actor(1, "station_master"),
        ContractSaveInput { farmer_party_id: farmer, org_party_id: b, effective_date: "2020-01-01".into(), expiry_date: None, agreement_no: None, remark: None, replace: true },
    )
    .expect("换签应成功");
    let hist = party_contracts(&conn, farmer).unwrap();
    assert_eq!(hist.iter().filter(|c| c.status == "terminated" && c.org_party_id == a).count(), 1, "旧约保留为历史");
    assert_eq!(effective_contract(&conn, farmer, &banghe_lib::disbursement::today_str()).unwrap().unwrap().org_party_id, b);

    // 换签之后新结算的单推荐乙
    let fresh = settle_ticket(&conn, farmer, 500_000, false, Some("org"));
    let s = settle_row(&conn, &fresh);
    assert_eq!((s.payee_choice.as_str(), s.payee_party_id), ("org", Some(b)), "换签后新单推荐乙");

    // 原指定甲的单：主体不许被换签改动，余款仍只能付给甲；付给乙被整笔拒绝
    let s = settle_row(&conn, &designated);
    assert_eq!((s.payee_party_id, s.payee_choice.as_str()), (Some(a), "org"), "换签不改判已指定单");
    let e = pay_org(&conn, b, &[(&designated, 200_000)], 200_000, "bank", "SN-2").unwrap_err();
    assert!(e.contains(&designated) && e.contains("甲村"), "尾款不许改付别家：{e}");
    // 它也不该出现在乙的待付里，而是出现在甲的
    assert!(org_pending(&conn, b).unwrap().designated.iter().all(|r| r.settle_no != designated));
    assert!(org_pending(&conn, a).unwrap().designated.iter().any(|r| r.settle_no == designated), "已指定甲的单留在甲的待付清单");

    // 已付甲的历史流水按实际收款方归甲，不因换签搬家
    assert_eq!(org_batches(&conn, a, None, None).unwrap().iter().map(|r| r.total_fen).sum::<i64>(), 200_000);
    assert!(org_batches(&conn, b, None, None).unwrap().is_empty(), "乙名下不该凭空出现付款");

    // 未指定那张：换签后被乙推荐（进乙的待确认，不计入任何组织待付）
    let view = org_pending(&conn, b).unwrap();
    assert!(view.suggest.iter().any(|r| r.settle_no == unset), "未指定单改推荐新的签约方");
    assert_eq!(view.org.pending_fen, 500_000, "待确认不计入组织待付，只有已指定乙的那张算");
}

// ==================================================================== 一笔钱怎样记

/// 规划文档开篇那张表，逐行核：三张单共 12,000 元 → 登记 10,000 元分摊给张三 8,000、
/// 李四 2,000 → 粮站尚欠 2,000、已付组织 10,000；重放同一请求只计一次。
#[test]
fn doc_case_twelve_thousand_with_a_ten_thousand_transfer() {
    let conn = db();
    ensure_users(&conn);
    let org_id = org(&conn, "三桥村集体经济组织", "91410000A", "6220000000003826");
    let zhang = party(&conn, "张三", "341204199301272113", "farmer", None);
    let li = party(&conn, "李四", "341204199301272114", "farmer", None);
    sign(&conn, zhang, org_id, "2026-01-01", None).unwrap();
    sign(&conn, li, org_id, "2026-01-01", None).unwrap();

    let z1 = settle_ticket(&conn, zhang, 300_000, false, Some("org"));
    let z2 = settle_ticket(&conn, zhang, 500_000, false, Some("org"));
    let l1 = settle_ticket(&conn, li, 400_000, false, Some("org"));

    // 确认签约、结算并指定收款方：欠 12,000，已付 0，无发放记录
    let view = org_pending(&conn, org_id).unwrap();
    assert_eq!(view.org.pending_fen, 1_200_000, "粮站尚欠应为 12,000 元");
    assert_eq!(view.org.pending_count, 3);
    assert_eq!(view.org.paid_fen, 0);
    assert_eq!(view.designated.len(), 3);
    assert!(view.suggest.is_empty(), "三张单都在结算时指定了组织，不该再有待确认");
    for no in [&z1, &z2, &l1] {
        assert!(pay_rows(&conn, no).is_empty(), "指定组织只进待付清单，不记支出");
    }

    // 出纳实际转账后登记一笔，分摊给张三 8,000、李四 2,000
    let batch = pay_org(&conn, org_id, &[(&z1, 300_000), (&z2, 500_000), (&l1, 200_000)], 1_000_000, "bank", "SN-2026001").expect("登记代发付款应成功");

    let view = org_pending(&conn, org_id).unwrap();
    assert_eq!(view.org.pending_fen, 200_000, "尚欠 2,000 元");
    assert_eq!(view.org.paid_fen, 1_000_000, "已付组织 10,000 元");
    assert_eq!(settle_row(&conn, &l1).paid_fen, 200_000, "李四那张按本次分摊计已付");
    assert_eq!(settle_row(&conn, &l1).payment_status, "partial");
    // 农户侧余额：张三两单清，李四尚欠 2,000
    assert_eq!(settle_row(&conn, &z1).payment_status, "paid");
    assert_eq!(settle_row(&conn, &z2).payment_status, "paid");

    // 分户清单：三行、合计 10,000、每户剩余看得清、收款方是组织不是农户
    let list = batch_breakdown(&conn, &batch, true).unwrap();
    assert_eq!(list.len(), 3);
    assert_eq!(list.iter().map(|r| r.amount_fen).sum::<i64>(), 1_000_000);
    assert_eq!(list.iter().map(|r| r.party_name.clone()).collect::<std::collections::BTreeSet<_>>().len(), 2, "两户");
    assert!(list.iter().all(|r| r.payee_name == "三桥村集体经济组织"), "清单要写明实际收款方是组织");
    assert!(list.iter().any(|r| r.settle_no == l1 && r.remaining_fen == 200_000), "李四该单剩余 2,000");
    assert!(list.iter().all(|r| !r.party_name.contains('*')), "清单不该把掩码当名字印出去");

    // 重放同一请求：票已付清/余额已变小，金额对不上即整笔拒绝，已计的 10,000 一字不动
    let e = pay_org(&conn, org_id, &[(&z1, 300_000), (&z2, 500_000), (&l1, 200_000)], 1_000_000, "bank", "SN-2026001").unwrap_err();
    assert!(e.contains("查无此单") || e.contains("超出未付余额") || e.contains("已登记过"), "重放要被人话拦住，实际：{e}");
    let view = org_pending(&conn, org_id).unwrap();
    assert_eq!(view.org.paid_fen, 1_000_000, "重放不能记成两笔");
    assert_eq!(view.org.pending_fen, 200_000);

    // 余款 2,000 只能付给同一主体：李四那张已付过，锁主体
    let e = pay_org(&conn, org_id, &[(&l1, 200_000)], 200_000, "cash", "").expect("余款付给同一组织应放行");
    assert!(!e.is_empty());
    assert_eq!(org_pending(&conn, org_id).unwrap().org.pending_fen, 0, "结清");
}

/// 验收 4：汇总里混进别的组织 / 已明确付本人的 / 已被另一窗口付清的单 → 整笔拒绝，
/// 提示点名到具体票号，其他票余额与流水一律不变（任何一票失败整笔回滚）。
#[test]
fn mixed_batch_is_rejected_wholly_and_names_the_ticket() {
    let conn = db();
    ensure_users(&conn);
    let a = org(&conn, "三桥村集体经济组织", "91410000A", "6220003826");
    let b = org(&conn, "二道村集体经济组织", "91410000B", "6220009999");
    let zhang = party(&conn, "张三", "341204199301272113", "farmer", None);
    let li = party(&conn, "李四", "341204199301272114", "farmer", None);
    sign(&conn, zhang, a, "2026-01-01", None).unwrap();
    sign(&conn, li, a, "2026-01-01", None).unwrap();
    let z = settle_ticket(&conn, zhang, 300_000, false, Some("org"));
    let l = settle_ticket(&conn, li, 400_000, false, Some("org"));
    // 另一家组织的一张单
    let outsider = {
        let other = party(&conn, "邻村户", "341204199301272199", "farmer", None);
        sign(&conn, other, b, "2026-01-01", None).unwrap();
        settle_ticket(&conn, other, 500_000, false, Some("org"))
    };

    // ① 夹带别的组织
    let e = pay_org(&conn, a, &[(&z, 300_000), (&outsider, 500_000)], 800_000, "bank", "SN-X1").unwrap_err();
    assert!(e.contains(&outsider) && e.contains("二道村"), "要点名具体票号与冲突组织，实际：{e}");

    // ② 合计与逐票不一致
    let e = pay_org(&conn, a, &[(&z, 300_000), (&l, 400_000)], 690_000, "bank", "SN-X2").unwrap_err();
    assert!(e.contains("合计"), "明细合计必须等于本次实付，实际：{e}");

    // ③ 超出该单尚欠
    let e = pay_org(&conn, a, &[(&z, 300_001), (&l, 400_000)], 700_001, "bank", "SN-X3").unwrap_err();
    assert!(e.contains(&z) && e.contains("超出"), "超额要点名到票，实际：{e}");

    // ④ 银行转账不填流水号
    let e = pay_org_batch(
        &conn,
        &actor(4, "cashier"),
        OrgPayInput { payee_account_id: None, payer_account_id: test_bank_account(&conn), expected_account_tail: None,
            confirm_terminated: false, org_party_id: a,
            lines: vec![BatchPayLine { settle_no: z.clone(), amount_fen: 300_000 }],
            method: "bank".into(),
            total_fen: 300_000,
            trade_no: None,
            operator_id: None,
            remark: None,
        },
    )
    .unwrap_err();
    assert!(e.contains("流水号"), "收款方是组织也不能免填流水号，实际：{e}");

    // ⑤ 借用旧「代收方式」码当渠道
    let e = pay_org(&conn, a, &[(&z, 300_000)], 300_000, "agency_fake", "SN-X4").unwrap_err();
    assert!(e.contains("不是可用的实际渠道"), "代收单位不是支付方式，实际：{e}");

    // 上面每一次失败都整笔回滚：两张票余额与流水分毫未动
    for no in [&z, &l, &outsider] {
        assert_eq!(settle_row(&conn, no).paid_fen, 0, "任何一票不过，别票也不该被写库：{no}");
        assert!(pay_rows(&conn, no).is_empty());
    }

    // ⑥ 已被另一窗口付清的单：先正常付掉 z，再拿同一张单二次提交 → 拒绝且不影响 l
    pay_org(&conn, a, &[(&z, 300_000)], 300_000, "bank", "SN-OK").unwrap();
    let e = pay_org(&conn, a, &[(&z, 300_000), (&l, 400_000)], 700_000, "bank", "SN-AGAIN").unwrap_err();
    assert!(e.contains("查无此单") || e.contains("超出"), "实际：{e}");
    assert_eq!(settle_row(&conn, &l).paid_fen, 0, "被拒的那一批里，未参与的票余额不变");
}

/// 验收 2：同一单位既自己售粮、又给别人代发——两个用途分别统计，组织付款不改农户售粮量。
#[test]
fn self_sales_and_agency_are_counted_separately() {
    let conn = db();
    ensure_users(&conn);
    let org_id = org(&conn, "三桥村集体经济组织", "91410000A", "6220003826");
    let farmer = party(&conn, "张三", "341204199301272113", "farmer", None);
    sign(&conn, farmer, org_id, "2026-01-01", None).unwrap();

    // 组织自己卖粮 6,000 元（它本人没签约 → 归属待确认，付款时再定）
    let own = settle_ticket(&conn, org_id, 600_000, false, None);
    // 替农户代发 5,000 元（本单明确选了由签约组织代发）
    let agency = settle_ticket(&conn, farmer, 500_000, false, Some("org"));

    let row = org_get(&conn, org_id, None, None).unwrap().unwrap();
    assert_eq!(row.own_unpaid_fen, 600_000, "自营未清 6,000");
    assert_eq!(row.pending_fen, 500_000, "受托代付未清 5,000");
    assert_eq!(row.pending_count, 1, "受托只数已指定本组织的单");

    // 付掉代发的 5,000：组织自己的售粮量与欠款都不该跟着动
    let net_before: i64 = conn
        .query_row("SELECT COALESCE(SUM(net_weight_01kg),0) FROM weigh_order WHERE party_id = ?1 AND status <> 'voided'", params![org_id], |r| r.get(0))
        .unwrap();
    pay_org(&conn, org_id, &[(&agency, 500_000)], 500_000, "bank", "SN-SELF").unwrap();
    let row = org_get(&conn, org_id, None, None).unwrap().unwrap();
    assert_eq!((row.pending_fen, row.own_unpaid_fen, row.paid_fen), (0, 600_000, 500_000), "两段账各记各的");
    let net_after: i64 = conn
        .query_row("SELECT COALESCE(SUM(net_weight_01kg),0) FROM weigh_order WHERE party_id = ?1 AND status <> 'voided'", params![org_id], |r| r.get(0))
        .unwrap();
    assert_eq!(net_before, net_after, "组织付款不改农户售粮量");
    assert_eq!(settle_row(&conn, &own).paid_fen, 0, "自营那单没被动过");

    // 「按人付款」那条路不许夹带已指定组织的单
    let e = pay_batch(
        &conn,
        &actor(4, "cashier"),
        BatchPayInput { payee_account_id: None, payer_account_id: None, lines: vec![BatchPayLine { settle_no: agency.clone(), amount_fen: 1 }],
            method: "cash".into(),
            trade_no: None,
            operator_id: None,
        },
    )
    .unwrap_err();
    assert!(e.contains("代发"), "实际：{e}");
}

// ==================================================================== 存量升级

/// 验收 6：旧「默认代收方式」+ 同名自定义字段 → 只出待核对名单，无自动签约、无新增流水、金额不变。
#[test]
fn legacy_default_agency_becomes_a_review_list_not_a_contract() {
    let conn = db();
    ensure_users(&conn);
    let subject = party(&conn, "旧代收主体", "91410000E", "village_collective", Some("6220007777"));
    // 直接落一条旧式代收方式（与 0047/0051 的建法同形），并把农户默认指向它
    conn.execute(
        "INSERT INTO payment_method_def (code, name, kind, through_party_id, is_system, is_active, sort, created_at, created_by)
         VALUES ('agency_old', '旧代收·三桥村', 'agency', ?1, 0, 1, 90, '2026-01-01T00:00:00.000+08:00', 1)",
        params![subject],
    )
    .unwrap();
    let farmer = party(&conn, "老客户", "341204199301272121", "farmer", None);
    conn.execute("UPDATE party SET default_agency_method_code = 'agency_old' WHERE id = ?1", params![farmer]).unwrap();
    // 同名自定义字段（"所属村集体经济组织"）填成同样的文字，**不能**因此被当成就签了约
    conn.execute(
        "INSERT INTO custom_field (entity, label, data_type, scope_values, required, sort_order, is_active, created_at, created_by)
         VALUES ('party', '所属村集体经济组织', 'text', '[]', 0, 10, 1, '2026-01-01T00:00:00.000+08:00', 1)",
        [],
    )
    .unwrap();
    let fid = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO custom_field_value (entity, entity_id, field_id, value_text, updated_at) VALUES ('party', ?1, ?2, '旧代收主体', '2026-01-01T00:00:00.000+08:00')",
        params![farmer, fid],
    )
    .unwrap();

    // 0052 在**升级那一刻**把旧代收主体启用成组织（本用例是升级之后新插的方式行，
    // 所以资格得由站长在页面上启用一次）；无论哪种来路，都**不得**自动生成签约。
    enable_org(&conn, &actor(1, "station_master"), OrgEnableInput { party_id: subject, township: None, village: None, remark: None }).unwrap();
    let listed = list_orgs(&conn, "", None, None, Some("all"), None, None).unwrap();
    assert!(listed.iter().any(|o| o.party_id == subject), "旧代收主体应出现在组织列表（待核对）");
    assert_eq!(org_contracts(&conn, subject, false).unwrap().len(), 0, "升级不得自动签约");
    let review = reconcile_pending(&conn).unwrap();
    assert_eq!(review.len(), 1, "待核对名单按旧默认代收码给出");
    assert_eq!((review[0].party_id, review[0].org_party_id), (farmer, subject));

    // 结算：沿用旧口径归到该主体，但**缺签约依据**，进复核名单
    let no = settle_ticket(&conn, farmer, 250_000, false, None);
    let s = settle_row(&conn, &no);
    assert_eq!((s.payee_choice.as_str(), s.payee_party_id, s.contract_id), ("org", Some(subject), None));
    assert_eq!(s.agency_method_code.as_deref(), Some("agency_old"), "旧单仍带旧方式码，历史凭证照旧可印");
    assert_eq!(review_unbacked(&conn).unwrap().iter().filter(|r| r.settle_no == no).count(), 1);
    assert_eq!(pay_rows(&conn, &no).len(), 0, "升级与结算都不得新增流水");
    let payables: i64 = conn.query_row("SELECT COALESCE(SUM(payable_fen - paid_fen),0) FROM settlement WHERE status='normal'", [], |r| r.get(0)).unwrap();
    assert_eq!(payables, 250_000, "升级前后账款一致");

    // 批量确认签约：冲突/无档跳过并回报，确认后待核对清空，金额与流水一字不动
    let other = party(&conn, "无旧码的户", "341204199301272122", "farmer", None);
    let res = reconcile_confirm(
        &conn,
        &actor(5, "registrar"),
        ReconcileConfirmInput {
            items: vec![
                ReconcileConfirmItem { farmer_party_id: farmer, org_party_id: subject, effective_date: "2026-01-01".into() },
                ReconcileConfirmItem { farmer_party_id: farmer, org_party_id: subject, effective_date: "2026-01-01".into() },
                ReconcileConfirmItem { farmer_party_id: other, org_party_id: 999_999, effective_date: "2026-01-01".into() },
            ],
        },
    )
    .unwrap();
    assert_eq!(res.created, 1, "同一户重复提交只成一份，另一条按冲突跳过");
    assert_eq!(res.skipped.len(), 2, "跳过项要逐条回原因：{:?}", res.skipped.iter().map(|s| &s.reason).collect::<Vec<_>>());
    assert!(reconcile_pending(&conn).unwrap().is_empty(), "确认后不该还挂在待核对里");
    assert_eq!(payables, conn.query_row::<i64, _, _>("SELECT COALESCE(SUM(payable_fen - paid_fen),0) FROM settlement WHERE status='normal'", [], |r| r.get(0)).unwrap());
    assert_eq!(conn.query_row::<i64, _, _>("SELECT COUNT(*) FROM payment_record", [], |r| r.get(0)).unwrap(), 0);
}

/// 停用闸：还有有效签约与未清单据时不许一键停用，强制停必须有理由。
#[test]
fn disabling_an_org_requires_handling_the_open_items_first() {
    let conn = db();
    ensure_users(&conn);
    let org_id = org(&conn, "三桥村集体经济组织", "91410000A", "6220003826");
    let farmer = party(&conn, "张三", "341204199301272113", "farmer", None);
    sign(&conn, farmer, org_id, "2026-01-01", None).unwrap();
    let no = settle_ticket(&conn, farmer, 300_000, false, Some("org"));

    let e = set_org_status(&conn, &actor(1, "station_master"), OrgStatusInput { party_id: org_id, status: "disabled".into(), force: false, reason: None }).unwrap_err();
    assert!(e.contains("1 户") && e.contains("1 张") && e.contains("3000.00"), "要摆出未清明细：{e}");

    // 缺依据的旧单不算该组织的在册签约户数：先看统计口径
    assert_eq!(org_get(&conn, org_id, None, None).unwrap().unwrap().contract_count, 1);

    let e = set_org_status(&conn, &actor(1, "station_master"), OrgStatusInput { party_id: org_id, status: "disabled".into(), force: true, reason: None }).unwrap_err();
    assert!(e.contains("原因"), "强制停用必须填依据：{e}");
    set_org_status(&conn, &actor(1, "station_master"), OrgStatusInput { party_id: org_id, status: "disabled".into(), force: true, reason: Some("整体改签到镇里".into()) }).unwrap();
    assert_eq!(list_active_orgs(&conn).unwrap().iter().filter(|o| o.party_id == org_id).count(), 0, "停用后不再出现在可指定列表");

    // 停用之后：待付清单还能查（未清款要有处处理），但登记付款被拦
    assert_eq!(org_pending(&conn, org_id).unwrap().designated.len(), 1);
    let e = pay_org(&conn, org_id, &[(&no, 300_000)], 300_000, "cash", "").unwrap_err();
    assert!(e.contains("停用"), "实际：{e}");

    // 重新启用后能正常收尾
    set_org_status(&conn, &actor(1, "station_master"), OrgStatusInput { party_id: org_id, status: "active".into(), force: false, reason: None }).unwrap();
    pay_org(&conn, org_id, &[(&no, 300_000)], 300_000, "cash", "").unwrap();
    assert_eq!(settle_row(&conn, &no).payment_status, "paid");
}

/// 未指定单在付款页直接选签约组织；付款后主体锁定，改付要走受控冲销——这里拦下。
#[test]
fn unset_ticket_is_designated_at_payment_then_locked() {
    let conn = db();
    ensure_users(&conn);
    let a = org(&conn, "三桥村集体经济组织", "91410000A", "6220003826");
    let farmer = party(&conn, "张三", "341204199301272113", "farmer", None);
    let cid = sign(&conn, farmer, a, "2026-01-01", None).unwrap();

    // 「付款时再定」：结算时不指定
    let no = settle_ticket(&conn, farmer, 400_000, false, Some("unset"));
    let s = settle_row(&conn, &no);
    assert_eq!((s.payee_choice.as_str(), s.payee_party_id), ("unset", None));
    assert_eq!(s.payee_name, "张三", "未指定时收款人仍显示售粮人");

    // 它出现在组织的「待确认」里，但不计入组织待付
    let view = org_pending(&conn, a).unwrap();
    assert_eq!(view.org.pending_fen, 0, "推荐但未指定的单独列为待确认，不计入任何组织待付");
    assert_eq!(view.suggest.iter().map(|r| r.settle_no.clone()).collect::<Vec<_>>(), vec![no.clone()]);

    // 按组织登记：未指定单在这里顺带指定，并挂上签约依据
    pay_org(&conn, a, &[(&no, 150_000)], 150_000, "cash", "").unwrap();
    let s = settle_row(&conn, &no);
    assert_eq!((s.payee_choice.as_str(), s.payee_party_id, s.contract_id), ("org", Some(a), Some(cid)));
    assert_eq!(s.payee_name, "三桥村集体经济组织", "单据上的收款人快照改成组织");
    assert_eq!(pay_rows(&conn, &no)[0].3.as_deref(), Some("agency"), "流水用途＝代付粮款");
    assert_eq!(pay_rows(&conn, &no)[0].2, Some(a), "流水的实际收款主体＝组织");

    // 部分付款之后锁主体：改付本人 / 改付别家都被拒
    let e = designate(&conn, &actor(4, "cashier"), DesignateInput { settle_no: no.clone(), payee_choice: "self".into(), org_party_id: None, reason: Some("付错了".into()) }).unwrap_err();
    assert!(e.contains("锁定") && e.contains("冲销"), "实际：{e}");
    let b = org(&conn, "二道村集体经济组织", "91410000B", "6220009999");
    let e = pay_org(&conn, b, &[(&no, 250_000)], 250_000, "cash", "").unwrap_err();
    assert!(e.contains(&no) && e.contains("三桥村"), "不能把尾款改付别家：{e}");
    // 补齐余款仍归甲
    pay_org(&conn, a, &[(&no, 250_000)], 250_000, "cash", "").unwrap();
    assert_eq!(settle_row(&conn, &no).payment_status, "paid");

    // 解约要填原因；解约不改已指定的单
    let e = terminate_contract(&conn, &actor(1, "station_master"), ContractTerminateInput { id: cid, reason: "  ".into() }).unwrap_err();
    assert!(e.contains("原因"), "实际：{e}");
    terminate_contract(&conn, &actor(1, "station_master"), ContractTerminateInput { id: cid, reason: "农户要求自领".into() }).unwrap();
    assert_eq!(settle_row(&conn, &no).payee_party_id, Some(a), "历史单据保持原主体");
    assert!(effective_contract(&conn, farmer, &banghe_lib::disbursement::today_str()).unwrap().is_none());

    // 组织简表带账户尾号，付款页据此确认打款账户
    let opt = list_active_orgs(&conn).unwrap().into_iter().find(|o| o.party_id == a).unwrap();
    assert_eq!(opt.account_tail.as_deref(), Some("3826"));
}

/// 改资格行不动档案：地区与备注可改，账户始终只在档案那一处维护。
#[test]
fn org_edit_touches_qualification_not_the_party_account() {
    let conn = db();
    ensure_users(&conn);
    let org_id = org(&conn, "三桥村集体经济组织", "91410000A", "6220003826");
    update_org(
        &conn,
        &actor(1, "station_master"),
        OrgUpdateInput { party_id: org_id, township: Some("  皮营街道  ".into()), village: None, remark: Some("镇级统代".into()) },
    )
    .unwrap();
    let row = org_get(&conn, org_id, None, None).unwrap().unwrap();
    assert_eq!((row.township.as_deref(), row.village.as_deref()), (Some("皮营街道"), None), "去空白、留空即清空");
    assert_eq!(row.account_tail.as_deref(), Some("3826"), "改资格不动档案账号");
    let e = update_org(&conn, &actor(1, "station_master"), OrgUpdateInput { party_id: party(&conn, "没资格的户", "341204199301272144", "farmer", None), township: None, village: None, remark: None }).unwrap_err();
    assert!(e.contains("未启用"), "实际：{e}");
    let listed = list_orgs(&conn, "皮营", None, None, None, None, None).unwrap();
    assert_eq!(listed.len(), 1, "关键字要能按乡镇认人");
}

/// 验收 6 的**升级半边**：把库停在 0051（现场那台机就是升级前的样子），播一批旧代收数据，
/// 再补跑 0052/0053。要求：生成待核对名单、无自动签约、无新增流水、升级前后账款一字不差。
/// 这条测的是真升级路径（不是新建库），撞的是「存量默认代收码 + 三种钱的状态」。
#[test]
fn upgrade_from_legacy_db_backfills_attribution_without_touching_money() {
    use banghe_lib::db::migrate::apply_with;
    use banghe_lib::db::setup_pragmas_memory;

    let cut = MIGRATIONS.iter().take_while(|m| !m.name.starts_with("0052")).count();
    let mut conn = Connection::open_in_memory().expect("内存库");
    setup_pragmas_memory(&conn).unwrap();
    apply_with(&mut conn, "1.4.8", None, None, &MIGRATIONS[..cut]).expect("旧版本迁移应跑通");

    // 旧世界的一等公民：一种代收方式 + 一个把它设成默认的农户 + 三种钱的状态
    let subject: i64 = conn
        .query_row(
            "INSERT INTO party (name, party_type, status, created_at, created_by) VALUES ('旧代收·三桥村','village_collective','active','2026-01-01T00:00:00.000+08:00',1) RETURNING id",
            [], |r| r.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO payment_method_def (code,name,kind,through_party_id,is_system,is_active,sort,created_at,created_by)
         VALUES ('agency_old','旧代收·三桥村','agency',?1,0,1,90,'2026-01-01T00:00:00.000+08:00',1)",
        params![subject],
    )
    .unwrap();
    let farmer: i64 = conn
        .query_row(
            "INSERT INTO party (name, party_type, status, default_agency_method_code, created_at, created_by)
             VALUES ('老客户','farmer','active','agency_old','2026-01-01T00:00:00.000+08:00',1) RETURNING id",
            [], |r| r.get(0),
        )
        .unwrap();
    let station: i64 = conn.query_row("SELECT id FROM station WHERE is_active = 1 ORDER BY id LIMIT 1", [], |r| r.get(0)).unwrap();
    // 三种钱的状态：① 全额未付的代收票 ② 已按代收方式付清 ③ 没归代收、用现金付了一部分的挂账票
    let seed_settle = |no: &str, date: &str, fen: i64, paid: i64, status: &str, main: &str, agency: &str, payee: &str| {
        conn.execute(
            &format!(
                "INSERT INTO settlement (settle_no, station_id, party_id, business_date, period_from, period_to, order_count,
                        total_net_01kg, total_deduct_01kg, total_settle_01kg, total_goods_fen, total_deduction_fen, total_advance_fen,
                        payable_fen, paid_fen, payment_status, main_method, payee_name, agency_method_code, signed_by_party, status, settled_at, settler_id)
                 VALUES ('{no}',?1,?2,'{date}','{date}','{date}',1,100000,0,100000,{fen},0,0,{fen},{paid},'{status}',{main},'{payee}',{agency},0,'normal','{date}T10:00:00.000+08:00',1)"
            ),
            params![station, farmer],
        )
        .unwrap();
    };
    seed_settle("JS-OLD-1", "2026-02-01", 500_000, 0, "unpaid", "NULL", "'agency_old'", "旧代收·三桥村");
    seed_settle("JS-OLD-2", "2026-02-02", 300_000, 300_000, "paid", "'agency_old'", "'agency_old'", "旧代收·三桥村");
    seed_settle("JS-OLD-3", "2026-02-03", 200_000, 100_000, "partial", "'cash'", "NULL", "老客户");
    conn.execute(
        "INSERT INTO payment_record (pay_no, settlement_id, amount_fen, method, payee_name, paid_at, operator_id, reversed, created_at, created_by)
         VALUES ('FK-OLD-2',(SELECT id FROM settlement WHERE settle_no='JS-OLD-2'),300000,'agency_old','旧代收·三桥村','2026-02-02T10:30:00.000+08:00',1,0,'2026-02-02T10:30:00.000+08:00',1)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO payment_record (pay_no, settlement_id, amount_fen, method, payee_name, paid_at, operator_id, reversed, created_at, created_by)
         VALUES ('FK-OLD-3',(SELECT id FROM settlement WHERE settle_no='JS-OLD-3'),100000,'cash','旧代收·三桥村','2026-02-03T11:00:00.000+08:00',1,0,'2026-02-03T11:00:00.000+08:00',1)",
        [],
    )
    .unwrap();

    let money = |c: &Connection| -> (i64, i64, i64, i64) {
        c.query_row(
            "SELECT (SELECT COALESCE(SUM(payable_fen),0) FROM settlement),
                    (SELECT COALESCE(SUM(paid_fen),0) FROM settlement),
                    (SELECT COUNT(*) FROM payment_record),
                    (SELECT COUNT(*) FROM settlement WHERE payment_status <> 'paid')",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap()
    };
    let before = money(&conn);

    // 装上新版：补跑 0052 / 0053
    apply_with(&mut conn, "1.5.0", None, None, MIGRATIONS).expect("升级到 0053 应成功");

    // 0052：旧主体启用成组织，但**不自动签约**
    assert_eq!(
        conn.query_row::<i64, _, _>("SELECT COUNT(*) FROM disbursement_org WHERE party_id = ?1", params![subject], |r| r.get(0)).unwrap(),
        1,
        "旧代收主体应出现在代发组织列表里（待核对）"
    );
    assert_eq!(
        conn.query_row::<i64, _, _>("SELECT COUNT(*) FROM party_disbursement_contract", [], |r| r.get(0)).unwrap(),
        0,
        "旧默认代收码不能证明签过约，升级不得自动建签约"
    );

    // 0053：归属按**当时那条记录**还原，不拿当前签约反推、不改金额
    let read = |no: &str| -> (String, Option<i64>, Option<i64>) {
        conn
            .query_row("SELECT payee_choice, payee_party_id, contract_id FROM settlement WHERE settle_no = ?1", params![no], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
    };
    assert_eq!(read("JS-OLD-1"), ("org".to_string(), Some(subject), None), "已指定代收的未清单保持原收款方");
    assert_eq!(read("JS-OLD-2"), ("org".to_string(), Some(subject), None), "已付清代购票的归属照旧");
    assert_eq!(read("JS-OLD-3"), ("self".to_string(), Some(farmer), None), "没归代收的票＝付给本人");

    let flows: Vec<(String, String, Option<i64>)> = conn
        .prepare("SELECT pay_no, payee_purpose, payee_party_id FROM payment_record ORDER BY pay_no")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        flows,
        vec![("FK-OLD-2".to_string(), "agency".to_string(), Some(subject)), ("FK-OLD-3".to_string(), "self".to_string(), Some(farmer))],
        "流水的实际收款方与用途要按当初那条方式行还原"
    );
    assert_eq!(money(&conn), before, "升级前后应付/已付/流水笔数/未清张数必须一字不差");

    // 旧方式码与凭证快照原样留着（迎检翻旧纸要对得上）
    assert_eq!(conn.query_row::<String, _, _>("SELECT agency_method_code FROM settlement WHERE settle_no='JS-OLD-1'", [], |r| r.get(0)).unwrap(), "agency_old");
    assert_eq!(conn.query_row::<String, _, _>("SELECT payee_name FROM payment_record WHERE pay_no='FK-OLD-2'", [], |r| r.get(0)).unwrap(), "旧代收·三桥村");

    // 升级后这张档案进的是「待核对」，而不是静默改成本人直付
    let review = reconcile_pending(&conn).unwrap();
    assert_eq!(review.iter().map(|r| r.party_id).collect::<Vec<_>>(), vec![farmer]);
    assert_eq!(review[0].org_party_id, subject);
    assert_eq!(review[0].unpaid_fen, 600_000, "待核对行给的是**这户全部**未清额（500,000 已归旧代收 + 100,000 挂账未付）");
}

use banghe_lib::settlements::{record_payment,RecordPaymentInput};
fn setup_review(choice:&str)->(Connection,i64,i64,i64,i64,String){
 let c=db(); ensure_users(&c);
 let f=party(&c,"测试户","341204199301272133","farmer",Some("6220003333"));
 let a=org(&c,"甲村集体经济组织","91410000C","6220001111");
 let b=org(&c,"乙村集体经济组织","91410000D","6220002222");
 let id=sign(&c,f,a,"2020-01-01",None).unwrap();
 let no=settle_ticket(&c,f,300_000,false,Some(choice));
 (c,f,a,b,id,no)
}
fn rec(c:&Connection,no:&str,method:&str) -> Result<(),String>{
 record_payment(c,&actor(3,"cashier"),RecordPaymentInput { payee_account_id: None, payer_account_id: if method == "bank" { test_bank_account(c) } else { None }, expected_account_tail: None,
         confirm_terminated: false, settle_no:no.into(),amount_fen:100_000,method:method.into(),trade_no:Some("review1".into()),account:Some("6220003333".into()),remark:None,operator_id:None}).map(|_|())
}
#[test]fn review_account(){
 let(c,_,_,_,_,no)=setup_review("org");
 if rec(&c,&no,"bank").is_ok(){
 let acct:String=c.query_row("SELECT CAST(account_enc AS TEXT) FROM payment_record",[],|r|r.get(0)).unwrap();
 assert_eq!(acct,"6220001111");}
}
// 用户拍板（本轮 P1）：解约/换签不自动改付别家（保留历史指定主体），但解约后的付款**需要复核**，
// 且前后端统一——默认拦住，须显式 confirm_terminated 复核确认才按**原主体**放行；改付别家始终硬拦。
#[test]fn review_expired_batch(){
 let(c,_,a,_,id,no)=setup_review("org");
 terminate_contract(&c,&actor(1,"station_master"),ContractTerminateInput{id,reason:"review".into()}).unwrap();
 assert!(pay_org(&c,a,&[(&no,100_000)],100_000,"bank","test1").is_err(), "解约后默认需复核，未确认不放行");
}
#[test]fn review_expired_single(){
 let(c,_,_,_,id,no)=setup_review("org");
 terminate_contract(&c,&actor(1,"station_master"),ContractTerminateInput{id,reason:"review".into()}).unwrap();
 assert!(rec(&c,&no,"cash").is_err(), "解约后默认需复核，未确认不放行");
}
// 复核确认后按原主体仍可付完，且归属仍是原组织（不自动改付别家）。
#[test]fn review_expired_confirmed_pays_original_org(){
 let(c,_,a,_,id,no)=setup_review("org");
 terminate_contract(&c,&actor(1,"station_master"),ContractTerminateInput{id,reason:"review".into()}).unwrap();
 pay_org_batch(&c,&actor(4,"cashier"),OrgPayInput { payee_account_id: None, payer_account_id: test_bank_account(&c), expected_account_tail: None,confirm_terminated:true,org_party_id:a,lines:vec![BatchPayLine{settle_no:no.clone(),amount_fen:100_000}],method:"bank".into(),total_fen:100_000,trade_no:Some("SN-CONF".into()),operator_id:None,remark:None}).expect("复核确认后应能付完");
 assert_eq!(settle_row(&c,&no).payee_party_id,Some(a),"复核放行仍归原主体");
}
#[test]fn review_unset_mix(){
 let(c,_,a,_,_,no)=setup_review("unset");
 rec(&c,&no,"cash").unwrap();
 assert!(pay_org(&c,a,&[(&no,100_000)],100_000,"bank","test2").is_err(),"mixed: {:?}",pay_rows(&c,&no));
}
#[test]fn review_cash_replay(){
 let(c,_,a,_,_,no)=setup_review("org");
 for _ in 0..2{let _=pay_org(&c,a,&[(&no,100_000)],100_000,"cash","");}
 assert_eq!(settle_row(&c,&no).paid_fen,100_000);
}
#[test]fn review_legacy_redirect(){
 let(c,_,_,b,_,no)=setup_review("org");
 c.execute("INSERT INTO payment_method_def (code,name,kind,through_party_id,created_at,created_by) VALUES ('agency_old','旧代收','agency',?1,'2026-01-01',1)",[b]).unwrap();
 assert!(rec(&c,&no,"agency_old").is_err(),"paid: {:?}",pay_rows(&c,&no));
}
#[test]fn review_future_replace(){
 let(c,f,a,b,_,_)=setup_review("org");
 save_contract(&c,&actor(1,"station_master"),ContractSaveInput{farmer_party_id:f,org_party_id:b,effective_date:"2099-01-01".into(),expiry_date:None,agreement_no:None,remark:None,replace:true}).unwrap();
 assert_eq!(effective_contract(&c,f,&banghe_lib::disbursement::today_str()).unwrap().map(|r|r.org_party_id),Some(a));
}
#[test]fn review_self_ledger(){
 let(c,_,a,_,_,_)=setup_review("org");
 let own=settle_ticket(&c,a,600_000,false,Some("self"));
 rec(&c,&own,"cash").unwrap();
 assert_eq!(org_get(&c,a,None,None).unwrap().unwrap().paid_fen,0);
}
#[test]fn review_direct_attribution(){
 let(c,f,_,_,_,_)=setup_review("org");
 let no=settle_ticket(&c,f,100_000,true,Some("self"));
 let row=pay_rows(&c,&no).pop().unwrap();
 assert_eq!((row.2,row.3),(Some(f),Some("self".into())));
}
fn prepare_order(conn: &Connection, farmer: i64, payable_fen: i64, pay_now: bool, payee_choice: Option<&str>) -> String {
    let variety = wheat(conn);
    let price = payable_fen / 10;
    // 刷皮重要有单价（回皮核对闸），所以先给这一单落一条挂牌价：单价按目标应付倒推
    // （净重恒 10 t），于是结算金额正好等于 `payable_fen`。**只插不删**——旧行可能被
    // 已生成的磅单按 price_list_id 引用，删它会撞外键；取价按 effective_from DESC, id DESC，
    // 新插这条自然赢。
    conn.execute(
        "INSERT INTO price_list (variety_id, grade, price_fen_per_ton, effective_from, effective_to, basis, made_by, created_at, created_by)
         VALUES (?1, '一等', ?2, '2020-01-01', '9999-12-31', '测试定价', 1, '2026-01-01T00:00:00.000+08:00', 1)",
        params![variety, price],
    )
    .unwrap();
    let no = create_order(
        conn,
        &actor(1, "weigher"),
        CreateOrderInput { fees: None,
            party_id: farmer,
            variety_id: Some(variety),
            vehicle_no: Some("豫A12345".into()),
            warehouse_id: None,
            slot_id: None,
            remark: None,
            card_no: None,
            allow_no_card: false,
            registered_by: None,
            weight_source: "scale".into(),
            custom_values: None,
        },
    )
    .expect("制单应成功")
    .order_no;
    for (wt, w) in [("gross", 200000i64), ("tare", 100000)] {
        capture(
            conn,
            &actor(2, "weigher"),
            CaptureInput {
                order_no: no.clone(),
                weigh_type: wt.into(),
                weight_01kg: w,
                source: "scale".into(),
                operator_id: None,
                raw_frame: None,
                has_photo: Some(false),
                tare_override: None,
                tare_warning: None,
                frames: Vec::new(),
                tare_confirmed: Some("photo_matched".into()),
            },
        )
        .unwrap()
        .expect("单应存在");
    }
 no
}
#[test]fn review_order_default(){
  let(c,f,_,_,_,_)=setup_review("org");
  let order=prepare_order(&c,f,100_000,false,None);
  let o=banghe_lib::orders::load_order_full(&c,&order).unwrap().unwrap();
  assert_eq!(o.agency_payee_name.as_deref(),Some("甲村集体经济组织"));
}

// ==================================================================== 本轮复审（second review）
// 把审查复现的边界钉成守卫：逐单独立决定、收款主体锁定、单笔与汇总同一把尺子、未来换签日期、角色闸。

#[test]fn check_three_explicit(){
 let(c,f,a,_,_,first)=setup_review("org");
 let second=settle_ticket(&c,f,500_000,true,Some("self"));
 let third=settle_ticket(&c,f,400_000,false,Some("unset"));
 let p=org_pending(&c,a).unwrap();
 assert_eq!(p.org.pending_fen,300_000);
 assert_eq!(p.designated[0].settle_no,first);
 assert_eq!(p.suggest[0].settle_no,third);
 assert_eq!(settle_row(&c,&second).paid_fen,500_000);
}
#[test]fn check_three_implicit(){
 let(c,f,a,_,_,_)=setup_review("org");
 let _second=settle_ticket(&c,f,500_000,true,Some("self"));
 let third=settle_ticket(&c,f,400_000,false,None);
 let p=org_pending(&c,a).unwrap();
 assert_eq!((settle_row(&c,&third).payee_choice,p.org.pending_fen),("unset".into(),300_000),"签约不自动代发：未指定的挂账单只进待确认");
}
#[test]fn check_direct_no_choice(){
 let(c,f,_,_,_,_)=setup_review("org");
 let second=settle_ticket(&c,f,500_000,true,None);
 assert_eq!(settle_row(&c,&second).payee_choice,"self","当场结清未选代发＝本人");
}
#[test]fn check_future_window(){
 let(c,f,_,b,_,_)=setup_review("org");
 save_contract(&c,&actor(1,"station_master"),ContractSaveInput{farmer_party_id:f,org_party_id:b,effective_date:"2099-01-01".into(),expiry_date:None,agreement_no:None,remark:None,replace:true}).unwrap();
 let cnt:i64=c.query_row("SELECT count(*) FROM party_disbursement_contract WHERE farmer_party_id=?1 AND status='active' AND effective_date<='2099-01-01' AND coalesce(expiry_date,'9999-12-31')>='2099-01-01'",[f],|r|r.get(0)).unwrap();
 let tomorrow=effective_contract(&c,f,"2099-01-02").unwrap().map(|r|r.org_party_id);
 assert_eq!((cnt,tomorrow),(1,Some(b)),"生效日当天只该有一家有效，次日归新组织");
}
#[test]fn check_disabled_bank(){
 let(c,_,a,_,_,no)=setup_review("org");
 set_org_status(&c,&actor(1,"station_master"),OrgStatusInput{party_id:a,status:"disabled".into(),force:true,reason:Some("测试".into())}).unwrap();
 assert!(rec(&c,&no,"bank").is_err(),"disabled org accepted, account {:?}",c.query_row("select cast(account_enc as text) from payment_record",[],|r|r.get::<_,String>(0)));
}
#[test]fn check_missing_bank(){
 let(c,_,a,_,_,no)=setup_review("org");
 c.execute("UPDATE party SET bank_account_enc=NULL WHERE id=?1",[a]).unwrap();
 assert!(rec(&c,&no,"bank").is_err(),"组织缺银行账号不该能登记转账");
}
#[test]fn check_legacy_unsigned(){
 let(c,_,_,b,id,no)=setup_review("unset");
 terminate_contract(&c,&actor(1,"station_master"),ContractTerminateInput{id,reason:"test".into()}).unwrap();
 c.execute("INSERT INTO payment_method_def (code,name,kind,through_party_id,created_at,created_by) VALUES ('agency_old','旧代收','agency',?1,'2026-01-01',1)",[b]).unwrap();
 assert!(rec(&c,&no,"agency_old").is_err(),"解约后借旧代收改付别家应拦，实际：{:?}",pay_rows(&c,&no));
}
#[test]fn check_partial_unset(){
 let(c,f,a,_,_,_)=setup_review("org");
 let no=prepare_order(&c,f,300_000,true,Some("unset"));
 let r=settle(&c,&actor(3,"cashier"),SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,order_no:no,price_fen_per_ton:30000,package_deduct_01kg:0,moisture_deduct_01kg:0,impurity_deduct_01kg:0,other_deduct_01kg:0,deduction_fee_fen:0,pay_now:true,paid_amount_fen:Some(100000),payment_method:"cash".into(),settler_id:None,price_list_id:None,price_override_reason:None,party_signed:Some(true),grade:None,payee_choice:Some("unset".into())}).expect("结算应成功").expect("单应存在");
 let s=r.settlement;
 assert_eq!(s.payee_choice,"self","当场部分付款即锁定为本人");
 assert!(pay_org(&c,a,&[(&s.settle_no,100_000)],100_000,"bank","later").is_err(),"锁本人后不许再混付组织，实际：{:?}",pay_rows(&c,&s.settle_no));
}
#[test]fn check_weigher_org(){
  let(c,f,_,_,_,_)=setup_review("org");
  let no=prepare_order(&c,f,300_000,false,None);
  let res=settle(&c,&actor(2,"weigher"),SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,order_no:no,price_fen_per_ton:30000,package_deduct_01kg:0,moisture_deduct_01kg:0,impurity_deduct_01kg:0,other_deduct_01kg:0,deduction_fee_fen:0,pay_now:false,paid_amount_fen:None,payment_method:"".into(),settler_id:None,price_list_id:None,price_override_reason:None,party_signed:Some(true),grade:None,payee_choice:Some("org".into())});
  assert!(res.is_err(),"磅员不得指定代发组织：{:?}",res.map(|r|r.map(|x|x.settlement.payee_choice)));
}

// ============================================================ 本轮全量复审（P0 回归守卫）

/// P0-01：FK 流水号与 HZ 汇总号同号时，分户清单必须按单据类型隔离——查汇不得带出单票，反之亦然。
/// （旧版 `WHERE batch_no=? OR pay_no=?` 会把无关农户的现金流水并进组织清单：串户 + 金额虚高。）
#[test]fn guard_breakdown_hz_fk_isolation(){
  let c=db(); ensure_users(&c);
  let a=org(&c,"甲村集体经济组织","91410000C","6220001111");
  // 先做一笔**单票本人**现金付款 → 拿到本月第一个 FK 流水号。
  let other=party(&c,"无关户","341204199301272999","farmer",Some("6220009999"));
  let ono=settle_ticket(&c,other,250_000,false,None);
  c.execute("UPDATE settlement SET payee_choice='self', payee_party_id=?2 WHERE settle_no=?1",params![&ono,other]).unwrap();
  rec(&c,&ono,"cash").unwrap();
  let fk: String = c.query_row("SELECT pay_no FROM payment_record WHERE batch_no IS NULL ORDER BY id LIMIT 1",[],|r|r.get(0)).unwrap();
  // 再做一笔组织汇总 → 第一个 HZ 汇总号与上面那个 FK 流水号同字面（两个独立计数器同月同格式）。
  let f=party(&c,"张三","341204199301272113","farmer",None);
  sign(&c,f,a,"2026-01-01",None).unwrap();
  let bno=settle_ticket(&c,f,300_000,false,Some("org"));
  let hz=pay_org(&c,a,&[(&bno,300_000)],300_000,"bank","SN-ISO").unwrap();
  assert_eq!(hz,fk,"前提：HZ 与 FK 首号同字面（否则这条用例没在测隔离）");
  // 按汇总额查：只应回到本汇（代发张三 3,000），不得把同号的单票（无关户 2,500 现金）并进来。
  let as_batch=batch_breakdown(&c,&hz,true).unwrap();
  assert_eq!(as_batch.iter().map(|r| r.amount_fen).sum::<i64>(),300_000,"汇清单合计只含代发 3,000：{:?}",as_batch.iter().map(|r|(&r.party_name,r.amount_fen)).collect::<Vec<_>>());
  assert!(as_batch.iter().all(|r| r.party_name!="无关户"),"串户：汇清单混入无关农户");
  // 按单票流水号查（is_batch=false）：那张单票是**本人现金**付款，不属于代发分户清单，且组织汇款的行
  // batch_no 非空、不会被 `batch_no IS NULL AND pay_no=?` 带出 → 结果为空（probe_43 同口径：breakdown 只计 agency）。
  let as_single=batch_breakdown(&c,&fk,false).unwrap();
  assert!(as_single.is_empty(),"单票(非代发)查询不应出现在代发分户清单：{:?}",as_single.iter().map(|r|(&r.party_name,&r.payee_name)).collect::<Vec<_>>());
}

/// P0-06：代发组织的收款账户只能站长改；磅员/登记员不得覆盖。
#[test]fn guard_weigher_cannot_edit_org_account(){
  let c=db(); ensure_users(&c);
  let a=org(&c,"甲村集体经济组织","91410000C","6220001111");
  let e=save_party(&c,&actor(2,"weigher"),PartySaveInput{ id:Some(a), name:None, party_type:None, id_card_no:None, phone:Some("13900000000".into()), address:None, bank_name:None, bank_account:Some("6220009988".into()), bank_account_name:None, default_agency_method_code:None, credit_limit_fen:None, default_warehouse_id:None, default_vehicle_no:None, last_tare_01kg:None, remark:None, id_card_verified:None, status:None, custom_values:None, operator_id:None }).unwrap_err();
  assert!(e.contains("站长"),"改组织收款账户须站长：{e}");
  // 站长可以改。
  save_party(&c,&actor(1,"station_master"),PartySaveInput{ id:Some(a), name:None, party_type:None, id_card_no:None, phone:None, address:None, bank_name:None, bank_account:Some("6220009988".into()), bank_account_name:None, default_agency_method_code:None, credit_limit_fen:None, default_warehouse_id:None, default_vehicle_no:None, last_tare_01kg:None, remark:None, id_card_verified:None, status:None, custom_values:None, operator_id:None }).expect("站长可维护组织账户");
}

/// P0-04：组织被停用后不能再被指定到新的代发单（有效协议在，但资格已停）。
#[test]fn guard_disabled_org_cannot_be_designated(){
  let c=db(); ensure_users(&c);
  let a=org(&c,"甲村集体经济组织","91410000C","6220001111");
  let f=party(&c,"张三","341204199301272113","farmer",None);
  sign(&c,f,a,"2026-01-01",None).unwrap();
  set_org_status(&c,&actor(1,"station_master"),OrgStatusInput{ party_id:a, status:"disabled".into(), force:true, reason:Some("测试停用".into()) }).unwrap();
  let e=settle_ticket_checked(&c,f,Some("org"));
  assert!(e.contains("停用") || e.contains("失效"),"停用组织不得接新单：{e}");
}

/// P0-02/03：已明确「付给本人」的单，不能用旧「代收方式」码付款（渠道与用途会不一致）。
#[test]fn guard_self_ticket_cannot_use_agency_code(){
  let c=db(); ensure_users(&c);
  let f=party(&c,"张三","341204199301272113","farmer",Some("6220003333"));
  let subj=party(&c,"旧代收主体","91410000E","village_collective",Some("6220007777"));
  c.execute("INSERT INTO payment_method_def (code,name,kind,through_party_id,is_active,sort,created_at,created_by) VALUES ('agency_old','旧代收','agency',?1,1,90,'2026-01-01',1)",params![subj]).unwrap();
  let no=settle_ticket(&c,f,300_000,false,Some("self"));
  let e=rec(&c,&no,"agency_old").unwrap_err();
  assert!(e.contains("付给本人") || e.contains("代发"),"本人单不得按代收码付：{e}");
}

/// P0-02：已签甲的户，结算时借乙的旧代收码不得自动归乙（绕逐单授权）。
#[test]fn guard_signed_farmer_cannot_be_routed_via_other_agency(){
  let c=db(); ensure_users(&c);
  let a=org(&c,"甲村集体经济组织","91410000C","6220001111");
  let b=org(&c,"乙村集体经济组织","91410000D","6220002222");
  let f=party(&c,"张三","341204199301272113","farmer",Some("6220003333"));
  sign(&c,f,a,"2026-01-01",None).unwrap();
  c.execute("INSERT INTO payment_method_def (code,name,kind,through_party_id,is_active,sort,created_at,created_by) VALUES ('agency_b','乙代收','agency',?1,1,90,'2026-01-01',1)",params![b]).unwrap();
  let e=settle_via_method(&c,f,"agency_b");
  let msg=e.expect("签过约的户不能借别家旧代收码归集");
  assert!(msg.contains("生效协议") || msg.contains("按组织") || msg.contains("不能"),"要点名冲突：{msg}");
}

/// P0-05：汇总付款核对过的账户尾号，提交前若已改卡 → 整批退回重确认。
#[test]fn guard_expected_account_tail_drift(){
  let c=db(); ensure_users(&c);
  let a=org(&c,"甲村集体经济组织","91410000C","6220001111");
  let f=party(&c,"张三","341204199301272113","farmer",None);
  sign(&c,f,a,"2026-01-01",None).unwrap();
  let no=settle_ticket(&c,f,300_000,false,Some("org"));
  let e=pay_org_batch(&c,&actor(4,"cashier"),OrgPayInput { payee_account_id: None, payer_account_id: test_bank_account(&c), org_party_id:a, lines:vec![BatchPayLine{ settle_no:no.clone(), amount_fen:300_000 }], method:"bank".into(), total_fen:300_000, trade_no:Some("SN-T".into()), confirm_terminated:false, expected_account_tail:Some("ZZZZ".into()), operator_id:None, remark:None }).unwrap_err();
  assert!(e.contains("变更"),"账户尾号不符应退回：{e}");
}

// —— 小工具：走结算但只关心「会不会报错 / 报什么」，不复用 settle_ticket 的 expect ——
fn settle_ticket_checked(c:&Connection, farmer:i64, choice:Option<&str>)->String{
  let no=prepare_order(c,farmer,300_000,false,choice);
  match settle(c,&actor(4,"cashier"),SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,order_no:no,price_fen_per_ton:30000,package_deduct_01kg:0,moisture_deduct_01kg:0,impurity_deduct_01kg:0,other_deduct_01kg:0,deduction_fee_fen:0,pay_now:false,paid_amount_fen:None,payment_method:"cash".into(),settler_id:None,price_list_id:None,price_override_reason:None,party_signed:Some(true),grade:None,payee_choice:choice.map(str::to_string) }) {
    Ok(Some(r))=>r.settlement.settle_no,
    Ok(None)=>"__none__".into(),
    Err(e)=>e,
  }
}
fn settle_via_method(c:&Connection, farmer:i64, method:&str)->Option<String>{
  let no=prepare_order(c,farmer,300_000,false,None);
  match settle(c,&actor(4,"cashier"),SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,order_no:no,price_fen_per_ton:30000,package_deduct_01kg:0,moisture_deduct_01kg:0,impurity_deduct_01kg:0,other_deduct_01kg:0,deduction_fee_fen:0,pay_now:false,paid_amount_fen:None,payment_method:method.into(),settler_id:None,price_list_id:None,price_override_reason:None,party_signed:Some(true),grade:None,payee_choice:None }) {
    Ok(_) => None,
    Err(e) => Some(e),
  }
}

fn add_old(c:&Connection,id:i64){
 c.execute("INSERT INTO payment_method_def(code,name,kind,through_party_id,created_at,created_by) VALUES ('old','旧方式','agency',?1,'2026-01-01',1)",[id]).unwrap();
}
fn stop(c:&Connection,a:i64){
 set_org_status(c,&actor(1,"station_master"),OrgStatusInput{party_id:a,status:"disabled".into(),force:true,reason:Some("测试".into())}).unwrap();
}
fn end(c:&Connection,id:i64){
 terminate_contract(c,&actor(1,"station_master"),ContractTerminateInput{id,reason:"test".into()}).unwrap();
}
fn edit(c:&Connection,p:i64,role:&str,k:&str,v:&str)->Result<(),String>{
 let mut j=serde_json::json!({"id":p});
 j[k]=serde_json::json!(v);
 save_party(c,&actor(if role=="station_master"{1}else{2},role),serde_json::from_value(j).unwrap()).map(|_|())
}
fn settle_as(c:&Connection,f:i64,choice:Option<&str>,method:&str)->Result<String,String>{
 let no=prepare_order(c,f,300_000,false,None);
 let r=settle(c,&actor(3,"cashier"),SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id:None,order_no:no,price_fen_per_ton:30000,package_deduct_01kg:0,moisture_deduct_01kg:0,impurity_deduct_01kg:0,other_deduct_01kg:0,deduction_fee_fen:0,pay_now:false,paid_amount_fen:None,payment_method:method.into(),settler_id:None,price_list_id:None,price_override_reason:None,party_signed:Some(true),grade:None,payee_choice:choice.map(str::to_owned)})?.unwrap();
 Ok(r.settlement.settle_no)
}
#[test]fn audit_01_legacy_default_after_end(){
 let(c,f,a,_,id,_)=setup_review("unset");add_old(&c,a);
 edit(&c,f,"station_master","default_agency_method_code","old").unwrap();end(&c,id);
 let no=settle_as(&c,f,None,"").unwrap(); let s=settle_row(&c,&no);
 let result=rec(&c,&no,"bank");
 assert_ne!(s.payee_choice,"org","contract {:?}, result {:?}, paid {:?}",s.contract_id,result,pay_rows(&c,&no));
}
#[test]fn audit_02_legacy_other_at_settlement(){
 let(c,f,_,b,_,_)=setup_review("unset");add_old(&c,b);
 if let Ok(no)=settle_as(&c,f,None,"old"){
 let s=settle_row(&c,&no);
 assert!(rec(&c,&no,"old").is_err(),"contract {:?}, paid {:?}",s.contract_id,pay_rows(&c,&no));}
}
#[test]fn audit_03_legacy_while_org_disabled(){
 let(c,_,a,_,_,no)=setup_review("unset");add_old(&c,a);stop(&c,a);
 assert!(rec(&c,&no,"old").is_err(),"paid {:?}",pay_rows(&c,&no));
}
#[test]fn audit_04_disabled_org_new_bill(){
 let(c,f,a,_,_,_)=setup_review("unset");stop(&c,a);
 assert!(settle_as(&c,f,Some("org"),"").is_err());
}
#[test]fn audit_05_disabled_party_payment(){
 let(c,_,a,_,_,no)=setup_review("org");
 if edit(&c,a,"station_master","status","disabled").is_ok(){
 assert!(rec(&c,&no,"bank").is_err(),"paid {:?}",pay_rows(&c,&no));}
}
#[test]fn audit_06_deleted_org(){
 let(c,_,a,_,_,no)=setup_review("org");
 let d=banghe_lib::orders::delete_party(&c,&actor(1,"station_master"),banghe_lib::orders::PartyDeleteInput{party_id:a,operator_id:None});
 if d.is_ok(){let r=rec(&c,&no,"bank"); panic!("deleted org with unpaid bill, payment {:?}, rows {:?}",r,pay_rows(&c,&no));}
}
#[test]fn audit_07_weigher_account(){
 let(c,_,a,_,_,no)=setup_review("org");
 if edit(&c,a,"weigher","bank_account","6220009988").is_ok(){
 rec(&c,&no,"bank").unwrap();
 let acct:String=c.query_row("SELECT CAST(account_enc AS TEXT) FROM payment_record",[],|r|r.get(0)).unwrap();
 assert_ne!(acct,"6220009988");}
}
#[test]fn audit_08_self_contract(){
 let(c,_,a,_,_,_)=setup_review("org");
 assert!(sign(&c,a,a,"2025-01-01",None).is_err());
}
#[test]fn audit_09_invalid_date(){
 let(c,f,a,_,id,_)=setup_review("org");end(&c,id);
 assert!(sign(&c,f,a,"2027-02-30",None).is_err());
}
#[test]fn audit_10_partial_same_trade_disjoint(){
 let(c,f,a,_,_,first)=setup_review("org");
 let second=settle_ticket(&c,f,240_000,false,Some("org"));
 pay_org(&c,a,&[(&first,100000)],100000,"bank","ONE").unwrap();
 assert!(pay_org(&c,a,&[(&second,100000)],100000,"bank","ONE").is_err());
}
#[test]fn audit_11_self_in_org_batches(){
 let(c,_,a,_,_,_)=setup_review("org");
 let own=settle_ticket(&c,a,300000,true,Some("self"));
 let r=org_batches(&c,a,None,None).unwrap();
 assert_eq!(r.len(),0,"own {}, rows {:?}, paid {}",own,r,org_get(&c,a,None,None).unwrap().unwrap().paid_fen);
}
#[test]fn audit_12_history_drift(){
 let(c,_,a,_,_,no)=setup_review("org");
 let batch=pay_org(&c,a,&[(&no,100000)],100000,"bank","ONE").unwrap();
 let before=batch_breakdown(&c,&batch,true).unwrap();
 pay_org(&c,a,&[(&no,200000)],200000,"bank","TWO").unwrap();
 edit(&c,a,"station_master","name","甲村新名称").unwrap();
 let after=batch_breakdown(&c,&batch,true).unwrap();
 assert_eq!((&before[0].payee_name,before[0].remaining_fen),(&after[0].payee_name,after[0].remaining_fen));
}
#[test]fn audit_13_reversed(){
 let(c,_,a,_,_,no)=setup_review("org");
 let batch=pay_org(&c,a,&[(&no,100000)],100000,"bank","ONE").unwrap();
 c.execute("UPDATE payment_record SET reversed=1",[]).unwrap();
 let amt=org_batches(&c,a,None,None).unwrap().iter().map(|x|x.total_fen).sum::<i64>();
 assert_eq!(amt,batch_breakdown(&c,&batch,true).unwrap().iter().map(|x|x.amount_fen).sum::<i64>());
}
#[test]fn audit_14_org_order_label(){
 let(c,_,_,_,_,no)=setup_review("org");
 let order:String=c.query_row("SELECT order_no FROM weigh_order LIMIT 1",[],|r|r.get(0)).unwrap();
 let o=banghe_lib::orders::load_order_full(&c,&order).unwrap().unwrap();
 assert_eq!(o.agency_payee_name,Some(settle_row(&c,&no).payee_name));
}
#[test]fn audit_15_legacy_self(){
 let(c,_,_,b,_,no)=setup_review("self");add_old(&c,b);
 assert!(rec(&c,&no,"old").is_err(),"paid {:?}",pay_rows(&c,&no));
}
#[test]fn audit_16_stale_org_choice(){
 let(c,f,a,b,_,_)=setup_review("org");
 let no=prepare_order(&c,f,300_000,false,None);
 let shown=banghe_lib::orders::load_order_full(&c,&no).unwrap().unwrap().agency_payee_name.unwrap();
 save_contract(&c,&actor(1,"station_master"),ContractSaveInput{farmer_party_id:f,org_party_id:b,effective_date:"2020-01-01".into(),expiry_date:None,agreement_no:None,remark:None,replace:true}).unwrap();
 let res=settle(&c,&actor(3,"cashier"),SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id:None,order_no:no,price_fen_per_ton:30000,package_deduct_01kg:0,moisture_deduct_01kg:0,impurity_deduct_01kg:0,other_deduct_01kg:0,deduction_fee_fen:0,pay_now:false,paid_amount_fen:None,payment_method:"".into(),settler_id:None,price_list_id:None,price_override_reason:None,party_signed:Some(true),grade:None,payee_choice:Some("org".into())});
 if let Ok(Some(r))=res{assert_eq!(r.settlement.payee_party_id,Some(a),"display {shown}, saved {}",r.settlement.payee_name);}
}
#[test]fn audit_17_current_and_future_same_date(){
 let(c,f,_,b,_,_)=setup_review("org");
 save_contract(&c,&actor(1,"station_master"),ContractSaveInput{farmer_party_id:f,org_party_id:b,effective_date:"2099-01-01".into(),expiry_date:None,agreement_no:None,remark:None,replace:true}).unwrap();
 let old=party_contracts(&c,f).unwrap().into_iter().find(|x| x.org_party_id!=b).unwrap();
 assert_eq!(old.expiry_date.as_deref(),Some("2098-12-31"));
}
#[test]fn audit_18_cash_two_days(){
 let(c,_,a,_,_,no)=setup_review("org");
 pay_org(&c,a,&[(&no,100_000)],100_000,"cash","").unwrap();
 c.execute("update payment_record set paid_at=datetime(paid_at,'-1 day')",[]).unwrap();
 pay_org(&c,a,&[(&no,100_000)],100_000,"cash","").unwrap();
 assert_eq!(settle_row(&c,&no).paid_fen,200_000);
}
#[test]fn audit_19_legacy_missing_basis(){
 let(c,_,a,_,id,no)=setup_review("unset");add_old(&c,a);end(&c,id);
 let legacy=settle_as(&c,settle_row(&c,&no).party_id,None,"old");
 if let Ok(n)=legacy{assert!(rec(&c,&n,"bank").is_err(),"paid {:?}",pay_rows(&c,&n));}
}
#[test]fn audit_20_mixed_batch(){
 let(c,f,a,_,_,no)=setup_review("self");add_old(&c,a);
 let n=settle_ticket(&c,f,400000,false,Some("unset"));
 let b=pay_batch(&c,&actor(3,"cashier"),BatchPayInput { payee_account_id: None, payer_account_id: None, lines:vec![BatchPayLine{settle_no:no.clone(),amount_fen:100000},BatchPayLine{settle_no:n.clone(),amount_fen:200000}],method:"old".into(),trade_no:None,operator_id:None});
 if let Ok(batch)=b{let rows=batch_breakdown(&c,&batch.batch_no,true).unwrap();assert_eq!(rows[0].payee_name,rows[1].payee_name,"rows {:?}",rows);}
}

#[test]fn audit_21_hz_fk_collision(){
 let(c,f,a,_,_,no)=setup_review("org");
 let other=party(&c,"另一位非签约户","341204199301272121","farmer",None);
 assert_ne!(other,f);
 let own=settle_ticket(&c,other,250000,true,Some("self"));
 let batch=pay_org(&c,a,&[(&no,100000)],100000,"bank","ORG").unwrap();
 let rows=batch_breakdown(&c,&batch,true).unwrap();
 assert_eq!(rows.len(),1,"own {}, batch {}, rows {:?}",own,batch,rows);
}
#[test]fn audit_22_renew_without_authorizing_old(){
 let(c,f,a,_,id,no)=setup_review("org");
 end(&c,id);
 sign(&c,f,a,"2020-01-01",None).unwrap();
 let row=org_pending(&c,a).unwrap().designated.remove(0);
 let r=rec(&c,&no,"bank");
 assert!(!(row.basis=="terminated" && r.is_ok()),"pending basis {:?} paid {:?}",row.basis,pay_rows(&c,&no));
}
#[test]fn audit_23_terminated_reentered_in_reconcile(){
 let(c,f,a,_,id,_)=setup_review("unset");add_old(&c,a);
 edit(&c,f,"station_master","default_agency_method_code","old").unwrap();end(&c,id);
 assert_eq!(reconcile_pending(&c).unwrap().len(),0);
}
#[test]fn audit_24_rotate_bank(){
 let(c,_,a,_,_,no)=setup_review("org");
 let shown=org_get(&c,a,None,None).unwrap().unwrap().account_tail;
 edit(&c,a,"station_master","bank_account","6220008888").unwrap();
 if pay_org(&c,a,&[(&no,100000)],100000,"bank","ORG").is_ok(){
 let saved=org_batches(&c,a,None,None).unwrap().remove(0).account_tail;
 assert_eq!(shown,saved);}
}
#[test]fn audit_25_old_assign(){
 let(c,_,_,b,_,no)=setup_review("org");add_old(&c,b);
 let assigned=banghe_lib::settlements::assign_agency(&c,&actor(3,"cashier"),&no,"old",300000);
 if let Ok(s)=assigned{assert_eq!(s.payee_party_id,Some(b),"assigned name {}, actual id {:?}, method {:?}",s.payee_name,s.payee_party_id,s.agency_method_code);}
}
#[test]fn audit_26_user_changed_target(){
 let(c,f,a,b,_,no)=setup_review("unset");
 designate(&c,&actor(3,"cashier"),DesignateInput{settle_no:no.clone(),payee_choice:"org".into(),org_party_id:Some(a),reason:None}).unwrap();
 save_contract(&c,&actor(1,"station_master"),ContractSaveInput{farmer_party_id:f,org_party_id:b,effective_date:"2020-01-01".into(),expiry_date:None,agreement_no:None,remark:None,replace:true}).unwrap();
 designate(&c,&actor(3,"cashier"),DesignateInput{settle_no:no.clone(),payee_choice:"org".into(),org_party_id:Some(b),reason:Some("测试".into())}).unwrap();
 assert!(rec(&c,&no,"bank").is_err(),"older payment form displayed A, rows {:?}",pay_rows(&c,&no));
}
#[test]fn audit_27_org_batch_after_termination_wrong(){
 let(c,_,_,b,id,no)=setup_review("org");end(&c,id);
 assert!(pay_org_batch(&c,&actor(3,"cashier"),OrgPayInput { payee_account_id: None, payer_account_id: test_bank_account(&c), expected_account_tail:None,confirm_terminated:true,org_party_id:b,lines:vec![BatchPayLine{settle_no:no.clone(),amount_fen:100000}],method:"bank".into(),total_fen:100000,trade_no:Some("FINAL".into()),operator_id:None,remark:None}).is_err());
}
#[test]fn audit_28_future_stop(){
 let(c,f,_,b,id,_)=setup_review("unset");end(&c,id);
 sign(&c,f,b,"2099-01-01",None).unwrap();
 let r=set_org_status(&c,&actor(1,"station_master"),OrgStatusInput{party_id:b,status:"disabled".into(),force:false,reason:None});
 assert!(r.is_err()||effective_contract(&c,f,"2099-01-02").unwrap().is_none());
}
#[test]fn audit_29_rollback(){
 let(mut c,f,a,_,_,no)=setup_review("unset");
 let n=settle_ticket(&c,f,100000,false,Some("org"));
 {let tx=c.transaction().unwrap();
 assert!(pay_org(&tx,a,&[(&no,100000),(&n,200000)],300000,"bank","ONE").is_err());tx.rollback().unwrap();}
 assert_eq!(settle_row(&c,&no).payee_choice,"unset");assert!(pay_rows(&c,&no).is_empty());
}
#[test]fn audit_30_missing_account_cash(){
 let(c,_,a,_,_,no)=setup_review("org");
 let n=pay_org(&c,a,&[(&no,100000)],100000,"cash","").unwrap();
 let tail=org_batches(&c,a,None,None).unwrap().remove(0).account_tail;
 assert!(tail.is_none(),"batch {n} cash has bank tail {tail:?}");
}

#[test]fn audit_31_legacy_org_account_missing(){
 let(c,_,a,_,_,no)=setup_review("unset");add_old(&c,a);
 edit(&c,a,"station_master","bank_account","").unwrap();
 assert!(rec(&c,&no,"old").is_err(),"rows {:?}",pay_rows(&c,&no));
}
#[test]fn audit_32_pending_duplicate(){
 let(c,f,a,_,id,_)=setup_review("org");end(&c,id);sign(&c,f,a,"2020-01-01",None).unwrap();
 let rows=org_contracts(&c,a,true).unwrap();
 assert_eq!(rows.iter().map(|x|x.pending_fen).sum::<i64>(),org_pending(&c,a).unwrap().org.pending_fen);
}
#[test]fn audit_33_legacy_old_terminate_after_partial(){
 let(c,f,a,_,id,_)=setup_review("unset");add_old(&c,a);
 let n=settle_as(&c,f,None,"old").unwrap();end(&c,id);
 let r=rec(&c,&n,"old");
 assert!(r.is_err(),"legacy with old contract should require confirmation");
}
#[test]fn audit_34_explicit_disabled_new_contract(){
 let(c,f,a,_,id,_)=setup_review("unset");end(&c,id);stop(&c,a);
 assert!(sign(&c,f,a,"2020-01-01",None).is_err());
}
#[test]fn audit_35_new_old_payment_without_registered(){
 let(c,_,_,_,_,_)=setup_review("unset");
 let outside=party(&c,"新建无资格单位","91410000Z","company",Some("6220005555"));
 let farmer=party(&c,"未签农户","341204199301272121","farmer",None);
 add_old(&c,outside);
 let no=settle_as(&c,farmer,None,"").unwrap();
 assert!(rec(&c,&no,"old").is_err(),"paid {:?}",pay_rows(&c,&no));
}



fn bank_tail(c:&Connection,no:&str,tail:Option<&str>)->Result<(),String>{
 record_payment(c,&actor(3,"cashier"),RecordPaymentInput { payee_account_id: None, payer_account_id: test_bank_account(c), expected_account_tail:tail.map(str::to_owned),confirm_terminated:false,settle_no:no.into(),amount_fen:100_000,method:"bank".into(),trade_no:Some("T".into()),account:None,remark:None,operator_id:None}).map(|_|())
}
fn batch_tail(c:&Connection,no:&str,a:i64,tail:&str)->Result<(),String>{
 pay_org_batch(c,&actor(4,"cashier"),OrgPayInput { payee_account_id: None, payer_account_id: test_bank_account(c), expected_account_tail:Some(tail.to_owned()),confirm_terminated:false,org_party_id:a,lines:vec![BatchPayLine{settle_no:no.into(),amount_fen:100000}],method:"bank".into(),total_fen:100000,trade_no:Some("B".into()),operator_id:None,remark:None}).map(|_|())
}
#[test]fn probe_36_same_tail(){
 let(c,_,a,_,_,no)=setup_review("org");
 let tail=org_get(&c,a,None,None).unwrap().unwrap().account_tail.unwrap();
 edit(&c,a,"station_master","bank_account","6229991111").unwrap();
 let r=batch_tail(&c,&no,a,&tail);
 assert!(r.is_err(),"same tail {}, records {:?}",tail,pay_rows(&c,&no));
}
#[test]fn probe_37_different_tail(){
 let(c,_,a,_,_,no)=setup_review("org");
 edit(&c,a,"station_master","bank_account","6229994444").unwrap();
 assert!(batch_tail(&c,&no,a,"1111").is_err());
 assert!(bank_tail(&c,&no,Some("1111")).is_err());
 assert!(pay_rows(&c,&no).is_empty());
}
#[test]fn probe_38_confirmed_org_to_self(){
 let(c,_,_,_,_,no)=setup_review("org");
 designate(&c,&actor(3,"cashier"),DesignateInput{settle_no:no.clone(),payee_choice:"self".into(),org_party_id:None,reason:Some("核对".into())}).unwrap();
 let r=bank_tail(&c,&no,Some("1111"));
 assert!(r.is_err(),"from org screen accepted as {:?}",pay_rows(&c,&no));
}
#[test]fn probe_39_legacy_default_unsigned_registered(){
 let(c,_,a,_,_,_)=setup_review("unset");add_old(&c,a);
 let f=party(&c,"未签农户","341204199301272121","farmer",None);
 edit(&c,f,"station_master","default_agency_method_code","old").unwrap();
 if let Ok(no)=settle_as(&c,f,None,""){
 let s=settle_row(&c,&no);
 let r=rec(&c,&no,"old");
 assert!(s.payee_choice!="org" || r.is_err(),"auto assigned {}, contract {:?}, paid {:?}",s.payee_name,s.contract_id,pay_rows(&c,&no));}
}
#[test]fn probe_40_ui_method_ignored(){
 let(c,f,a,_,_,_)=setup_review("unset");add_old(&c,a);
 if let Ok(no)=settle_as(&c,f,Some("unset"),"old"){
 let s=settle_row(&c,&no);
 assert_eq!(s.payee_party_id,Some(a),"display old, saved {} {:?}",s.payee_choice,s.agency_method_code);}
}
#[test]fn probe_41_after_end_unregistered(){
 let(c,_,_,_,id,no)=setup_review("unset");end(&c,id);
 let outside=party(&c,"新建无资格单位","91410000Z","company",Some("6220005555"));
 add_old(&c,outside);
 assert!(rec(&c,&no,"old").is_err(),"paid {:?}",pay_rows(&c,&no));
}
#[test]fn probe_42_unsigned_missing_contract_batch(){
 let(c,_,a,_,_,_)=setup_review("unset");add_old(&c,a);
 let f=party(&c,"未签农户","341204199301272121","farmer",None);
 edit(&c,f,"station_master","default_agency_method_code","old").unwrap();
 let no=settle_as(&c,f,None,"").unwrap();
 let r=batch_tail(&c,&no,a,"1111");
 assert!(r.is_err(),"paid {:?}",pay_rows(&c,&no));
}
#[test]fn probe_43_direct_self_detail(){
 let(c,f,_,_,_,_)=setup_review("unset");
 let no=settle_ticket(&c,f,100_000,true,Some("self"));
 let fk:String=c.query_row("SELECT pay_no FROM payment_record ORDER BY id DESC LIMIT 1",[],|r|r.get(0)).unwrap();
 if let Ok(rows)=batch_breakdown(&c,&fk,false){ assert!(rows.is_empty(),"non-agency returned {} rows for {}",rows.len(),no); }
}
#[test]fn probe_44_account_holder(){
 let(c,_,a,_,_,no)=setup_review("org");
 edit(&c,a,"station_master","bank_account_name","测试账户新户名").unwrap();
 assert!(batch_tail(&c,&no,a,"1111").is_err(),"holder changed accepted {:?}",pay_rows(&c,&no));
}

#[test]fn probe_45_stale_org_choice(){
 let(c,f,a,b,_,_)=setup_review("org");
 let no=prepare_order(&c,f,300_000,false,None);
 let shown=banghe_lib::orders::load_order_full(&c,&no).unwrap().unwrap().agency_payee_name.unwrap();
 save_contract(&c,&actor(1,"station_master"),ContractSaveInput{farmer_party_id:f,org_party_id:b,effective_date:"2020-01-01".into(),expiry_date:None,agreement_no:None,remark:None,replace:true}).unwrap();
 let res=settle(&c,&actor(3,"cashier"),SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id:Some(a),order_no:no,price_fen_per_ton:30000,package_deduct_01kg:0,moisture_deduct_01kg:0,impurity_deduct_01kg:0,other_deduct_01kg:0,deduction_fee_fen:0,pay_now:false,paid_amount_fen:None,payment_method:"".into(),settler_id:None,price_list_id:None,price_override_reason:None,party_signed:Some(true),grade:None,payee_choice:Some("org".into())});
 if let Ok(Some(r))=res{assert_eq!(r.settlement.payee_party_id,Some(a),"display {shown}, saved {}",r.settlement.payee_name);}
}

