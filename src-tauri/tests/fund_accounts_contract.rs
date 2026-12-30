//! 企业资金账户契约（03 §9.39，迁移 0056）。
//!
//! 守住几件钱的事：
//!  1. 完整账号加密落库（AES-256-GCM，密文 ≠ 明文；解密还原），列表 DTO 只出尾号；
//!  2. 银行转账必须能解析到可用付款账户，付款流水写入 id + 四个快照，且不随档案改名变化；
//!  3. 已发生付款的账户只能停用、不能删除/换号/换支付方式；
//!  4. 每种支付方式至多一个启用中的默认账户（停用即清默认）；现金/微信等自动带出默认；
//!  5. 挂账核销不设资金账户；按账户统计只算有效流水（排除已冲销/跨日跨月）。

use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::fund_accounts::{
    decrypt_account_no, list_accounts, remove_account, resolve_payer, reveal_account, save_account, set_active,
    set_default, FundAccountSaveInput,
};
use banghe_lib::orders::{
    capture, create_order, save_party, settle, CaptureInput, CreateOrderInput, PartySaveInput, SettleInput,
};
use banghe_lib::payments::list_payments;
use banghe_lib::settlements::{record_payment, RecordPaymentInput};

fn db() -> Connection {
    let conn = in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本");
    conn.execute("UPDATE app_setting SET value_json = 'false' WHERE key = 'card_required_on_create'", [])
        .unwrap();
    conn
}

fn admin() -> AuthProfile {
    AuthProfile { id: 1, username: "admin".into(), display_name: "测试站长".into(), role: "station_master".into(), must_change_pwd: false }
}

fn bank_input(name: &str, no: &str) -> FundAccountSaveInput {
    FundAccountSaveInput {
        id: None,
        code: None,
        name: name.into(),
        method_code: "bank".into(),
        bank_account_type: Some("basic".into()),
        bank_name: Some("中国农业银行西华县支行".into()),
        account_name: Some("测试粮站".into()),
        account_no: Some(no.into()),
        is_default: Some(false),
        enabled: Some(true),
        sort_order: None,
        remark: None,
    }
}

fn nonzero_input(name: &str, method: &str, tail: Option<&str>, is_default: bool) -> FundAccountSaveInput {
    FundAccountSaveInput {
        id: None,
        code: None,
        name: name.into(),
        method_code: method.into(),
        bank_account_type: None,
        bank_name: None,
        account_name: Some(name.into()),
        account_no: tail.map(|t| format!("ACC{t}")),
        is_default: Some(is_default),
        enabled: Some(true),
        sort_order: None,
        remark: None,
    }
}

/// 造一张挂账结算单（应 2 400 000 分），返回结算单号
fn credit_ticket(conn: &Connection) -> String {
    let party = save_party(
        conn,
        &admin(),
        PartySaveInput {
            id: None,
            name: Some("张三".into()),
            party_type: Some("farmer".into()),
            id_card_no: Some("341204199301272015".into()),
            phone: None,
            address: None,
            bank_name: None,
            bank_account: None,
            bank_account_name: None,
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
    .expect("建档")
    .id;
    let variety: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    conn.execute(
        "INSERT INTO price_list (variety_id, grade, price_fen_per_ton, effective_from, effective_to, basis, made_by, created_at, created_by)
         VALUES (?1, '一等', 240000, '2026-01-01', '9999-12-31', '测试定价', 1, '2026-01-01T00:00:00.000+08:00', 1)",
        params![variety],
    )
    .unwrap();
    let order_no = create_order(
        conn,
        &admin(),
        CreateOrderInput { fees: None,
            party_id: party,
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
    .expect("制单")
    .order_no;
    for (wt, w) in [("gross", 200000i64), ("tare", 100000i64)] {
        capture(
            conn,
            &admin(),
            CaptureInput {
                order_no: order_no.clone(),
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
        .unwrap();
    }
    let r = settle(
        conn,
        &admin(),
        SettleInput { unload: None, fee_deduction_fen: None,
            payee_account_id: None, payer_account_id: None,
            expected_org_party_id: None,
            order_no,
            price_fen_per_ton: 240000,
            package_deduct_01kg: 0,
            moisture_deduct_01kg: 0,
            impurity_deduct_01kg: 0,
            other_deduct_01kg: 0,
            deduction_fee_fen: 0,
            pay_now: false,
            paid_amount_fen: None,
            payment_method: "".into(),
            settler_id: None,
            price_list_id: None,
            price_override_reason: None,
            party_signed: Some(true),
            grade: None,
            payee_choice: Some("unset".into()),
        },
    )
    .expect("结算")
    .expect("单应存在");
    r.settlement.settle_no
}

fn pay_bank(conn: &Connection, settle_no: &str, amount_fen: i64, trade_no: &str, payer_account_id: Option<i64>) -> Result<(), String> {
    record_payment(
        conn,
        &admin(),
        RecordPaymentInput {
            payee_account_id: None, payer_account_id,
            expected_account_tail: None,
            confirm_terminated: false,
            settle_no: settle_no.into(),
            amount_fen,
            method: "bank".into(),
            trade_no: Some(trade_no.into()),
            account: Some("6222000012345678".into()),
            remark: None,
            operator_id: None,
        },
    )
    .map(|_| ())
}

#[test]
fn bank_account_is_encrypted_and_dto_never_leaks_full_account() {
    let c = db();
    let plain = "6228480000006852";
    let acc = save_account(&c, &admin(), bank_input("农行基本户", plain)).expect("新增银行账户应成功");
    assert_eq!(acc.account_tail.as_deref(), Some("6852"));
    assert_eq!(acc.method_name, "银行转账");

    // 密文 ≠ 明文；解密还原；库里也没有明文列
    let blob: Vec<u8> = c.query_row("SELECT account_no_enc FROM fund_account WHERE id = ?1", params![acc.id], |r| r.get(0)).unwrap();
    assert!(!blob.windows(plain.len()).any(|w| w == plain.as_bytes()), "库里的账号不能是明文");
    assert!(blob.len() > plain.len(), "密文含 nonce + tag");
    assert_eq!(decrypt_account_no(&blob).unwrap(), plain);

    // DTO 序列化只有尾号，没有完整账号字段
    let json = serde_json::to_value(list_accounts(&c).unwrap()).unwrap();
    let row = &json.as_array().unwrap()[0];
    assert_eq!(row["account_tail"], "6852");
    assert!(row.get("account_no").is_none());
    assert!(row.get("account_no_enc").is_none());
    assert!(!row.to_string().contains(plain), "列表不应带出完整账号");

    // 站长显式查看：返回明文并留审计
    assert_eq!(reveal_account(&c, &admin(), acc.id).unwrap(), plain);
    let audited: i64 = c
        .query_row("SELECT COUNT(*) FROM audit_log WHERE action = 'fund_account.reveal'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(audited, 1);
}

#[test]
fn bank_transfer_requires_payer_account_and_writes_immutable_snapshot() {
    let c = db();
    let no = credit_ticket(&c);
    // 尚无任何银行账户：银行转账必须被拦
    let e = pay_bank(&c, &no, 100_000, "T-1", None).unwrap_err();
    assert!(e.contains("银行转账必须选择付款账户"), "{e}");

    let acc = save_account(&c, &admin(), bank_input("农行基本户", "6228480000006852")).unwrap();
    // 不传 id 时：只有一个可用银行账户自动选中
    pay_bank(&c, &no, 100_000, "T-2", None).expect("唯一可用银行账户应自动带出");
    let rows = list_payments(&c, "", "").unwrap();
    let p = rows.last().unwrap();
    assert_eq!(p.payer_account_id, Some(acc.id));
    assert_eq!(p.payer_account_name.as_deref(), Some("农行基本户"));
    assert_eq!(p.payer_bank_name.as_deref(), Some("中国农业银行西华县支行"));
    assert_eq!(p.payer_holder_name.as_deref(), Some("测试粮站"));
    assert_eq!(p.payer_account_tail.as_deref(), Some("6852"));

    // 停用后不能再新增付款，但历史流水快照照常展示
    set_active(&c, &admin(), acc.id, false).unwrap();
    let e = pay_bank(&c, &no, 100_000, "T-3", Some(acc.id)).unwrap_err();
    assert!(e.contains("已停用"), "{e}");
    let rows = list_payments(&c, "", "").unwrap();
    assert_eq!(rows.last().unwrap().payer_account_name.as_deref(), Some("农行基本户"));

    // 停用账户不能删除、不能换号（需先恢复启用再试换号）
    assert!(remove_account(&c, &admin(), acc.id).unwrap_err().contains("只能停用"));
    set_active(&c, &admin(), acc.id, true).unwrap();
    let mut edit_no = bank_input("农行基本户", "6228480000009999");
    edit_no.id = Some(acc.id);
    let e = save_account(&c, &admin(), edit_no).unwrap_err();
    assert!(e.contains("不能直接更换账号"), "{e}");
    // 也不能改支付方式
    let mut edit_method = nonzero_input("农行基本户", "cash", Some("6852"), false);
    edit_method.id = Some(acc.id);
    assert!(save_account(&c, &admin(), edit_method).is_err());

    // 改名允许，历史流水仍显示付款当时的快照名
    let mut rename = bank_input("农行新名称", "");
    rename.id = Some(acc.id);
    rename.account_no = None;
    rename.bank_account_type = Some("basic".into());
    rename.bank_name = Some("中国农业银行西华县支行".into());
    rename.account_name = Some("测试粮站".into());
    let renamed = save_account(&c, &admin(), rename).unwrap();
    assert_eq!(renamed.name, "农行新名称");
    let rows = list_payments(&c, "", "").unwrap();
    assert_eq!(rows.last().unwrap().payer_account_name.as_deref(), Some("农行基本户"), "历史快照不随档案改名");
}

#[test]
fn one_default_per_method_and_disable_clears_default_and_unused_can_delete() {
    let c = db();
    let a = save_account(&c, &admin(), {
        let mut i = bank_input("农行基本户", "6228480000006852");
        i.is_default = Some(true);
        i
    })
    .unwrap();
    let b = save_account(&c, &admin(), bank_input("工行一般户", "6222000000003291")).unwrap();
    assert_eq!(a.is_default, 1);
    let b2 = set_default(&c, &admin(), b.id).unwrap();
    assert_eq!(b2.is_default, 1);
    let accounts = list_accounts(&c).unwrap();
    assert_eq!(accounts.iter().filter(|x| x.method_code == "bank" && x.is_default == 1).count(), 1);
    assert_eq!(accounts.iter().find(|x| x.id == a.id).unwrap().is_default, 0);

    // 停用默认账户会同时清默认标记
    set_active(&c, &admin(), b.id, false).unwrap();
    let accounts = list_accounts(&c).unwrap();
    assert_eq!(accounts.iter().find(|x| x.id == b.id).unwrap().is_default, 0);
    // 停用账户不能设为默认
    assert!(set_default(&c, &admin(), b.id).is_err());
    // 未发生付款的账户可删
    assert_eq!(remove_account(&c, &admin(), b.id).unwrap(), b.code);

    // 非银行账户：不允许填账户性质，同名拒绝
    let bad = FundAccountSaveInput {
        id: None,
        code: None,
        name: "微信".into(),
        method_code: "wechat".into(),
        bank_account_type: Some("basic".into()),
        bank_name: None,
        account_name: None,
        account_no: None,
        is_default: Some(false),
        enabled: Some(true),
        sort_order: None,
        remark: None,
    };
    assert!(save_account(&c, &admin(), bad).is_err());
    assert!(save_account(&c, &admin(), bank_input("农行基本户", "6228480000006852")).is_err(), "同名应拒");
}

#[test]
fn cash_uses_default_account_and_credit_writeoff_has_none_and_stats_exclude_reversed() {
    let c = db();
    let cash = save_account(&c, &admin(), nonzero_input("出纳现金", "cash", None, true)).unwrap();
    let no = credit_ticket(&c);
    record_payment(
        &c,
        &admin(),
        RecordPaymentInput {
            payee_account_id: None, payer_account_id: None,
            expected_account_tail: None,
            confirm_terminated: false,
            settle_no: no.clone(),
            amount_fen: 100_000,
            method: "cash".into(),
            trade_no: None,
            account: None,
            remark: None,
            operator_id: None,
        },
    )
    .expect("现金付款应有默认现金账户");
    let rows = list_payments(&c, "", "").unwrap();
    assert_eq!(rows.last().unwrap().payer_account_id, Some(cash.id));
    assert_eq!(rows.last().unwrap().payer_account_name.as_deref(), Some("出纳现金"));

    // 统计：今日/本月支出含这笔有效流水
    let accounts = list_accounts(&c).unwrap();
    let me = accounts.iter().find(|x| x.id == cash.id).unwrap();
    assert_eq!(me.today_out_fen, 100_000);
    assert_eq!(me.month_out_fen, 100_000);

    // 挂账核销不设资金账户，也不能传付款账户
    assert!(resolve_payer(&c, "credit_writeoff", Some(cash.id)).is_err());
    assert!(resolve_payer(&c, "credit_writeoff", None).unwrap().is_none());
    // 支付方式不匹配
    let e = resolve_payer(&c, "bank", Some(cash.id)).unwrap_err();
    assert!(e.contains("不匹配") || e.contains("银行转账"), "{e}");

    // 冲销后不再计入支出；跨月流水只计入本月之前（改到 2020 年）
    c.execute("UPDATE payment_record SET reversed = 1", []).unwrap();
    assert_eq!(list_accounts(&c).unwrap().iter().find(|x| x.id == cash.id).unwrap().today_out_fen, 0);
    c.execute("UPDATE payment_record SET reversed = 0, paid_at = '2020-01-01T08:00:00.000+08:00'", []).unwrap();
    let me = list_accounts(&c).unwrap().into_iter().find(|x| x.id == cash.id).unwrap();
    assert_eq!((me.today_out_fen, me.month_out_fen), (0, 0));
}
