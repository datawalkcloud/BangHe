//! 工作台录单链路的行为守卫（docs/design/02 §7 M2–M5、03 §3.5 / §4.3）
//!
//! 守的是接上 SQLite 才会犯、纸面 review 看不出来的错：
//!  1. **取号**：单号必须走 seq_counter（§3.5 站点+前缀+年月+流水），两位站码、
//!     月内递增、断电不重号；`uk_order_no` 兜底前服务层就得给出唯一号。
//!  2. **状态机**：毛/皮齐 → to_settle；已结算/已作废的单再称重、再补化验必须拒绝；
//!     重复结算被不变式 6（uk_so_order）拦住并回人话。
//!  3. **复检链**：同单第二次化验，旧报告必须降级、新报告 is_recheck=1 且回首检
//!     （不变式 7 的 uk_qc_effective 会直接拒插，服务层顺序错了就是保存失败）。
//!  4. **结算金额**：货款 = 结算重量 × 单价 ÷ 10000，只在最终取整（03 §3.1 规则 3）；
//!     应付 = 货款 − 扣款；当场结清要同事务落 payment_record（付款台账无出处的洞）。
//!  5. **皮重授权**：放行人必须是在职站长，普通磅员自放行要拒。
//!  6. **证号归并**：SHA-256 fp 唯一建档；改证号撞别人档案要拦。
//!  7. **列表口径**：合计行（summary）只算参与汇总的单，剔除作废/拒收——与看板同源。
//!  8. **作废**：任何状态都能废（02 §F2.3 本版，库里没有磅单红冲）；废一张已结算的单
//!     必须在同事务里撤掉它的结算单（挂账池当场少一笔），而付款流水一行都不许动。
//!
//! 与 masters_contract 同样走内存库 + 真实迁移（种子：station 01、admin(id=1,站长)、
//! 四个默认品种）。AuthProfile 手工构造，和命令层从会话里拿到的是同一形状。

use chrono::Local;
use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::cards::{issue, pool_register, pool_retire, IssueInput, RegisterInput, RetireInput};
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::masters::{save_custom_field, CustomFieldInput, CustomFieldValue};
use banghe_lib::orders::{
    capture, create_order, delete_party, get_party, list_orders, list_parties, list_qc, load_order_full, log_print, open_orders, save_party, save_qc, settlement_of, settle, set_price, void_order, assign_destination,
    party_photo_view, capture_photo_view, set_party_photo, set_party_verified, set_party_phone, update_meta, set_variety, set_party, PII_ID_CARD_VIEW_REASON, party_id_card_view, CaptureInput, CreateOrderInput, OrderFilters, PartyAdjustInput, PartyDeleteInput, PartyPhotoInput, PartyPhoneInput, PartySaveInput, PartyVerifyInput, PrintLogInput, QcIndicatorInput, QcListOpts, PriceAdjustInput, SaveQcInput, SettleInput, VarietyAdjustInput, VoidOrderInput, AssignDestinationInput, UpdateOrderInput,
};
use banghe_lib::settlements::{credits, record_payment, RecordPaymentInput};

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

fn new_party(conn: &Connection, name: &str, idc: &str) -> i64 {
    save_party(
        conn,
        &actor(1, "station_master"),
        PartySaveInput {
            id: None,
            name: Some(name.into()),
            party_type: Some("farmer".into()),
            id_card_no: Some(idc.into()),
            phone: None,
            address: None,
            bank_name: None,
            bank_account: None, bank_account_name: None, default_agency_method_code: None,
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

/// 磅员/化验员/出纳三个工位账号，id 依序落到 2/3/4——测试里硬编码的
/// actor(2..4) 与 user_account 外键从此对齐（weigher_id/inspector_id 都有 FK）。
fn ensure_users(conn: &Connection) {
    for (u, role) in [("w2", "weigher"), ("insp", "inspector"), ("cash", "cashier")] {
        conn.execute(
            "INSERT INTO user_account (username, display_name, password_hash, role, is_active, created_at)
             VALUES (?1, ?1, '!x', ?2, 1, '2026-01-01T00:00:00.000+08:00')",
            params![u, role],
        )
        .unwrap();
    }
}

/// 一条小麦一等价，供结算 price_list_id 外键与"按价目取价"路径使用
fn seed_price(conn: &Connection, variety: i64) -> i64 {
    conn.execute(
        "INSERT INTO price_list (variety_id, grade, price_fen_per_ton, effective_from, effective_to, basis, made_by, created_at, created_by)
         VALUES (?1, '一等', 240000, '2026-01-01', '9999-12-31', '测试定价', 1, '2026-01-01T00:00:00.000+08:00', 1)",
        params![variety],
    )
    .unwrap();
    conn.last_insert_rowid()
}

/// 按指定卡号登记一张空闲在册卡（外来卡在测试里就是"没调这个辅助的卡号"）
fn register_card(conn: &Connection, card_no: &str) {
    pool_register(
        conn,
        &actor(1, "station_master"),
        RegisterInput { card_no: card_no.into(), label: None, remark: None, operator_id: None },
    )
    .expect("登记流转卡应成功");
}

/// 制单默认必须绑一张空闲卡（06 §4.0），所以这套用例每建一张单都先在卡池造一张在册卡。
fn free_card(conn: &Connection) -> String {
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM card", [], |r| r.get(0)).unwrap();
    let card_no = format!("04A2C{n:04X}");
    register_card(conn, &card_no);
    card_no
}

/// 一张"能过磅的单"要先有价：`capture` 在毛重那一捕上有价格闸（02 §F1.4），没价这一捕直接被拒。
///
/// 只在**这个品种还没有任何价**时补一条。已经 seed 过的用例一律不动——好几个用例是"先
/// `seed_price` 再制单"，为的是断言 `price_list_id` 锚到哪一行；多插一行会把那个锚挪到新行上。
fn ensure_price(conn: &Connection, variety: i64) -> i64 {
    let existing: Option<i64> = conn
        .query_row("SELECT id FROM price_list WHERE variety_id = ?1 ORDER BY id LIMIT 1", params![variety], |r| r.get(0))
        .ok();
    existing.unwrap_or_else(|| seed_price(conn, variety))
}

fn create(conn: &Connection, party: i64, variety: i64) -> String {
    ensure_price(conn, variety);
    create_order(
        conn,
        &actor(1, "weigher"),
        CreateOrderInput { fees: None,
            party_id: party,
            variety_id: Some(variety),
            vehicle_no: Some("豫A12345".into()),
            warehouse_id: None,
            slot_id: None,
            remark: None,
            card_no: Some(free_card(conn)),
            allow_no_card: false,
            registered_by: None,
            weight_source: "scale".into(),
            custom_values: None,
        },
    )
    .expect("制单应成功")
    .order_no
}

fn capture_gross(conn: &Connection, no: &str, w: i64) {
    capture(
        conn,
        &actor(2, "weigher"),
        CaptureInput {
            order_no: no.into(),
            weigh_type: "gross".into(),
            weight_01kg: w,
            source: "scale".into(),
            operator_id: None,
            raw_frame: Some("=W1000.0kg ST".into()),
            has_photo: Some(true),
            tare_override: None,
            tare_warning: None,
            frames: Vec::new(),
            tare_confirmed: None,
        },
    )
    .unwrap()
    .expect("单应存在");
}

fn capture_tare(conn: &Connection, no: &str, w: i64, warning: Option<&str>) {
    capture(
        conn,
        &actor(2, "weigher"),
        CaptureInput {
            order_no: no.into(),
            weigh_type: "tare".into(),
            weight_01kg: w,
            source: "scale".into(),
            operator_id: None,
            raw_frame: None,
            has_photo: Some(false),
            tare_override: None,
            tare_warning: warning.map(str::to_string),
            frames: Vec::new(),
            // 回皮人工核对闸（issue #5）：捕皮重须带凭据才落库；helper 默认「已比对首次毛重抓拍」放行
            tare_confirmed: Some("photo_matched".into()),
        },
    )
    .unwrap()
    .expect("单应存在");
}

fn qc_input(no: &str) -> SaveQcInput {
    SaveQcInput {
        order_no: no.into(),
        grade: Some("一等".into()),
        decision: "accept".into(),
        test_method: "nir".into(),
        indicators: vec![QcIndicatorInput {
            code: "moisture".into(),
            name: "水分".into(),
            value_num: Some(1400),
            value_text: None,
            unit: "0.01pct".into(),
            std_value: Some(1400),
            over_std: 0,
        }],
        moisture_deduct_01kg: 0,
        impurity_deduct_01kg: 0,
        inspector_id: None,
        reject_reason: None,
        base_report_id: None,
    }
}

fn accept_qc(conn: &Connection, no: &str) -> banghe_lib::orders::QcReport {
    save_qc(conn, &actor(3, "inspector"), qc_input(no)).unwrap().expect("单应存在")
}

/// 直接拿 Result 的那一条：断言"化验该被闸门拦下"时用（`accept_qc` 会 panic）
fn try_qc(conn: &Connection, no: &str) -> Result<Option<banghe_lib::orders::QcReport>, String> {
    save_qc(conn, &actor(3, "inspector"), qc_input(no))
}

fn latest_price(conn: &Connection) -> i64 {
    conn.query_row("SELECT id FROM price_list ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap()
}

/// 结算辅助。改价事由恒带：`settle` 只在**真改价**时才落这条事由（照价目执行的那一遍落 NULL），
/// 所以带上它不会污染"照价目执行"那几个用例；而给某些没建价目行的品种结算时，正是这道闸门
/// （2026-09-14 起：偏离价目 / 手工定价必须写清事由）要求它。
fn settle_now(conn: &Connection, no: &str, price: i64, pay_now: bool) -> banghe_lib::orders::SettleResult {
    settle(
        conn,
        &actor(4, "cashier"),
        SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,
            order_no: no.into(),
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
            price_list_id: Some(latest_price(conn)),
            price_override_reason: Some("测试结算价".into()),
            party_signed: Some(true),
            grade: None,
            payee_choice: None,
        },
    )
    .unwrap()
    .expect("应可结算")
}

fn filters() -> OrderFilters {
    OrderFilters {
        date_from: None, date_to: None, status: None, variety_id: None, category: None, grade: None, payment_status: None,
        weight_source: None, party_id: None, agency_org_id: None, keyword: None, page: None, page_size: None, sort: None, order: None,
    }
}

// ------------------------------------------------------------------------ 测试

/// 制单必须绑卡（06 §4.0）：读不到卡就不许取号，卡未登记/已注销/还挂着没做完的单都要拦下。
/// 全是接了真刷卡才犯得出来的错——尤其"闸门不过却已经把流水号吃掉了"这一条。
#[test]
fn create_order_binds_a_free_card_or_refuses_the_number() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    let party = new_party(&conn, "卡一", "341204199301272031");
    let ym = Local::now().format("%Y%m").to_string();
    let order_rows = |c: &Connection| c.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get::<_, i64>(0)).unwrap();
    let try_create_allow = |card: Option<&str>, allow_no_card: bool| -> Result<String, String> {
        create_order(
            &conn,
            &actor(1, "weigher"),
            CreateOrderInput { fees: None,
                party_id: party,
                variety_id: Some(xm),
                vehicle_no: None,
                warehouse_id: None,
                slot_id: None,
                remark: None,
                card_no: card.map(str::to_string),
                allow_no_card,
                registered_by: None,
                weight_source: "scale".into(),
            custom_values: None,
            },
        )
        .map(|o| o.order_no)
    };
    // 「取卡并制单」那条路：allow_no_card 一律 false（走的是界面上另一颗按钮，见下面那段）
    let try_create = |card: Option<&str>| try_create_allow(card, false);

    let seq_rows = |c: &Connection| {
        c.query_row("SELECT COUNT(*) FROM seq_counter WHERE prefix_key = ?1", params![format!("BD:01:{ym}")], |r| r.get::<_, i64>(0)).unwrap()
    };
    // 号有没有被白吃要看 `current`：上面那个 `seq_rows` 只在"一行都还没有"那一段有意义，
    // 取过一次号之后那一行就永远在，被拦下的尝试多走一格它也不会动
    let seq_current = |c: &Connection| -> i64 {
        c.query_row("SELECT COALESCE(MAX(current), 0) FROM seq_counter WHERE prefix_key = ?1", params![format!("BD:01:{ym}")], |r| r.get(0)).unwrap()
    };
    // 闸门 1：没刷到卡 —— 连号都不该取
    let e = try_create(None).unwrap_err();
    assert!(e.contains("没刷到流转卡"), "应提示没读到卡，实际：{e}");
    // 闸门 2：外来卡（卡池里没这串号）—— 不做"见卡就发"（06 §4.4 C2）
    let e = try_create(Some("DEADBEEF")).unwrap_err();
    assert!(e.contains("未登记"), "应提示卡未登记，实际：{e}");
    // 闸门 3：注销过的卡不能再拿来开单
    register_card(&conn, "04A2FFFF");
    pool_retire(&conn, &actor(1, "station_master"), RetireInput { card_no: "04A2FFFF".into(), reason: "磨损淘汰".into() })
        .expect("注销应成功");
    let e = try_create(Some("04a2 ffff")).unwrap_err();
    assert!(e.contains("已注销"), "应提示卡已注销，实际：{e}");
    assert_eq!(order_rows(&conn), 0, "被拦下的刷卡不该留下磅单");
    assert_eq!(seq_rows(&conn), 0, "闸门不过时不消耗流水号");

    // 空闲在册卡：制单成功，卡池占用与单据快照同事务对上
    register_card(&conn, "04A21F01");
    let no = try_create(Some(" 04a2-1f01 ")).expect("空闲卡应能制单");
    let (oid, snapshot): (i64, Option<String>) = conn
        .query_row("SELECT id, card_no FROM weigh_order WHERE order_no = ?1", params![&no], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!(snapshot.as_deref(), Some("04A21F01"), "单据侧快照要写归一后的卡号");
    let (card_status, card_order): (String, Option<i64>) = conn
        .query_row("SELECT status, current_order_id FROM card WHERE card_no = '04A21F01'", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!((card_status.as_str(), card_order), ("in_use", Some(oid)), "占用真相在 card 表那一行");
    let issued: i64 = conn
        .query_row("SELECT COUNT(*) FROM audit_log WHERE action='card.issue' AND entity_no='04A21F01'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(issued, 1, "制单绑卡要留一笔发卡痕迹");

    // 闸门 4：这张卡还有没做完的单 —— 一张卡不能同时开两张单，文案要点出挂在哪张单上
    let e = try_create(Some("04A21F01")).unwrap_err();
    assert!(e.contains("还挂着没做完的单") && e.contains(&no), "要说清卡挂在哪个单，实际：{e}");
    assert_eq!(order_rows(&conn), 1, "被拦下的第二次制单不留单");
    assert_eq!(seq_rows(&conn), 1, "被拦下的第二次制单也不该多吃一个号");

    // 它挂着的单到终态却没自动回池（站点关了 card_release_on_terminal）：制单就地收回来再绑
    conn.execute("UPDATE weigh_order SET status = 'settled' WHERE id = ?1", params![oid]).unwrap();
    let no2 = try_create(Some("04A21F01")).expect("挂着终态单的卡应视同空闲");
    let card_order2: Option<i64> = conn
        .query_row("SELECT current_order_id FROM card WHERE card_no = '04A21F01'", [], |r| r.get(0))
        .unwrap();
    assert!(card_order2.is_some() && no2 != no, "卡应换挂到刚制的这张单上");
    let new_snapshot: Option<String> = conn
        .query_row("SELECT card_no FROM weigh_order WHERE order_no = ?1", params![&no2], |r| r.get(0))
        .unwrap();
    assert_eq!(new_snapshot.as_deref(), Some("04A21F01"), "新单要带上这张收回来的卡");
    assert_eq!(
        1,
        conn.query_row("SELECT COUNT(*) FROM weigh_order WHERE order_no = ?1 AND card_no = '04A21F01'", params![&no], |r| r.get::<_, i64>(0))
            .unwrap(),
        "旧单的卡号快照照旧留着：码单已按它印出，占用只跟最后一张单"
    );

    // 单笔退路「无卡制单」（界面上主按钮左边那颗次按钮）：参数还开着也出得了号——读卡器坏了、
    // 卡池见底这类现场救急，不该逼着站长先去改全站参数。
    let no3 = try_create_allow(None, true).expect("无卡制单应能出号");
    let snapshot3: Option<String> = conn
        .query_row("SELECT card_no FROM weigh_order WHERE order_no = ?1", params![&no3], |r| r.get(0))
        .unwrap();
    assert_eq!(snapshot3, None, "无卡制单这一单不该带上任何卡号");
    let note: String = conn
        .query_row(
            "SELECT COALESCE(reason, '') FROM audit_log WHERE action = 'order.create' AND entity_no = ?1",
            params![&no3],
            |r| r.get(0),
        )
        .unwrap();
    assert!(note.contains("无卡制单"), "审计要写明这张走的是无卡退路（事后翻得着是哪几张单），实际：{note}");

    // 它**只**放开"必须刷到卡"这一道闸：卡真带过来了，在册/未注销/没挂着未完成单三道照旧要过，
    // 而且照样拦在取号之前——不吃流水号、不留半张单（与本节开头三道闸同一条口径）
    let before = (order_rows(&conn), seq_current(&conn));
    let e = try_create_allow(Some("DEADBEEF"), true).unwrap_err();
    assert!(e.contains("未登记"), "无卡制单不该顺手放过一张外来卡，实际：{e}");
    assert_eq!(
        (order_rows(&conn), seq_current(&conn)),
        before,
        "走了无卡退路也不许把没过的闸变成一张单号"
    );

    // 补绑入口走的就是发卡那条命令（磅单详情「补绑流转卡」、工作台后台监听发卡同一条 `card_issue`）：
    // 目标单显式给号，闸门与现场发卡一字不差
    register_card(&conn, "04A21F0A");
    let bound = issue(&conn, &actor(1, "weigher"), IssueInput { order_no: Some(no3.clone()), card_no: "04a2 1f0a".into() })
        .expect("无卡单事后能补绑一张空闲卡");
    assert_eq!(bound.order_no, no3, "补绑要落回这张单");
    let (snap4, status4): (Option<String>, String) = conn
        .query_row(
            "SELECT w.card_no, c.status FROM weigh_order w JOIN card c ON c.card_no = w.card_no WHERE w.order_no = ?1",
            params![&no3],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        (snap4.as_deref(), status4.as_str()),
        (Some("04A21F0A"), "in_use"),
        "补绑后单据侧快照与卡池占用要对上（卡号归一大写）"
    );

    // 参数关掉：回到"制单不绑卡、卡事后靠后台监听发"（06 §3 的旧路径）
    conn.execute("UPDATE app_setting SET value_json = 'false' WHERE key = 'card_required_on_create'", []).unwrap();
    try_create(None).expect("关掉参数后无卡也能制单");
}

#[test]
fn create_order_numbers_by_spec_and_snapshots_party() {
    let conn = db();
    let party = new_party(&conn, "张三", "341204199301272015");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();

    let a = create(&conn, party, xm);
    let b = create(&conn, party, xm);
    let ym = Local::now().format("%Y%m").to_string();
    assert_eq!(a, format!("01{ym}000001"), "§3.5：站码2+年月6+流水6，纯数字不带前缀（0026 起）");
    assert_eq!(b, format!("01{ym}000002"), "流水在月内递增");
    let cur: i64 = conn
        .query_row("SELECT current FROM seq_counter WHERE prefix_key = ?1", params![format!("BD:01:{ym}")], |r| r.get(0))
        .unwrap();
    assert_eq!(cur, 2);
    assert_eq!(
        1,
        conn.query_row("SELECT COUNT(*) FROM audit_log WHERE action='order.create' AND entity_no=?1", params![a], |r| r.get::<_, i64>(0)).unwrap(),
        "制单必留审计"
    );

    let o = load_order_full(&conn, &a).unwrap().unwrap();
    assert_eq!(o.status, "registered");
    assert_eq!(o.party_name, "张三");
    assert_eq!(o.variety_name.as_deref(), Some("小麦"));
    assert_eq!(o.variety_code.as_deref(), Some("XM"));
    assert_eq!(o.variety_category.as_deref(), Some("主粮"), "ORDER_SELECT 的新列排在末尾，下标错一位就把别的列当归类发出去");
    assert_eq!(o.id_card_no, "341204199301272015");
    assert_eq!(o.business_date, Local::now().format("%Y-%m-%d").to_string());
    assert!(o.records.as_ref().unwrap().is_empty());
    assert!(o.photos.as_ref().unwrap().is_empty());
    assert_eq!(o.timeline.as_ref().unwrap().len(), 1, "刚制单只有一条取号事件");
}

#[test]
fn weigh_flow_drives_status_and_party_tare() {
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "李四", "341204199301272016");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let no = create(&conn, party, xm);

    capture_gross(&conn, &no, 200000);
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(o.status, "gross_weighed");
    assert_eq!(o.records.as_ref().unwrap().len(), 1);
    assert_eq!(o.records.as_ref().unwrap()[0].seq, 1);
    assert_eq!(o.records.as_ref().unwrap()[0].device_code, "—", "库里没登记地磅，设备列不得编一个");

    capture_tare(&conn, &no, 100000, None);
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(o.status, "to_settle");
    assert_eq!(o.net_weight_01kg, Some(100000));
    assert_eq!(o.weigher_id, Some(2));
    // 抓拍墙按真库口径：photo_attachment_id 还没接，一律"无抓拍"
    let photos = o.photos.as_ref().unwrap();
    assert_eq!(photos.len(), 2);
    assert!(photos.iter().all(|p| p.missing));
    // issue #5 回皮比对依赖 weigh_type 把首次毛重抓拍单独筛出：两张必须一张 gross 一张 tare
    assert!(photos.iter().any(|p| p.weigh_type == "gross"), "抓拍墙应带毛重照片的 weigh_type");
    assert!(photos.iter().any(|p| p.weigh_type == "tare"), "抓拍墙应带皮重照片的 weigh_type");

    let last: Option<i64> = conn.query_row("SELECT last_tare_01kg FROM party WHERE id=?1", params![party], |r| r.get(0)).unwrap();
    assert_eq!(last, Some(100000), "皮重捕获要刷新最近皮重（§9.6 列职责）");

    // 已结算后不得再称重
    settle_now(&conn, &no, 240000, false);
    let e = capture(
        &conn,
        &actor(2, "weigher"),
        CaptureInput { order_no: no.clone(), weigh_type: "gross".into(), weight_01kg: 1, source: "scale".into(), operator_id: None, raw_frame: None, has_photo: None, tare_override: None, tare_warning: None, frames: Vec::new(), tare_confirmed: None },
    )
    .unwrap_err();
    assert!(e.contains("不能再称重"), "拒绝原因要回人话：{e}");
}

/// 回皮（捕皮重）之前单上必须有价（02 §F1.4），毛重那一捕不设价闸。
///
/// 农产品按质论价：毛重那一刻货没卸完、化验没出，价常常定不下来——先过磅收进来，卸货化验后价才谈得准。
/// 所以硬闸从毛重挪到回皮：空车再上磅之前价必须已落在单上，否则回皮这一捕拦下。拦下的只是这一捕：
/// 状态、皮重、净重、轨迹一概不写，填好价再回皮照常有迹可循。
#[test]
fn a_tare_capture_needs_a_price_on_the_order() {
    let conn = db();
    ensure_users(&conn);
    let p = new_party(&conn, "价", "341204199301272099");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    // 这个品种在价目表里没有现行价 → 制单不带价。**制单那一刻不拦**（价是回皮前才要的，
    // 号取不出来才是真卡住现场），毛重那一捕也不拦。
    let no = create_order(
        &conn,
        &actor(1, "weigher"),
        CreateOrderInput { fees: None,
            party_id: p,
            variety_id: Some(xm),
            vehicle_no: None,
            warehouse_id: None,
            slot_id: None,
            remark: None,
            card_no: Some(free_card(&conn)),
            allow_no_card: false,
            registered_by: None,
            weight_source: "scale".into(),
            custom_values: None,
        },
    )
    .expect("没价的单也要制得出来")
    .order_no;

    // ① 没价也能捕毛重：重车先上磅，质量未定，价此刻本就不该卡住收粮
    capture_gross(&conn, &no, 200000);
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert!(o.price_fen_per_ton.is_none(), "制单时该品种没有现行价目，本单不该凭空有价");
    assert_eq!(o.gross_weight_01kg, Some(200000), "没价也收得下毛重");
    assert_eq!(o.status, "gross_weighed");

    // ② 没价就要回皮（捕皮重）→ 价闸拦下这一捕，皮重 / 净重 / 状态 / 轨迹都不写
    let e = capture(
        &conn,
        &actor(2, "weigher"),
        CaptureInput {
            order_no: no.clone(),
            weigh_type: "tare".into(),
            weight_01kg: 100000,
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
    .unwrap_err();
    assert!(e.contains("单价"), "没价的回皮必须被拦下：{e}");
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert!(o.tare_weight_01kg.is_none(), "被拦下的回皮不得写皮重");
    assert!(o.net_weight_01kg.is_none(), "被拦下的回皮不得算净重");
    assert_eq!(o.status, "gross_weighed", "拦下的是这一捕，不推进状态");

    // ③ 现场谈定价（该品种无现行价目 ⇒ 手工定价）→ 回皮照样过，净重算出、推进 to_settle
    set_price(
        &conn,
        &actor(1, "station_master"),
        PriceAdjustInput {
            order_no: no.clone(),
            price_fen_per_ton: 240000,
            price_list_id: None,
            reason: "现场谈的价".into(),
            operator_id: None,
        },
    )
    .unwrap()
    .expect("单应存在");
    capture_tare(&conn, &no, 100000, None);
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(o.net_weight_01kg, Some(100000));
    assert_eq!(o.status, "to_settle");
}

/// 回皮人工核对闸（issue #5 加强）：捕皮重（回皮）必须先经磅员人工核对车牌，否则拦下这一捕。
/// 只拦皮重（毛重首捕无更早画面可比）；无历史抓拍也允许「现场核对」凭据放行。
/// 拦下的是这一捕——状态、皮重、净重、轨迹一概不写；放行后落一条 `weigh.tare_compare` 审计。
#[test]
fn tare_capture_needs_manual_plate_compare() {
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "回皮", "341204199301272033");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    let no = create(&conn, party, xm);
    capture_gross(&conn, &no, 200000);

    // 不带核对凭据捕皮重 → 被拦下
    let e = capture(
        &conn,
        &actor(2, "weigher"),
        CaptureInput {
            order_no: no.clone(),
            weigh_type: "tare".into(),
            weight_01kg: 100000,
            source: "scale".into(),
            operator_id: None,
            raw_frame: None,
            has_photo: None,
            tare_override: None,
            tare_warning: None,
            frames: Vec::new(),
            tare_confirmed: None,
        },
    )
    .unwrap_err();
    assert!(e.contains("人工核对"), "回皮不带核对凭据必须被拦下：{e}");
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert!(o.tare_weight_01kg.is_none(), "被拦下的回皮不得写皮重");
    assert!(o.net_weight_01kg.is_none(), "被拦下的回皮不得算净重");
    assert_eq!(o.status, "gross_weighed", "拦下的是这一捕，不推进到 to_settle");
    assert!(o
        .records
        .as_ref()
        .unwrap()
        .iter()
        .all(|r| r.weigh_type != "tare"), "被拦下的一捕不许留皮重轨迹");

    // 带「现场核对」凭据（无历史抓拍那一档）→ 放行，净重算出，状态推进，落审计
    let o = capture(
        &conn,
        &actor(2, "weigher"),
        CaptureInput {
            order_no: no.clone(),
            weigh_type: "tare".into(),
            weight_01kg: 100000,
            source: "scale".into(),
            operator_id: None,
            raw_frame: None,
            has_photo: None,
            tare_override: None,
            tare_warning: None,
            frames: Vec::new(),
            tare_confirmed: Some("scene_checked".into()),
        },
    )
    .unwrap()
    .expect("单应存在");
    assert_eq!(o.net_weight_01kg, Some(100000));
    assert_eq!(o.status, "to_settle");
    let n: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM audit_log WHERE action = 'weigh.tare_compare' AND entity_no = ?1",
            params![no],
            |r| r.get(0),
        )
        .unwrap();
    assert!(n >= 1, "回皮核对通过后应留一条 weigh.tare_compare 审计：实际 {n}");

    // 非法凭据（既非 photo_matched 也非 scene_checked）→ 同样拦下，不给空转后门
    let e = capture(
        &conn,
        &actor(2, "weigher"),
        CaptureInput {
            order_no: no.clone(),
            weigh_type: "tare".into(),
            weight_01kg: 100000,
            source: "scale".into(),
            operator_id: None,
            raw_frame: None,
            has_photo: None,
            tare_override: None,
            tare_warning: None,
            frames: Vec::new(),
            tare_confirmed: Some("随便".into()),
        },
    )
    .unwrap_err();
    assert!(e.contains("人工核对"), "非法核对凭据不得放行：{e}");
}

/// 皮重偏差超容差不再拦下：数据照常有效，捕获成功并自动记一条警示（无授权人），基准不被污染。
#[test]
fn tare_over_tolerance_still_captures_and_warns() {
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "王五", "341204199301272017");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    let no = create(&conn, party, xm);
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None); // 首次无基准 → 放行并记为最近皮重 100000

    // 第二次皮重 150000 偏离基准 50%（远超 3% 容差），未带任何客户端文案 → 服务端仍放行，自动生成警示
    capture_tare(&conn, &no, 150000, None);
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    let warn = o.tare_override_reason.expect("超容差皮重必须留醒目警示");
    assert!(warn.contains("容差"), "警示要写清超容差：{warn}");
    assert!(warn.contains("50.0%"), "自动生成文案要算出偏差比例：{warn}");
    assert_eq!(o.tare_override_by, None, "不再有授权人，此列恒空");
    assert_eq!(o.status, "to_settle", "捕获照常推进状态，不因超容差被卡住");

    // 审计留痕，且 authorized_by 为空（不再要求站长授权）
    let authorized_by: Option<i64> = conn
        .query_row("SELECT authorized_by FROM audit_log WHERE action='tare.override' AND entity_no=?1", params![no], |r| r.get(0))
        .unwrap();
    assert_eq!(authorized_by, None, "警示是自动记录，不存在授权人");

    // 超容差的皮重不得污染基准：last_tare 仍是 100000
    let base: i64 = conn.query_row("SELECT last_tare_01kg FROM party WHERE id=?1", params![party], |r| r.get(0)).unwrap();
    assert_eq!(base, 100000, "超容差皮重不得改写最近皮重基准");
}

#[test]
fn qc_recheck_chain_and_reject_flow() {
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "赵六", "341204199301272018");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    let no = create(&conn, party, xm);

    let first = accept_qc(&conn, &no);
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(o.status, "qc_done");
    assert_eq!(o.grade.as_deref(), Some("一等"));
    assert_eq!(o.inspector_id, Some(3));

    // 再录 = 复检：旧报告降级、新报告回首检；uk_qc_effective 逼着必须同事务降级
    let second = save_qc(
        &conn,
        &actor(3, "inspector"),
        SaveQcInput {
            order_no: no.clone(),
            grade: Some("二等".into()),
            decision: "accept".into(),
            test_method: "lab".into(),
            indicators: vec![QcIndicatorInput { code: "moisture".into(), name: "水分".into(), value_num: Some(1500), value_text: None, unit: "0.01pct".into(), std_value: Some(1400), over_std: 1 }],
            moisture_deduct_01kg: 300,
            impurity_deduct_01kg: 50,
            inspector_id: None,
            reject_reason: None,
            base_report_id: None,
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(second.is_recheck, 1);
    assert_eq!(second.first_report_id, Some(first.id));
    let eff: i64 = conn.query_row("SELECT COUNT(*) FROM qc_report WHERE order_id=?1 AND is_effective=1", params![o.id], |r| r.get(0)).unwrap();
    assert_eq!(eff, 1, "同单同时刻唯一有效报告（不变式 7）");
    assert_eq!(o.qc_report_id, Some(first.id)); // 前一次读的旧值，仅用于对照 id
    let o2 = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(o2.qc_report_id, Some(second.id));
    assert_eq!(second.indicators[0].over_std, 1);

    // 拒收要理由；拒收后进 rejected；复检接收要恢复流转（不能永久卡死）
    let e = save_qc(
        &conn,
        &actor(3, "inspector"),
        SaveQcInput { order_no: no.clone(), grade: None, decision: "reject".into(), test_method: "visual".into(), indicators: vec![], moisture_deduct_01kg: 0, impurity_deduct_01kg: 0, inspector_id: None, reject_reason: None, base_report_id: None },
    )
    .unwrap_err();
    assert!(e.contains("理由") || e.contains("指标"), "先卡理由/指标必填：{e}");
    let rej = save_qc(
        &conn,
        &actor(3, "inspector"),
        SaveQcInput {
            order_no: no.clone(),
            grade: None,
            decision: "reject".into(),
            test_method: "visual".into(),
            indicators: vec![QcIndicatorInput { code: "odor".into(), name: "气味".into(), value_num: None, value_text: Some("霉变".into()), unit: "text".into(), std_value: None, over_std: 1 }],
            moisture_deduct_01kg: 0,
            impurity_deduct_01kg: 0,
            inspector_id: None,
            reject_reason: Some("霉变超上限，拒收退粮".into()),
            base_report_id: None,
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(rej.decision, "reject");
    assert_eq!(load_order_full(&conn, &no).unwrap().unwrap().status, "rejected");
    accept_qc(&conn, &no);
    assert_eq!(load_order_full(&conn, &no).unwrap().unwrap().status, "qc_done", "拒收后复检接收要恢复流转");

    // qc_list 关键字（工作台按单号回查）
    let rows = list_qc(&conn, &QcListOpts { keyword: Some(no.clone()) }).unwrap();
    assert!(rows.len() >= 3, "该单历次化验（含降级旧报告）都能按单号查到");
    assert!(rows.iter().all(|r| r.order_no == no));
    // 待检队列已改由 qc::qc_queue 真接库，守卫在 tests/qc_contract.rs
}

#[test]
fn settle_math_and_money_trail() {
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "孙七", "341204199301272019");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let no = create(&conn, party, xm);
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None); // net = 100000 (10 t)

    // 单价 240000 分/吨 → 全额货款 2400000 分；扣袋重 4000 → 结算重 96000 → 2304000
    let r = settle(
        &conn,
        &actor(4, "cashier"),
        SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,
            order_no: no.clone(),
            price_fen_per_ton: 240000,
            package_deduct_01kg: 4000,
            moisture_deduct_01kg: 0,
            impurity_deduct_01kg: 0,
            other_deduct_01kg: 0,
            deduction_fee_fen: 5000,
            pay_now: false,
            paid_amount_fen: None,
            payment_method: "cash".into(),
            settler_id: None,
            price_list_id: Some(latest_price(&conn)),
            price_override_reason: None,
            party_signed: Some(false),
            grade: None,
            payee_choice: None,
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(r.order.settlement_weight_01kg, Some(96000));
    assert_eq!(r.order.goods_amount_fen, Some(2304000));
    assert_eq!(r.order.payable_amount_fen, Some(2299000), "应付 = 货款 − 扣款");
    assert_eq!(r.settlement.payment_status, "unpaid");
    assert_eq!(r.settlement.settle_no, format!("01{}000001", Local::now().format("%Y%m")), "结算单号与磅单同形：纯数字、无前缀");
    assert_eq!(r.settlement.orders[0].order_no, no);
    assert_eq!(r.order.status, "settled");
    assert_eq!(r.order.payment_status, "unpaid");
    // 挂账进 v_payable → 看板告警查得到（真库联动，不用第二轮对数）
    let in_payable: i64 = conn.query_row("SELECT COUNT(*) FROM v_payable WHERE settle_no=?1", params![r.settlement.settle_no], |r| r.get(0)).unwrap();
    assert_eq!(in_payable, 1);

    // 重复结算必须拒（不变式 6）
    let e = settle(
        &conn,
        &actor(4, "cashier"),
        SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,
            order_no: no.clone(), price_fen_per_ton: 240000, package_deduct_01kg: 0, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0,
            other_deduct_01kg: 0, deduction_fee_fen: 0, pay_now: true, payment_method: "cash".into(), paid_amount_fen: None, settler_id: None,
            price_list_id: Some(latest_price(&conn)), price_override_reason: None, party_signed: None,
            grade: None,
            payee_choice: None,
        },
    )
    .unwrap_err();
    assert!(e.contains("重复结算"), "回人话：{e}");

    // 手填单价偏离价目表却不写事由 → **照常放行**（2026-09-14 起改口径：改价事由是选填）。
    // 写了才随结算留痕，不写那列就落 NULL——票面照出，"凭什么"留给事后解释。
    let no2 = create(&conn, party, xm);
    capture_gross(&conn, &no2, 200000);
    capture_tare(&conn, &no2, 100000, None);
    let settle_no2 = |reason: Option<&str>| SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,
        order_no: no2.clone(), price_fen_per_ton: 250000, package_deduct_01kg: 0, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0,
        other_deduct_01kg: 0, deduction_fee_fen: 0, pay_now: true, payment_method: "cash".into(), paid_amount_fen: None, settler_id: None,
        price_list_id: None, price_override_reason: reason.map(str::to_string), party_signed: None,
        grade: None,
        payee_choice: None,
    };
    let r3 = settle(&conn, &actor(4, "cashier"), settle_no2(None)).unwrap().unwrap();
    assert_eq!(r3.order.price_fen_per_ton, Some(250000), "偏离价目也放行：改价事由是选填");
    assert_eq!(r3.order.price_override_reason, None, "没写事由就不该凭空冒出一句");
    assert_eq!(r3.order.status, "settled");

    // 当场结清（写清事由）：付款流水同事务落，FK 单号同 seq_counter
    let no3 = create(&conn, party, xm);
    capture_gross(&conn, &no3, 200000);
    capture_tare(&conn, &no3, 100000, None);
    let r2 = settle(
        &conn,
        &actor(4, "cashier"),
        SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,
            order_no: no3.clone(), price_fen_per_ton: 250000, package_deduct_01kg: 0, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0,
            other_deduct_01kg: 0, deduction_fee_fen: 0, pay_now: true, payment_method: "wechat".into(), paid_amount_fen: None, settler_id: None,
            price_list_id: None, price_override_reason: Some("当日市场价上浮，站长口头确认".into()), party_signed: Some(true),
            grade: None,
            payee_choice: None,
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(r2.order.paid_amount_fen, 2500000);
    assert_eq!(r2.order.payment_status, "paid");
    let pay: (String, i64, String) = conn
        .query_row("SELECT pay_no, amount_fen, method FROM payment_record WHERE settlement_id=?1", params![r2.settlement.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap();
    assert_eq!(pay.1, 2500000);
    assert_eq!(pay.2, "wechat");
    assert!(pay.0.starts_with(&format!("01{}", Local::now().format("%Y%m"))), "付款流水号同样纯数字、无前缀：{}", pay.0);
    let audits: Vec<String> = {
        let mut st = conn.prepare("SELECT action FROM audit_log WHERE entity_no IN (?1,?2) ORDER BY id").unwrap();
        st.query_map(params![r2.settlement.settle_no, pay.0], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert!(audits.contains(&"settle.create".to_string()) && audits.contains(&"pay.record".to_string()));
}

#[test]
fn party_id_card_fingerprint_merges_and_blocks_duplicates() {
    let conn = db();
    let a = new_party(&conn, "钱一", "341204199301272020");
    // 同证号再建 → 拒，且报错带原档案姓名
    let e = save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput { id: None, name: Some("钱一复制".into()), party_type: Some("farmer".into()), id_card_no: Some("341204199301272020".into()), ..empty_party_input() },
    )
    .unwrap_err();
    assert!(e.contains("钱一") && e.contains("已建档"), "{e}");

    // fp 必须落库且是证号 SHA-256 小写十六进制
    let fp: String = conn.query_row("SELECT id_card_no_fp FROM party WHERE id=?1", params![a], |r| r.get(0)).unwrap();
    assert_eq!(fp.len(), 64);
    // 编辑：手机号、读卡核验标记
    save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput { id: Some(a), name: None, party_type: None, id_card_no: None, phone: Some("13800000000".into()), address: None, bank_name: None, bank_account: None, bank_account_name: None, default_agency_method_code: None, credit_limit_fen: None, default_warehouse_id: None, default_vehicle_no: None, last_tare_01kg: None, remark: None, id_card_verified: Some(1), status: None, custom_values: None, operator_id: None },
    )
    .unwrap();
    let p = get_party(&conn, a).unwrap().unwrap();
    assert_eq!(p.party.phone, "13800000000");
    assert_eq!(p.party.id_card_verified, 1);
    assert_eq!(p.credit_fen, 0);
    assert!(p.recent.is_empty());

    // 检索：姓名/证号后 4 位/手机号 都走 listParties 海堆
    assert!(list_parties(&conn, "钱一", None).unwrap().iter().any(|x| x.id == a));
    assert!(list_parties(&conn, "2020", None).unwrap().iter().any(|x| x.id == a), "证号后 4 位可检索（与 mock 海堆同口径）");
    assert!(list_parties(&conn, "13800000000", None).unwrap().iter().any(|x| x.id == a));
    assert!(list_parties(&conn, "查无此人", None).unwrap().is_empty());
}

/// 一人一号（02 §F3.1）：建档与改档都要先查后写，报错点出既有档案姓名；
/// 没填电话的两份档案不得互相顶掉（空号一律 NULL）。
#[test]
fn party_phone_is_unique_and_names_the_conflicting_archive() {
    let conn = db();
    let a = new_party(&conn, "孙大娘", "341221198203150011");
    save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput { id: Some(a), phone: Some("138-0013 8000".into()), ..empty_party_input() },
    )
    .unwrap();
    assert_eq!(get_party(&conn, a).unwrap().unwrap().party.phone, "13800138000", "入库前归一：去空白与 `-`");

    // 建档撞上别人的号：报错带原档案姓名
    let e = save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput {
            name: Some("李二".into()),
            party_type: Some("farmer".into()),
            id_card_no: Some("341221198203150029".into()),
            phone: Some("13800138000".into()),
            ..empty_party_input()
        },
    )
    .unwrap_err();
    assert!(e.contains("孙大娘") && e.contains("13800138000"), "{e}");

    // 改档撞上别人的号：同样拦，且这条档案没被写花
    let b = new_party(&conn, "王三", "341221198203150030");
    let e = save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput { id: Some(b), phone: Some("138 0013-8000".into()), ..empty_party_input() },
    )
    .unwrap_err();
    assert!(e.contains("孙大娘"), "写法不同（带空格/横线）也要认出来：{e}");
    assert_eq!(get_party(&conn, b).unwrap().unwrap().party.phone, "", "拦下来就不能留下一半结果");

    // 自己的号原样再存一次（顺带改备注）不该误伤自己
    save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput {
            id: Some(a),
            phone: Some("13800138000".into()),
            remark: Some("常年供粮".into()),
            ..empty_party_input()
        },
    )
    .unwrap();

    // 空号不占唯一位：清空电话＝没填电话，第二户照样建得出来
    save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput { id: Some(b), phone: Some("".into()), ..empty_party_input() },
    )
    .unwrap();
    let c = new_party(&conn, "赵四", "34122119820315004X");
    save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput { id: Some(c), phone: Some("  ".into()), ..empty_party_input() },
    )
    .unwrap();
    let nulls: i64 = conn
        .query_row("SELECT COUNT(*) FROM party WHERE phone_enc IS NULL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(nulls, 2, "空电话必须存 NULL，否则 `uk_party_phone` 会把第二户顶掉：{nulls}");
}

/// 磅房身份卡那一格就地改电话（02 §F3.1）。开一条窄更新命令而不是复用 `party_save`，全部
/// 价值在于审计要说得出"谁、把哪个号、改成了哪个号"——`party.update` 那句 `reason = None`，
/// 事后翻审计问不出来，而改电话在磅房恰恰是高频且要对得上人的动作。
///
/// 钉住四件事：① 只动电话这一列（表单默认值不许被顺手带回去），且 `updated_by` 要落款；
/// ② 归一后同值算空操作，连 `updated_at` 都不许顶新、审计里不许有没发生的修改；③ 清空一律
/// NULL，且在审计里看得见"改没了"；④ 撞号点名占用方，拦下来之后这条档案一寸没被写花。
#[test]
fn narrow_phone_update_writes_only_the_phone_and_audits_old_and_new() {
    let conn = db();
    ensure_users(&conn);
    let a = new_party(&conn, "邱伯利", "34120419700101001X");
    save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput { id: Some(a), address: Some("阜阳市颍泉区邵营镇".into()), ..empty_party_input() },
    )
    .unwrap();
    let code: String = conn
        .query_row("SELECT code FROM party WHERE id = ?1", params![a], |r| r.get(0))
        .unwrap();
    let phone_of = |conn: &Connection, id: i64| -> Option<String> {
        conn.query_row("SELECT CAST(phone_enc AS TEXT) FROM party WHERE id = ?1", params![id], |r| r.get(0))
            .unwrap()
    };
    let stamp = |conn: &Connection| -> Option<String> {
        conn.query_row("SELECT updated_at FROM party WHERE id = ?1", params![a], |r| r.get(0)).unwrap()
    };
    let signed_by = |conn: &Connection| -> Option<i64> {
        conn.query_row("SELECT updated_by FROM party WHERE id = ?1", params![a], |r| r.get(0)).unwrap()
    };
    let lines = |conn: &Connection| -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM audit_log WHERE action='party.phone.update' AND entity_no=?1",
            params![&code],
            |r| r.get(0),
        )
        .unwrap()
    };
    let last_reason = |conn: &Connection| -> String {
        conn.query_row(
            "SELECT reason FROM audit_log WHERE action='party.phone.update' AND entity_no=?1 ORDER BY id DESC LIMIT 1",
            params![&code],
            |r| r.get::<_, Option<String>>(0).map(|s| s.unwrap_or_default()),
        )
        .unwrap()
    };
    let weigher = actor(2, "weigher");
    let set = |phone: &str| PartyPhoneInput { party_id: a, phone: phone.into(), operator_id: None };

    // ② 空操作：这一户本来就没登记电话，再存一次"只有分隔符"等于没改
    let before = stamp(&conn);
    set_party_phone(&conn, &weigher, set("  -  ")).unwrap();
    assert_eq!(phone_of(&conn, a), None, "归一后为空一律 NULL，不落一个和「没填」长得一样的空串");
    assert_eq!(stamp(&conn), before, "本来就是空电话，这一刷不该顶新更新时间");
    assert_eq!(lines(&conn), 0, "审计里不许有没发生的修改");

    // ① 正常改：只写 phone_enc，另带落款
    set_party_phone(&conn, &weigher, set("138 0013-8000")).unwrap();
    assert_eq!(phone_of(&conn, a).as_deref(), Some("13800138000"), "入库前归一，与 0013 迁移同一形状");
    assert_eq!(
        conn.query_row::<String, _, _>("SELECT address FROM party WHERE id = ?1", params![a], |r| r.get(0))
            .unwrap(),
        "阜阳市颍泉区邵营镇",
        "窄更新只写电话那一列：表单默认值不许被顺手带回去"
    );
    assert_eq!(signed_by(&conn), Some(2), "`party_save` 连 updated_by 都不写，窄更新必须补上落款");
    assert_eq!(last_reason(&conn), "联系电话 — → 13800138000", "改前改后都要说得出，空号写作 —");

    // ② 写法不同、号码相同：仍然是空操作，不该再顶一条审计
    let stamp2 = stamp(&conn);
    set_party_phone(&conn, &weigher, set("138-0013-8000")).unwrap();
    assert_eq!(stamp(&conn), stamp2, "归一后同值就是没改");
    assert_eq!(lines(&conn), 1);

    // ④ 撞号：点名占用方，且拦下来之后这条档案一寸没被写花
    let b = new_party(&conn, "孙大娘", "34120419700101002X");
    set_party_phone(
        &conn,
        &weigher,
        PartyPhoneInput { party_id: b, phone: "13900002222".into(), operator_id: None },
    )
    .unwrap();
    let e = set_party_phone(&conn, &weigher, set("139 0000 2222")).unwrap_err();
    assert!(e.contains("孙大娘"), "报错要点名是哪张档案占着这个号：{e}");
    assert_eq!(phone_of(&conn, a).as_deref(), Some("13800138000"), "拦下来就不能留下一半结果");
    assert_eq!(lines(&conn), 1);

    // ③ 清空：落 NULL，且审计里看得见"改没了"而不是看不见这一笔
    set_party_phone(&conn, &weigher, set("")).unwrap();
    assert_eq!(phone_of(&conn, a), None);
    assert_eq!(last_reason(&conn), "联系电话 13800138000 → —");

    // 已经不存在的档案：拒，且不说出半个号码
    conn.execute("UPDATE party SET deleted_at = '2026-01-01T00:00:00' WHERE id = ?1", params![b])
        .unwrap();
    let e = set_party_phone(
        &conn,
        &weigher,
        PartyPhoneInput { party_id: b, phone: "13700007777".into(), operator_id: None },
    )
    .unwrap_err();
    assert!(e.contains("不存在或已删除"), "软删的档案不该还能改号：{e}");
}

/// 建档最低要求＝姓名 + 证号与电话至少一个（02 §F3.1）：没带卡的临时户留个电话也得建得下来，
/// 此时证号列存 NULL（不是空串）、核验标记一律 0；两样都空才拦。
#[test]
fn phone_only_party_archives_are_allowed_and_stay_distinct() {
    let conn = db();
    let e = save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput { name: Some("临时户".into()), party_type: Some("farmer".into()), ..empty_party_input() },
    )
    .unwrap_err();
    assert!(e.contains("至少填一个"), "证号与电话都空要拦下：{e}");

    let a = save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput {
            name: Some("临时户".into()),
            party_type: Some("farmer".into()),
            phone: Some("13900001111".into()),
            // 这一刻根本没有证号可读，即便调用方把核验标记带过来也不该认账
            id_card_verified: Some(1),
            ..empty_party_input()
        },
    )
    .expect("只填电话应当建得档")
    .id;
    let p = get_party(&conn, a).unwrap().unwrap().party;
    assert_eq!(p.id_card_no, "");
    assert_eq!(p.id_card_verified, 0, "没证号谈不上已核验");
    let (enc_null, fp_null): (bool, bool) = conn
        .query_row(
            "SELECT id_card_no_enc IS NULL, id_card_no_fp IS NULL FROM party WHERE id = ?1",
            params![a],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert!(enc_null && fp_null, "空证号必须存 NULL，不能落一个和「没填」长得一样的空串");
    assert!(list_parties(&conn, "13900001111", None).unwrap().iter().any(|x| x.id == a), "电话就是搜人的抓手");

    // 无证号的档案之间不该被 fp 误认成同一人（NULL 不参与唯一约束）
    save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput {
            name: Some("另一临时户".into()),
            party_type: Some("farmer".into()),
            phone: Some("13900002222".into()),
            ..empty_party_input()
        },
    )
    .expect("第二张只填电话的档案照样建得出来");
}

/// 读卡核对通过就当场把「已核验」写进档案（02 §F3.1）。档案详情页这一刷没有"保存"按钮可等，
/// 只补照片不写标记的话那行「未核验」会一直挂着——核对等于白做。
///
/// 守的是后端重算的那道闸：卡面证号逐字对得上才写，对不上连审计都不许留；
/// 已经是 1 的再刷一次是空操作（与"清除一张本来就没有的照片"同口径，审计里不许有没发生的修改）。
#[test]
fn card_verify_writes_the_flag_only_on_an_exact_id_match() {
    let conn = db();
    let a = new_party(&conn, "张三", "34122119800101001X");
    let code: String = conn
        .query_row("SELECT code FROM party WHERE id = ?1", params![a], |r| r.get(0))
        .unwrap();
    let verified = |conn: &Connection| get_party(conn, a).unwrap().unwrap().party.id_card_verified;
    let lines = |conn: &Connection| {
        conn.query_row(
            "SELECT COUNT(*) FROM audit_log WHERE action='party.verify' AND entity_no=?1",
            params![&code],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
    };

    // 别人的证件按在这张档案上：不写标记，也不留一条核验痕迹
    let e = set_party_verified(
        &conn,
        &actor(1, "station_master"),
        PartyVerifyInput { party_id: a, id_card_no: "34122119800101002X".into(), operator_id: None },
    )
    .unwrap_err();
    assert!(e.contains("不一致"), "对不上要说出为什么：{e}");
    assert_eq!(verified(&conn), 0);
    assert_eq!(lines(&conn), 0, "没核上的这一刷不该进审计");

    // 卡面带小写 x 与前后空格：归一后就是同一张证（与前端 matchParty、party_save 同一形状）
    set_party_verified(
        &conn,
        &actor(1, "station_master"),
        PartyVerifyInput { party_id: a, id_card_no: " 34122119800101001x".into(), operator_id: None },
    )
    .unwrap();
    assert_eq!(verified(&conn), 1, "核对通过就得当场标成已核验");
    assert_eq!(lines(&conn), 1, "升级必须留下一条说得出来源的审计");

    set_party_verified(
        &conn,
        &actor(1, "station_master"),
        PartyVerifyInput { party_id: a, id_card_no: "34122119800101001X".into(), operator_id: None },
    )
    .unwrap();
    assert_eq!(lines(&conn), 1, "第二次核对是空操作，不该顶出一条没发生的修改");

    // 只留电话建档的档案压根没证号：无从比起，拒得说出原因，标记一寸不动
    let b = save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput {
            name: Some("临时户".into()),
            party_type: Some("farmer".into()),
            phone: Some("13900003333".into()),
            ..empty_party_input()
        },
    )
    .unwrap()
    .id;
    let e = set_party_verified(
        &conn,
        &actor(1, "station_master"),
        PartyVerifyInput { party_id: b, id_card_no: "34122119800101001X".into(), operator_id: None },
    )
    .unwrap_err();
    assert!(e.contains("没登记证件号"), "无证号的档案要拒得说出原因：{e}");
    assert_eq!(get_party(&conn, b).unwrap().unwrap().party.id_card_verified, 0);
}

/// 档案删除的三条口径：未挂单可软删（行留在库里、活档查询不再可见）；挂过磅单拒删并
/// 点明引用数；软删档不再占用证号/电话唯一位（0038 部分索引，验收就在这一条）。
#[test]
fn party_delete_is_soft_and_refuses_referenced_archives() {
    let conn = db();
    let me = actor(1, "station_master");

    let a = new_party(&conn, "删得掉的", "110101199001010011");
    let gone = delete_party(&conn, &me, PartyDeleteInput { party_id: a, operator_id: None }).expect("从未挂单的档案应可删除");
    assert_eq!(gone.id, a);
    let live: i64 = conn.query_row("SELECT COUNT(*) FROM party WHERE id = ?1 AND deleted_at IS NULL", params![a], |r| r.get(0)).unwrap();
    assert_eq!(live, 0, "软删后活档口径应查不到");
    let kept: i64 = conn.query_row("SELECT COUNT(*) FROM party WHERE id = ?1 AND status = 'disabled'", params![a], |r| r.get(0)).unwrap();
    assert_eq!(kept, 1, "行应留在库里并置停用");
    assert!(list_parties(&conn, "删得掉的", None).unwrap().iter().all(|p| p.id != a), "列表不该再看见删掉的档案");
    assert!(get_party(&conn, a).unwrap().is_none(), "详情也不该再返回删掉的档案");

    // 同证号同电话重新建档：唯一索引若没带 deleted_at IS NULL，这里会撞裸 SQLite 错
    let mut again = empty_party_input();
    again.name = Some("删得掉的".into());
    again.party_type = Some("farmer".into());
    again.id_card_no = Some("110101199001010011".into());
    again.phone = Some("13900000001".into());
    let reborn = save_party(&conn, &me, again).expect("软删后同证号应能重新建档");
    assert_ne!(reborn.id, a);

    // 挂过磅单的档案 → 拒删、行原样、报出引用数并引导停用
    let b = new_party(&conn, "删不掉的", "11010119900101002X");
    let variety: i64 = conn.query_row("SELECT id FROM grain_variety LIMIT 1", [], |r| r.get(0)).unwrap();
    conn.execute(
        "INSERT INTO weigh_order (order_no, station_id, business_date, status, party_id, variety_id, registered_by, registered_at, created_at, created_by)
         VALUES ('B-DEL-REF', 1, '2026-01-01', 'draft', ?1, ?2, 1, '2026-01-01T00:00:00.000+08:00', '2026-01-01T00:00:00.000+08:00', 1)",
        params![b, variety],
    )
    .unwrap();
    let e = delete_party(&conn, &me, PartyDeleteInput { party_id: b, operator_id: None }).expect_err("挂过磅单的档案应拒删");
    assert!(e.contains("磅单 1 条") && e.contains("停用"), "拒删要点名引用并引导停用：{e}");
    let still: i64 = conn.query_row("SELECT COUNT(*) FROM party WHERE id = ?1 AND deleted_at IS NULL", params![b], |r| r.get(0)).unwrap();
    assert_eq!(still, 1, "拒删后档案应原样");

    // 成功与拒绝都留审计，拒绝那条带原因
    let ok_audit: i64 = conn
        .query_row("SELECT COUNT(*) FROM audit_log WHERE action = 'party.delete' AND entity_no = ?1 AND reason LIKE '删除档案%'", params![gone.code], |r| r.get(0))
        .unwrap();
    assert_eq!(ok_audit, 1);
    let rej_audit: i64 = conn
        .query_row("SELECT COUNT(*) FROM audit_log WHERE action = 'party.delete' AND reason LIKE '%已拒绝删除%'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rej_audit, 1);
}

fn empty_party_input() -> PartySaveInput {
    PartySaveInput {
        id: None, name: None, party_type: None, id_card_no: None, phone: None, address: None, bank_name: None,
        bank_account: None, bank_account_name: None, default_agency_method_code: None, credit_limit_fen: None, default_warehouse_id: None, default_vehicle_no: None,
        last_tare_01kg: None, remark: None, id_card_verified: None, status: None, custom_values: None, operator_id: None,
    }
}

#[test]
fn list_orders_summary_excludes_unsettled_and_filters() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let p1 = new_party(&conn, "甲", "341204199301272021");
    let p2 = new_party(&conn, "乙", "341204199301272022");
    // 三张完成单（两张挂账、一张结清）+ 一张作废 + 一张在途
    let n1 = create(&conn, p1, xm);
    capture_gross(&conn, &n1, 200000);
    capture_tare(&conn, &n1, 100000, None);
    settle_now(&conn, &n1, 240000, false);
    let n2 = create(&conn, p2, xm);
    capture_gross(&conn, &n2, 300000);
    capture_tare(&conn, &n2, 100000, None);
    settle_now(&conn, &n2, 240000, true);
    let n3 = create(&conn, p1, xm);
    conn.execute("UPDATE weigh_order SET status='voided', voided_at=registered_at, voided_by=1, void_reason='测试作废' WHERE order_no=?1", params![n3]).unwrap();
    let open = create(&conn, p1, xm);

    let all = list_orders(&conn, &filters()).unwrap();
    assert_eq!(all.total, 4, "作废单也在台账（可筛掉），但不进汇总");
    assert_eq!(all.summary.count, 2, "summary 只算参与汇总的单");
    assert_eq!(all.summary.net_01kg, 100000 + 200000);
    assert_eq!(all.summary.payable_fen, 2400000 + 4800000);

    let mut f_reg = filters();
    f_reg.status = Some("registered".into());
    let only_reg = list_orders(&conn, &f_reg).unwrap();
    assert_eq!(only_reg.total, 1, "未称重的 open 单仍是 registered");
    assert_eq!(only_reg.summary.count, 0, "它在汇总里不该有数");
    let mut f_v = filters();
    f_v.status = Some("voided".into());
    let voided = list_orders(&conn, &f_v).unwrap();
    assert_eq!(voided.total, 1);
    assert_eq!(voided.summary.count, 0);
    let mut f_p = filters();
    f_p.party_id = Some(serde_json::json!(p2));
    let by_party = list_orders(&conn, &f_p).unwrap();
    assert_eq!(by_party.total, 1);
    assert_eq!(by_party.rows[0].order_no, n2);
    let mut f_k = filters();
    f_k.keyword = Some("2022".into());
    let kw = list_orders(&conn, &f_k).unwrap();
    assert_eq!(kw.total, 1, "证号尾号检索");
    // 类别过滤（磅单中心新增）：这段 where_sql 被「汇总」与「列表」两条查询共用，筛掉时 total 与 summary 一起缩
    let mut f_cat_hit = filters();
    f_cat_hit.category = Some("主粮".into());
    let by_cat = list_orders(&conn, &f_cat_hit).unwrap();
    assert_eq!(by_cat.total, 4, "本批单的品种都是小麦=主粮，命中类别应全留");
    assert_eq!(by_cat.summary.count, 2, "汇总仍只算参与汇总的单，与类别过滤同源");
    let mut f_cat_miss = filters();
    f_cat_miss.category = Some("杂粮".into());
    let none = list_orders(&conn, &f_cat_miss).unwrap();
    assert_eq!(none.total, 0, "没有杂粮品种的单，类别过滤必须真的收窄（不是恒等放行）");
    assert_eq!(none.summary.count, 0, "空筛选的汇总也得是空");
    // 等级过滤（磅单中心新增，质检字段）：等值比对 weigh_order.grade 文本，同样与汇总同源
    conn.execute("UPDATE weigh_order SET grade='一等' WHERE order_no=?1", params![n1]).unwrap();
    conn.execute("UPDATE weigh_order SET grade='二等' WHERE order_no=?1", params![n2]).unwrap();
    let mut f_grade_hit = filters();
    f_grade_hit.grade = Some("一等".into());
    let by_grade = list_orders(&conn, &f_grade_hit).unwrap();
    assert_eq!(by_grade.total, 1, "只留一等的那张");
    assert_eq!(by_grade.rows[0].order_no, n1);
    assert_eq!(by_grade.summary.count, 1, "汇总随等级筛选一起缩");
    let mut f_grade_miss = filters();
    f_grade_miss.grade = Some("等外".into());
    let no_grade = list_orders(&conn, &f_grade_miss).unwrap();
    assert_eq!(no_grade.total, 0, "没有该等级的单必须真的收窄；grade 为 NULL 的单不参与");
    assert_eq!(no_grade.summary.count, 0);
    let mut f_pg = filters();
    f_pg.page = Some(1);
    f_pg.page_size = Some(2);
    let page = list_orders(&conn, &f_pg).unwrap();
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.total, 4);
    assert_eq!(page.summary.count, 2, "合计跨页，不随 LIMIT 缩水");

    // 「代发组织」查询项（进货台账新增）：口径与票面 agency_payee_name 同源——已结算看结算单收款组织，
    // 未结算看生效签约组织。org 拿甲的结算单收款方；甲乙都挂 org 的生效签约。
    let org = new_party(&conn, "三桥村集体经济组织", "91410000MA1TEST01");
    conn.execute("INSERT INTO disbursement_org (party_id,status,created_at,created_by) VALUES (?1,'active','2026-01-01 00:00:00',1)", params![org]).unwrap();
    conn.execute("UPDATE settlement SET payee_choice='org', payee_party_id=?2 WHERE party_id=?1", params![p1, org]).unwrap();
    for farmer in [p1, p2] {
        conn.execute(
            "INSERT INTO party_disbursement_contract (farmer_party_id,org_party_id,effective_date,status,created_at,created_by) VALUES (?1,?2,'2026-01-01','active','2026-01-01 00:00:00',1)",
            params![farmer, org],
        )
        .unwrap();
    }
    let mut f_org = filters();
    f_org.agency_org_id = Some(serde_json::json!(org));
    let by_org = list_orders(&conn, &f_org).unwrap();
    assert!(by_org.rows.iter().any(|r| r.order_no == n1), "已结算按结算单收款组织命中");
    assert!(by_org.rows.iter().any(|r| r.order_no == open), "未结算按生效签约命中");
    assert!(!by_org.rows.iter().any(|r| r.order_no == n2), "n2 已结算给本人：签约不能把它算进代发组织，口径必须跟票面一致");
    assert_eq!(by_org.total, 3, "n1 + n3（甲未结算的作废单走签约）+ open");
    assert_eq!(by_org.summary.count, 1, "汇总随代发组织筛选一起缩：只有 n1 参与汇总");
    // 没挂这个组织的组织档案：必须真的筛空
    let mut f_org2 = filters();
    let org2 = new_party(&conn, "二道村集体经济组织", "91410000MA2TEST02");
    conn.execute("INSERT INTO disbursement_org (party_id,status,created_at,created_by) VALUES (?1,'active','2026-01-01 00:00:00',1)", params![org2]).unwrap();
    f_org2.agency_org_id = Some(serde_json::json!(org2));
    let none_org = list_orders(&conn, &f_org2).unwrap();
    assert_eq!(none_org.total, 0, "没人挂二道村必须真的筛空，不是恒等放行");
    assert_eq!(none_org.summary.count, 0);

    // 在途条与看板 openOrders 同集合
    let o = open_orders(&conn).unwrap();
    assert!(o.iter().any(|x| x.order_no == open) && !o.iter().any(|x| x.order_no == n1));
}

#[test]
fn print_log_records_reprint_and_operator() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    let p = new_party(&conn, "丙", "341204199301272023");
    let no = create(&conn, p, xm);
    log_print(
        &conn,
        &actor(2, "weigher"),
        PrintLogInput { doc_type: "weigh_order".into(), doc_no: no.clone(), paper: "A4".into(), printer_name: "主票据打印机".into(), channel: "raw".into(), is_reprint: false, operator_id: None },
    )
    .unwrap();
    log_print(
        &conn,
        &actor(2, "weigher"),
        PrintLogInput { doc_type: "weigh_order".into(), doc_no: no.clone(), paper: "A4".into(), printer_name: "主票据打印机".into(), channel: "preview".into(), is_reprint: true, operator_id: None },
    )
    .unwrap();
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    let prints = o.prints.unwrap();
    assert_eq!(prints.len(), 2);
    assert_eq!(prints[1].is_reprint, 1);
    assert_eq!(prints[0].operator_id, 2, "经办人以会话为准，不认前端传的 operator_id");
}

// -------------------------------------------------------------- 作废与结算归属

fn void_input(no: &str, reason: &str) -> VoidOrderInput {
    // authorized_by 已废弃（作废不走授权），DTO 里只为兼容旧调用方而存在
    VoidOrderInput { order_no: no.into(), reason: reason.into(), operator_id: None, authorized_by: None }
}

/// 作废只剩两道闸：岗位与会填的事由。**不再看单据状态**（02 §F2.3 本版：库里根本没有
/// 磅单红冲命令，已结算的错单要勾掉只有作废这一条出口），也不需要站长授权。
#[test]
fn void_needs_only_a_reason_and_no_longer_any_status_or_authorization() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    let p = new_party(&conn, "丁", "341204199301272024");
    let no = create(&conn, p, xm);
    let weigher = actor(2, "weigher");

    // 事由：迎检要看懂"为什么废"，两个字不算理由
    let e = void_order(&conn, &weigher, void_input(&no, "手滑")).unwrap_err();
    assert!(e.contains("6 个字"), "事由长度要回人话：{e}");

    // 磅员自己就能废：不查站长、不要求谁批——留痕的是经办人与事由
    let reason = "农户临时取消售粮，车辆已卸离磅面";
    let o = void_order(&conn, &weigher, void_input(&no, reason)).unwrap().unwrap();
    assert_eq!(o.status, "voided");
    assert_eq!(o.void_reason.as_deref(), Some(reason));
    assert!(o.voided_at.is_some());
    let (voided_by, audit_auth): (i64, Option<i64>) = conn
        .query_row(
            "SELECT o.voided_by, a.authorized_by FROM weigh_order o JOIN audit_log a ON a.entity_no = o.order_no AND a.action='order.void' WHERE o.order_no=?1",
            params![no],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(voided_by, 2, "经办人是点作废的磅员");
    assert_eq!(audit_auth, None, "作废不走授权，审计里不得凭空冒出一个授权人");
    let tl = o.timeline.unwrap();
    assert!(tl.iter().any(|e| e.action == "order.void"), "时间轴要出现作废这一步");

    // 已作废的单可以再废一次（换一句事由）：不静默成功也不报错，而是覆盖票面那句、
    // 第一次写的仍然留在审计与时间轴里——迎检翻得到两笔
    let o = void_order(&conn, &weigher, void_input(&no, "事由写错了，改成这一句")).unwrap().unwrap();
    assert_eq!(o.void_reason.as_deref(), Some("事由写错了，改成这一句"));
    let voids: i64 = conn
        .query_row("SELECT COUNT(*) FROM audit_log WHERE entity_no = ?1 AND action='order.void'", params![no], |r| r.get(0))
        .unwrap();
    assert_eq!(voids, 2, "两次作废各留一行审计");
    assert_eq!(o.timeline.unwrap().iter().filter(|e| e.action == "order.void").count(), 2, "时间轴两笔都在");

    // 台账仍查得到，汇总不再有它的数
    let all = list_orders(&conn, &filters()).unwrap();
    assert_eq!(all.total, 1, "作废单永不物理删除");
    assert_eq!(all.summary.count, 0, "不参与任何汇总统计");
}

/// 详情页的「所属结算单」跳转要能反复查到；作废一张已结算的单会把它的结算单一起撤掉。
///
/// 这条钉的是"两本账不许分家"：作废让磅单退出汇总（不变式 4），结算单若还挂在
/// `normal`，挂账池与补付入口就会继续催一笔已经不存在的钱。
#[test]
fn settlement_of_links_order_and_voiding_a_settled_order_revokes_it() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let p = new_party(&conn, "戊", "341204199301272025");
    let no = create(&conn, p, xm);
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None);

    // 未结算 → None（详情页据此显示"本单尚未结算"）
    assert!(settlement_of(&conn, &no).unwrap().is_none());
    assert!(settlement_of(&conn, "01202601000000").unwrap().is_none(), "查无此单同样回 None，不编一个出来");

    let r = settle_now(&conn, &no, 240000, false);
    let s = settlement_of(&conn, &no).unwrap().unwrap();
    assert_eq!(s.settle_no, r.settlement.settle_no);
    assert_eq!(s.payable_fen, 2400000);
    assert_eq!(s.payment_status, "unpaid");
    assert!(s.orders.iter().any(|o| o.order_no == no), "明细里能看见本单");
    assert!(
        credits(&conn).unwrap().iter().any(|c| c.settlement.settle_no == s.settle_no),
        "挂账池此刻应当有这张未付结算单"
    );

    // 已结算的单照样能作废（旧闸门那句"只能走红冲"指的路在本版并不存在）
    let o = void_order(&conn, &actor(2, "weigher"), void_input(&no, "净重录成了双倍，作废后另开一张重结")).unwrap().unwrap();
    assert_eq!(o.status, "voided", "作废不再按状态拦");

    let s = settlement_of(&conn, &no).unwrap().expect("结算单本体不删，只置已撤销");
    assert_eq!(s.status, "revoked", "作废已结算的单必须同步撤销它的结算单");
    assert_eq!(s.payable_fen, 2400000, "撤销不改写金额：原样留着才对得上当初那张纸");
    assert!(
        credits(&conn).unwrap().iter().all(|c| c.settlement.settle_no != s.settle_no),
        "撤销后的结算单不得再留在挂账池里催钱"
    );
    let e = record_payment(
        &conn,
        &actor(4, "cashier"),
        RecordPaymentInput { payee_account_id: None, payer_account_id: None, expected_account_tail: None,
        confirm_terminated: false, settle_no: s.settle_no.clone(), amount_fen: 100, method: "cash".into(), trade_no: None, account: None, remark: None, operator_id: None },
    )
    .unwrap_err();
    assert!(e.contains("已撤销"), "撤销的结算单收不进钱：{e}");

    // 留痕：撤销单独一行审计，写清是哪张磅单带走的、应付多少钱
    let reason: String = conn
        .query_row(
            "SELECT reason FROM audit_log WHERE entity='settlement' AND entity_no=?1 AND action='settle.revoke'",
            params![s.settle_no],
            |r| r.get(0),
        )
        .unwrap();
    assert!(reason.contains(&no) && reason.contains("24000.00"), "撤销留痕要说得清来源与金额：{reason}");
    let tl = o.timeline.unwrap();
    assert!(tl.iter().any(|e| e.action == "settle.revoke"), "时间轴上「生成结算单 → 作废 → 连带撤销」连得起来：{tl:?}");
}

/// 已经付过钱的单作废：结算单撤掉，但**付款流水一行都不删、也不打冲销标记**——
/// 钱确实出过保险柜，账本不涂改；已付金额写进撤销留痕，追钱的人当场看得见。
#[test]
fn voiding_a_paid_order_revokes_the_settlement_but_keeps_every_payment_row() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let p = new_party(&conn, "庚", "341204199301272027");
    let no = create(&conn, p, xm);
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None);
    let r = settle_now(&conn, &no, 240000, true); // 当场付清
    let settle_no = r.settlement.settle_no.clone();

    void_order(&conn, &actor(1, "station_master"), void_input(&no, "款已付但粮不对，作废后钱另案追回")).unwrap();

    let s = settlement_of(&conn, &no).unwrap().unwrap();
    assert_eq!(s.status, "revoked");
    assert_eq!(s.payment_status, "paid", "付款状态是历史事实，撤销不改它");

    let (rows, reversed): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(reversed), 0) FROM payment_record WHERE settlement_id = ?1",
            params![s.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(rows, 1, "付款流水不删行");
    assert_eq!(reversed, 0, "也不打冲销标记——冲销＝这笔钱不算了，可钱确实付出去了");

    let reason: String = conn
        .query_row(
            "SELECT reason FROM audit_log WHERE entity='settlement' AND entity_no=?1 AND action='settle.revoke'",
            params![settle_no],
            |r| r.get(0),
        )
        .unwrap();
    assert!(reason.contains("已付 24000.00"), "已付的钱必须写进撤销留痕：{reason}");
}

// ---------------------------------------------------- 服务端不变式回归（P0 加固）

/// 直接调 capture 拿 Result，用于断言"该被拦下"的路径（`capture_gross/tare` 会 panic）。
fn cap(
    conn: &Connection,
    no: &str,
    wt: &str,
    w: i64,
    warning: Option<&str>,
) -> Result<Option<banghe_lib::orders::WeighOrder>, String> {
    capture(
        conn,
        &actor(2, "weigher"),
        CaptureInput {
            order_no: no.into(),
            weigh_type: wt.into(),
            weight_01kg: w,
            source: "scale".into(),
            operator_id: None,
            raw_frame: None,
            has_photo: Some(false),
            tare_override: None,
            tare_warning: warning.map(str::to_string),
            frames: Vec::new(),
            // cap 默认带上核对凭据：gross 忽略，tare 因此不因新闸被拦（用于断言其它闸门的负路径）
            tare_confirmed: Some("scene_checked".into()),
        },
    )
}

/// 以一条基准 SettleInput 起步，闭包按需改字段后交给 settle，返回 Result 以便断言报错。
fn settle_full(
    conn: &Connection,
    no: &str,
    f: impl FnOnce(&mut SettleInput),
) -> Result<Option<banghe_lib::orders::SettleResult>, String> {
    let mut input = SettleInput { unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,
        order_no: no.into(),
        price_fen_per_ton: 240000,
        package_deduct_01kg: 0,
        moisture_deduct_01kg: 0,
        impurity_deduct_01kg: 0,
        other_deduct_01kg: 0,
        deduction_fee_fen: 0,
        pay_now: false,
        paid_amount_fen: None,
        payment_method: "cash".into(),
        settler_id: None,
        price_list_id: Some(latest_price(conn)),
        price_override_reason: None,
        party_signed: Some(true),
        grade: None,
        payee_choice: None,
    };
    f(&mut input);
    settle(conn, &actor(4, "cashier"), input)
}

fn xm_id(conn: &Connection) -> i64 {
    conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap()
}

#[test]
fn capture_rejects_nonpositive_weight() {
    let conn = db();
    ensure_users(&conn);
    let p = new_party(&conn, "壬", "341204199301272029");
    let no = create(&conn, p, xm_id(&conn));
    let e = cap(&conn, &no, "gross", 0, None).unwrap_err();
    assert!(e.contains("大于 0"), "0 读数必须在服务端就被拒（P0-2）：{e}");
}

#[test]
fn capture_rejects_tare_not_below_gross() {
    let conn = db();
    ensure_users(&conn);
    seed_price(&conn, xm_id(&conn));
    let p = new_party(&conn, "癸", "341204199301272030");
    let no = create(&conn, p, xm_id(&conn));
    capture_gross(&conn, &no, 80000);
    // 皮重(90000) 高于 毛重(80000)：去掉 abs() 后应报错，而不是洗成 10000 的"合法"净重
    let e = cap(&conn, &no, "tare", 90000, None).unwrap_err();
    assert!(e.contains("毛重") || e.contains("净重"), "皮≥毛要拦下（C4）：{e}");
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert!(o.net_weight_01kg.is_none(), "拦下不得写入净重，也不得留下已采用轨迹");
}

#[test]
fn capture_reweigh_keeps_single_adopted_per_type() {
    let conn = db();
    ensure_users(&conn);
    let p = new_party(&conn, "辛", "341204199301272028");
    let no = create(&conn, p, xm_id(&conn));
    capture_gross(&conn, &no, 200000);
    cap(&conn, &no, "gross", 210000, None).unwrap(); // 复称：同类型再取一次

    let oid: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no=?1", params![no], |r| r.get(0)).unwrap();
    let adopted: i64 = conn.query_row(
        "SELECT COUNT(*) FROM weigh_record WHERE order_id=?1 AND weigh_type='gross' AND is_adopted=1",
        params![oid],
        |r| r.get(0),
    )
    .unwrap();
    assert_eq!(adopted, 1, "复称后同类只能有一条已采用（P0-3）");
    let total: i64 = conn
        .query_row("SELECT COUNT(*) FROM weigh_record WHERE order_id=?1", params![oid], |r| r.get(0))
        .unwrap();
    assert_eq!(total, 2, "旧轨迹保留做留痕，只是降级为未采用");
    assert_eq!(load_order_full(&conn, &no).unwrap().unwrap().gross_weight_01kg, Some(210000), "头值取最新采用值");
}

/// 服务端独立复算皮重容差：不信任前端有没有弹过提示，超差一律放行但自动补一条警示；
/// 客户端附带的现场说明要保留，且异常皮重不得污染最近皮重基准。
#[test]
fn capture_tare_tolerance_recomputed_server_side() {
    let conn = db();
    ensure_users(&conn);
    let p = new_party(&conn, "己", "341204199301272026");
    let no = create(&conn, p, xm_id(&conn));
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None); // 首次无基准 → 放行并记为最近皮重

    // 第二次皮重偏离基准 30%（远超 3% 容差），未带任何文案 → 服务端仍放行并自动补警示
    let ok = cap(&conn, &no, "tare", 130000, None).expect("超容差皮重不得被拦下");
    let o = ok.unwrap();
    assert!(o.tare_override_reason.as_deref().unwrap_or("").contains("30.0%"), "服务端要自己算出偏差：{:?}", o.tare_override_reason);

    // 客户端带现场说明 → 服务端复算仍触发，且原文案被并进警示里
    let o = cap(&conn, &no, "tare", 130000, Some("车上加了备胎")).unwrap().unwrap();
    let warn = o.tare_override_reason.expect("超容差必须留警示");
    assert!(warn.contains("备胎"), "客户端说明要保留：{warn}");
    assert!(warn.contains("容差"), "警示要写清超容差：{warn}");

    // 异常皮重不得污染基准：last_tare 仍是 100000
    let base: i64 = conn.query_row("SELECT last_tare_01kg FROM party WHERE id=?1", params![p], |r| r.get(0)).unwrap();
    assert_eq!(base, 100000, "超容差皮重不得改写最近皮重基准");
}

#[test]
fn settle_rejects_over_deduction_and_negative_payable() {
    let conn = db();
    ensure_users(&conn);
    seed_price(&conn, xm_id(&conn));
    let p = new_party(&conn, "庚", "341204199301272027");
    let no = create(&conn, p, xm_id(&conn));
    capture_gross(&conn, &no, 150000);
    capture_tare(&conn, &no, 50000, None); // 净重 = 100000 (0.1kg)

    // 扣量合计超过净重：以前静默 Ok(None)，现在必须明确报错（P0-5）
    let e = settle_full(&conn, &no, |i| i.other_deduct_01kg = 120000).unwrap_err();
    assert!(e.contains("结算重量"), "超扣要报结算重量不为正：{e}");

    // 扣款大于货款 → 应付为负必须拒（P0-5）
    let e2 = settle_full(&conn, &no, |i| i.deduction_fee_fen = 999_999_999).unwrap_err();
    assert!(e2.contains("应付"), "扣款超货款要报应付不得为负：{e2}");

    // 合法边界仍应通过：全额净重、无扣款
    let ok = settle_full(&conn, &no, |_| {});
    assert!(ok.is_ok(), "正常结算不应被新闸门误伤：{ok:?}");
}

#[test]
fn settle_part_pay_lands_on_credit_and_finishes_with_record_payment() {
    let conn = db();
    ensure_users(&conn);
    let xm = xm_id(&conn);
    seed_price(&conn, xm);
    let p = new_party(&conn, "辛", "341204199301272028");
    // 净重 10 t × 2400 元/吨 → 应付 2_400_000 分
    let weighed = |conn: &Connection| {
        let no = create(conn, p, xm);
        capture_gross(conn, &no, 150000);
        capture_tare(conn, &no, 50000, None);
        no
    };
    let no_full = weighed(&conn);
    let no_part = weighed(&conn);
    let no_zero = weighed(&conn);
    let no_over = weighed(&conn);

    // ① 老 payload：不带实付金额＝一次付清，行为与改造前一字不差
    let r = settle_full(&conn, &no_full, |i| i.pay_now = true).unwrap().unwrap();
    assert_eq!((r.settlement.payment_status.as_str(), r.settlement.paid_fen), ("paid", 2_400_000));
    assert!(r.order.paid_at.is_some(), "付清才允许落 paid_at");

    // ② 闸门：实付 0 要人改走挂账，超付当场拦（都回中文短句）
    let e = settle_full(&conn, &no_zero, |i| {
        i.pay_now = true;
        i.paid_amount_fen = Some(0);
    })
    .unwrap_err();
    assert!(e.contains("必须大于 0"), "实付 0 应被拦下：{e}");
    let e2 = settle_full(&conn, &no_over, |i| {
        i.pay_now = true;
        i.paid_amount_fen = Some(2_400_001);
    })
    .unwrap_err();
    assert!(e2.contains("超过应付"), "超付应被拦下：{e2}");
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM settlement", [], |r| r.get::<_, i64>(0)).unwrap(),
        1,
        "被拦下的结算必须一点没写进去"
    );

    // ③ 部分付款：只付 1_000 元，差额挂账
    let r2 = settle_full(&conn, &no_part, |i| {
        i.pay_now = true;
        i.paid_amount_fen = Some(100_000);
    })
    .unwrap()
    .unwrap();
    assert_eq!(r2.settlement.payment_status, "partial", "付不够就是部分付款");
    assert_eq!(r2.settlement.paid_fen, 100_000);
    assert_eq!(r2.order.payment_status, "partial");
    assert!(r2.order.paid_at.is_none(), "没付清不许落 paid_at");
    let (flow_fen, flow_remark): (i64, Option<String>) = conn
        .query_row(
            "SELECT pr.amount_fen, pr.remark FROM payment_record pr JOIN settlement s ON s.id = pr.settlement_id WHERE s.settle_no = ?1",
            params![r2.settlement.settle_no],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(flow_fen, 100_000, "流水只登记实付那一段，不许把应付记成已付");
    assert_eq!(flow_remark.as_deref(), Some("当场部分付款"));

    // ④ 挂账台账与看板同源：这张单要带未付余额出现在台账里
    let row = banghe_lib::settlements::credits(&conn)
        .unwrap()
        .into_iter()
        .find(|c| c.settlement.settle_no == r2.settlement.settle_no)
        .expect("部分付款的单必须挂进挂账台账");
    assert_eq!(row.unpaid_fen, 2_300_000, "未付＝应付 − 实付");
    let in_payable: i64 = conn
        .query_row("SELECT COUNT(*) FROM v_payable WHERE settle_no=?1", params![r2.settlement.settle_no], |r| r.get(0))
        .unwrap();
    assert_eq!(in_payable, 1, "看板挂账告警读的是同一张视图");

    // ⑤ 补录付清后退出台账（与 record_payment 的三档口径接得上）
    banghe_lib::settlements::record_payment(
        &conn,
        &actor(4, "cashier"),
        banghe_lib::settlements::RecordPaymentInput { payee_account_id: None, payer_account_id: None, expected_account_tail: None,
        confirm_terminated: false, settle_no: r2.settlement.settle_no.clone(),
            amount_fen: 2_300_000,
            method: "cash".into(),
            trade_no: None,
            account: None,
            remark: None,
            operator_id: None,
        },
    )
    .unwrap()
    .expect("补录付款应命中该结算单");
    assert!(
        !banghe_lib::settlements::credits(&conn)
            .unwrap()
            .iter()
            .any(|c| c.settlement.settle_no == r2.settlement.settle_no),
        "付清后必须退出挂账台账"
    );
}

#[test]
fn list_parties_supports_type_and_keyword_together() {
    let conn = db();
    new_party(&conn, "甲张", "341204199301272031");
    new_party(&conn, "乙李", "341204199301272032");
    // 关键字 + 分类同时给：曾因 match 落到 query_map([]) 而绑定数不符直接报错（C8）
    let hit = list_parties(&conn, "甲", Some("farmer")).expect("分类+关键字联合检索不应报错");
    assert_eq!(hit.len(), 1);
    assert_eq!(hit[0].name, "甲张");
    let none = list_parties(&conn, "王", Some("farmer")).expect("无匹配同样应正常返回空集合");
    assert!(none.is_empty());
}

#[test]
fn list_parties_treats_all_as_no_type_filter() {
    let conn = db();
    new_party(&conn, "甲张", "341204199301272031");
    new_party(&conn, "乙李", "341204199301272032");
    // "all" 是界面筛选项的兜底值（出库单领出方下拉就传过它），拿去比对 party_type
    // 会查成空表，所以这里必须当「不限类型」处理
    let all = list_parties(&conn, "", Some("all")).expect("all 不应报错");
    assert_eq!(all.len(), 2, "all＝不限类型，不该一条都查不出来");
    assert_eq!(
        list_parties(&conn, "", Some("")).unwrap().len(),
        2,
        "空串同样是「不限」"
    );
    assert!(
        list_parties(&conn, "", Some("company")).unwrap().is_empty(),
        "真类型照常过滤，别把兜底值和真类型混为一谈"
    );
}

// ------------------------------------------------------------ 补录入仓去向
// 去向在制单时选填（03 §9.9），所以这条写路径要守住三件事：填了就得自洽
// （不许留"有货位没仓房"的半截去向）、谁登记的署名进 keeper_id、改派留审计。

/// 值仓账号（keeper_id 有外键，岗位账号得真存在）
fn ensure_keeper(conn: &Connection) -> i64 {
    conn.execute(
        "INSERT INTO user_account (username, display_name, password_hash, role, is_active, created_at)
         VALUES ('keep', '值仓', '!x', 'keeper', 1, '2026-01-01T00:00:00.000+08:00')",
        [],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn seed_warehouse(conn: &Connection, code: &str, active: bool) -> i64 {
    conn.execute(
        "INSERT INTO warehouse (code, name, kind, is_active, created_at) VALUES (?1, ?1, 'house', ?2, '2026-01-01T00:00:00.000+08:00')",
        params![code, i64::from(active)],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn seed_slot(conn: &Connection, warehouse: i64, code: &str, active: bool) -> i64 {
    conn.execute(
        "INSERT INTO storage_slot (warehouse_id, code, label, is_active) VALUES (?1, ?2, ?2, ?3)",
        params![warehouse, code, i64::from(active)],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn assign(conn: &Connection, keeper: i64, no: &str, warehouse: Option<i64>, slot: Option<i64>) -> Result<Option<banghe_lib::orders::WeighOrder>, String> {
    assign_destination(
        conn,
        &actor(keeper, "keeper"),
        AssignDestinationInput { order_no: no.into(), warehouse_id: warehouse, slot_id: slot, operator_id: None },
    )
}

fn dest_audits(conn: &Connection, no: &str) -> Vec<(String, String)> {
    let mut st = conn
        .prepare("SELECT actor_name, reason FROM audit_log WHERE action='order.destination' AND entity_no=?1 ORDER BY id")
        .unwrap();
    st.query_map(params![no], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

#[test]
fn destination_backfill_signs_the_keeper_and_audits_every_change() {
    let conn = db();
    ensure_users(&conn);
    let keep = ensure_keeper(&conn);
    let wh = seed_warehouse(&conn, "CW-A", true);
    let s1 = seed_slot(&conn, wh, "C01-01", true);
    let s2 = seed_slot(&conn, wh, "C01-02", true);
    let no = create(&conn, new_party(&conn, "补录", "341204199301272041"), xm_id(&conn));

    // 只选货位 ⇒ 反查补上仓房，库里不许出现"有货位没仓房"的半截去向
    let o = assign(&conn, keep, &no, None, Some(s1)).unwrap().unwrap();
    assert_eq!(o.warehouse_id, Some(wh), "只给货位也要补上所属仓房");
    assert_eq!(o.warehouse_name.as_deref(), Some("CW-A"));
    assert_eq!(o.slot_label.as_deref(), Some("C01-01"));
    assert_eq!(o.keeper_id, Some(keep), "谁指定的去向就署谁的名（三环节署名之一）");
    assert_eq!(
        dest_audits(&conn, &no),
        vec![(format!("测试{keep}"), "未指定 → CW-A / C01-01".into())]
    );

    // 改派：审计要看得出从哪儿换到哪儿
    let o = assign(&conn, keep, &no, Some(wh), Some(s2)).unwrap().unwrap();
    assert_eq!(o.slot_label.as_deref(), Some("C01-02"));
    assert_eq!(dest_audits(&conn, &no).len(), 2);
    assert_eq!(dest_audits(&conn, &no)[1].1, "CW-A / C01-01 → CW-A / C01-02");

    // 清空去向 ⇒ 署名一并抹掉，别留一个查不到指向的签名
    let o = assign(&conn, keep, &no, None, None).unwrap().unwrap();
    assert_eq!(o.warehouse_id, None);
    assert_eq!(o.slot_id, None);
    assert_eq!(o.keeper_id, None, "去向清空后不该还挂着保管员署名");
    assert_eq!(dest_audits(&conn, &no).last().unwrap().1, "CW-A / C01-02 → 未指定");
}

#[test]
fn destination_rejects_mismatched_and_inactive_archives() {
    let conn = db();
    ensure_users(&conn);
    let keep = ensure_keeper(&conn);
    let a = seed_warehouse(&conn, "CW-A", true);
    let b = seed_warehouse(&conn, "CW-B", true);
    let stopped = seed_warehouse(&conn, "CW-C", false);
    let sa = seed_slot(&conn, a, "C01-01", true);
    let sb = seed_slot(&conn, b, "C02-01", true);
    let sc = seed_slot(&conn, stopped, "C03-01", true);
    let no = create(&conn, new_party(&conn, "错配", "341204199301272042"), xm_id(&conn));

    // 货位不在所选仓房下：按去向统计会出现"A 仓的货位记到 B 仓"，必须当场拒
    let e = assign(&conn, keep, &no, Some(a), Some(sb)).unwrap_err();
    assert!(e.contains("不在该仓房下"), "错配要说清是哪一个：{e}");

    // 档案不存在 / 已停用（含"仓房停了但货位还挂着"）
    let e = assign(&conn, keep, &no, Some(9999), None).unwrap_err();
    assert!(e.contains("仓房"), "不存在的仓房要报仓房：{e}");
    let e = assign(&conn, keep, &no, Some(stopped), None).unwrap_err();
    assert!(e.contains("已停用"), "停用的仓房不能进新指定：{e}");
    let e = assign(&conn, keep, &no, None, Some(sc)).unwrap_err();
    assert!(e.contains("货位"), "所属仓房已停用的货位同样不能选：{e}");

    // 合法的一对不受影响
    assert!(assign(&conn, keep, &no, Some(a), Some(sa)).is_ok());
}

#[test]
fn destination_writes_are_refused_on_voided_tickets_but_not_on_settled_ones() {
    let conn = db();
    ensure_users(&conn);
    let keep = ensure_keeper(&conn);
    let wh = seed_warehouse(&conn, "CW-A", true);
    let slot = seed_slot(&conn, wh, "C01-01", true);

    // 作废单不参与汇总，再登记去向没有意义还会污染审计
    let no = create(&conn, new_party(&conn, "作废甲", "341204199301272043"), xm_id(&conn));
    void_order(&conn, &actor(2, "weigher"), void_input(&no, "农户临时取消售粮")).unwrap();
    let e = assign(&conn, keep, &no, Some(wh), Some(slot)).unwrap_err();
    assert!(e.contains("已作废"), "作废单要当场拒：{e}");

    // 已结算的单仍可补去向：粮进了哪个仓与钱结没结是两件事，事后清仓要靠它
    let no2 = create(&conn, new_party(&conn, "已结算甲", "341204199301272044"), xm_id(&conn));
    capture_gross(&conn, &no2, 150000);
    capture_tare(&conn, &no2, 50000, None);
    seed_price(&conn, xm_id(&conn));
    settle_now(&conn, &no2, 240000, true);
    let status_before = load_order_full(&conn, &no2).unwrap().unwrap().status;
    let o = assign(&conn, keep, &no2, Some(wh), Some(slot)).unwrap().unwrap();
    assert_eq!(o.status, status_before, "补去向不得改动单据状态");
    assert_eq!(o.warehouse_name.as_deref(), Some("CW-A"));
}

// --------------------------------------------------------------- 档案人像照片
//
// 02 §F3.1 的"照片选填 + 刷证自动带出"落到真库就是这一组。业务上最贵的两种错是
// **把 A 的脸挂到 B 的档案**与**库里有引用、盘上没图**，所以两头都用例钉着：
// 导入按文件头判格式（不信扩展名）、替换必须清干净旧的、清除不留死引用、读回不外泄本机路径。

/// 一个用例一个临时根目录，Drop 里整体删掉，不给 `%TEMP%` 攒农户人像
struct PhotoDir {
    path: std::path::PathBuf,
}

impl PhotoDir {
    fn new(tag: &str) -> Self {
        use std::time::{SystemTime, UNIX_EPOCH};
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("banghe-photo-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&path).expect("临时目录应可创建");
        Self { path }
    }

    /// 数据目录下现存的文件（递归），用来验"旧的删干净了没有"
    fn files(&self) -> Vec<std::path::PathBuf> {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else {
                    out.push(p);
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.path, &mut out);
        out
    }
}

impl Drop for PhotoDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// 一张 BMP：`BM` 头 + 102×126 的 DIB 头 + 内容指纹。身份证芯片照就是这个格式
/// （04 §3.5-1），尾部塞 `tag` 让不同用例的图内容不同、sha 也就不同。
fn fake_bmp(tag: &str) -> Vec<u8> {
    let mut v = b"BM".to_vec();
    v.extend_from_slice(&[0u8; 14]);
    v.extend_from_slice(&[0x28, 0, 0, 0, 102, 0, 0, 0, 126, 0, 0, 0]);
    v.extend_from_slice(tag.as_bytes());
    while v.len() < 600 {
        v.push(0x40);
    }
    v
}

/// 把一张图放到"读卡器本次落出来的暂存位置"，回绝对路径（前端的 `photo_path` 就是它）
fn staged_photo(root: &std::path::Path, name: &str, bytes: &[u8]) -> String {
    let dir = root.join("idcard");
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, bytes).unwrap();
    p.display().to_string()
}

fn photo_input(party_id: i64, source_path: &str) -> PartyPhotoInput {
    PartyPhotoInput {
        party_id,
        source_path: source_path.to_string(),
        operator_id: None,
        source_label: Some("读卡带入".into()),
    }
}

/// `attachment` 全表快照：行没漏、没多，一眼可见
fn attachments(conn: &Connection) -> Vec<(i64, String, Option<i64>, String, String, i64)> {
    let mut stmt = conn
        .prepare("SELECT id, file_path, biz_id, biz_type, mime, encrypted FROM attachment ORDER BY id")
        .unwrap();
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))
        .unwrap();
    rows.collect::<Result<Vec<_>, _>>().unwrap()
}

fn audits(conn: &Connection, action: &str) -> i64 {
    conn.query_row("SELECT count(*) FROM audit_log WHERE action = ?1", params![action], |r| r.get(0))
        .unwrap()
}

/// `party.updated_at` 直接查库：DTO 里不带这一列，而"这次到底动没动这行"正是这里要验的。
fn party_updated_at(conn: &Connection, id: i64) -> Option<String> {
    conn.query_row("SELECT updated_at FROM party WHERE id = ?1", params![id], |r| r.get(0))
        .unwrap()
}

fn is_chinese(err: &str) -> bool {
    err.chars().any(|c| c as u32 >= 0x4e00)
}

#[test]
fn card_photo_lands_on_the_party_and_reads_back_as_a_data_url() {
    let conn = db();
    let dir = PhotoDir::new("import");
    let party = new_party(&conn, "人像甲", "341204199301272051");
    let src = staged_photo(&dir.path, "photo.bmp", &fake_bmp("face-a"));

    let p = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, &src)).unwrap();
    let att = p.photo_attachment_id.expect("导入后档案应挂上附件");

    let rows = attachments(&conn);
    assert_eq!(rows.len(), 1, "一次导入只该有一行附件");
    let (id, rel, biz_id, biz_type, mime, encrypted) = &rows[0];
    assert_eq!(*id, att);
    assert_eq!(biz_id, &Some(party), "附件的 biz_id 要反指回这张档案");
    assert_eq!(biz_type, "id_card_photo");
    assert_eq!(mime, "image/bmp", "MIME 按文件头判，不是按扩展名猜");
    assert_eq!(*encrypted, 0, "字段加密基建还没落地，如实写 0（与证号明文过渡态同一条）");
    assert!(rel.starts_with("attachments/"), "库里只存相对路径：{rel}");
    assert!(dir.path.join(rel).exists(), "盘上应真有这张图");
    assert!(!rel.contains("idcard"), "库里不该出现读卡器的暂存路径：{rel}");

    let img = party_photo_view(&conn, &dir.path, &actor(1, "station_master"), party)
        .unwrap()
        .expect("有照片就该读得回来");
    assert!(img.data_url.starts_with("data:image/bmp;base64,"), "回的是 data URL：{}", &img.data_url[..24]);
    assert!(!img.data_url.contains(&src), "像素里也不该带上本机路径");
    assert_eq!(audits(&conn, "party.photo.update"), 1, "换照片要留一条修改痕迹");
    assert_eq!(audits(&conn, "pii.read"), 1, "看人像是一次 PII 访问，必须留痕");
    let accessed_by: Option<i64> = conn
        .query_row("SELECT accessed_by FROM attachment WHERE id = ?1", params![att], |r| r.get(0))
        .unwrap();
    assert_eq!(accessed_by, Some(1), "attachment.accessed_* 这两列现在真的有人写了");
}

#[test]
fn a_scale_capture_reads_back_by_attachment_and_absent_is_not_an_error() {
    use banghe_lib::camera::{store_snapshot, AttachmentMeta};
    let conn = db();
    let dir = PhotoDir::new("cap-read");
    let party = new_party(&conn, "抓拍甲", "341204199301272061");
    let no = create(&conn, party, 1);
    capture_gross(&conn, &no, 300000);
    let (record_id, order_id): (i64, i64) = conn
        .query_row(
            "SELECT wr.id, wr.order_id FROM weigh_record wr JOIN weigh_order wo ON wo.id = wr.order_id WHERE wo.order_no = ?1",
            params![no],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();

    // 读通道现在按 attachment.id 取（一次过磅最多 3 张、墙上逐张列）：
    // 不存在的附件 id 回 Ok(None) 不是错误（多半是到期清理掉了），且绝不虚记一次 PII 访问
    assert!(capture_photo_view(&conn, &dir.path, &actor(1, "station_master"), 999_999).unwrap().is_none());
    assert_eq!(audits(&conn, "pii.read"), 0, "没读到图就不该记一次'看过'");

    // 落两张 scale_capture 附件挂到同一条轨迹（模拟两台相机各拍一张、attach_weigh_photos 的产物）
    let put = |tag: &str| -> i64 {
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0];
        jpeg.extend_from_slice(tag.as_bytes());
        jpeg.extend_from_slice(&[0xFF, 0xD9]);
        store_snapshot(
            &conn,
            &dir.path,
            &jpeg,
            &AttachmentMeta { order_id: Some(order_id), weigh_record_id: record_id, operator_id: 2, device_id: None, device_code: tag.into() },
        )
        .unwrap()
    };
    let first = put("JFIF-scale-capture-A");
    let second = put("JFIF-scale-capture-B");
    conn.execute("UPDATE weigh_record SET photo_attachment_id = ?1 WHERE id = ?2", params![first, record_id]).unwrap();

    for att in [first, second] {
        let img = capture_photo_view(&conn, &dir.path, &actor(1, "station_master"), att)
            .unwrap()
            .expect("挂了附件就该读得回来");
        assert!(img.data_url.starts_with("data:image/jpeg;base64,"), "回的是 data URL：{}", &img.data_url[..24]);
    }
    assert_eq!(audits(&conn, "pii.read"), 2, "两台相机各看一次＝两次 PII 访问，都要留痕");
    let accessed_by: Option<i64> = conn
        .query_row("SELECT accessed_by FROM attachment WHERE id = ?1", params![second], |r| r.get(0))
        .unwrap();
    assert_eq!(accessed_by, Some(1), "读图要记到人");
    let audit_no: Option<String> = conn
        .query_row("SELECT entity_no FROM audit_log WHERE action = 'pii.read' AND entity = 'weigh_order' ORDER BY id DESC LIMIT 1", [], |r| r.get(0))
        .unwrap();
    assert_eq!(audit_no.as_deref(), Some(no.as_str()), "pii.read 审计要挂到这张磅单，不是别的单据");
}

#[test]
fn replacing_a_portrait_leaves_no_stale_row_or_file() {
    let conn = db();
    let dir = PhotoDir::new("replace");
    let party = new_party(&conn, "人像乙", "341204199301272052");
    let a = staged_photo(&dir.path, "a.bmp", &fake_bmp("face-b-first"));
    let b = staged_photo(&dir.path, "b.bmp", &fake_bmp("face-b-second"));

    let first = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, &a)).unwrap();
    let old_rel: String = conn
        .query_row("SELECT file_path FROM attachment WHERE id = ?1", params![first.photo_attachment_id.unwrap()], |r| r.get(0))
        .unwrap();
    assert!(dir.path.join(&old_rel).exists());

    let second = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, &b)).unwrap();
    assert_ne!(
        first.photo_attachment_id, second.photo_attachment_id,
        "换了图就是换了附件，不能把新图盖在旧行上"
    );
    let rows = attachments(&conn);
    assert_eq!(rows.len(), 1, "旧附件行必须跟着删掉：{rows:?}");
    assert!(!dir.path.join(&old_rel).exists(), "旧文件也得删干净——PII 不该因为'换了一张'继续留在盘上");
    assert_eq!(dir.files().len(), 3, "只剩两张暂存源图 + 一张新附件，旧的那张不该还在");
}

#[test]
fn saving_the_same_picture_twice_does_not_churn_the_attachment() {
    let conn = db();
    let dir = PhotoDir::new("same");
    let party = new_party(&conn, "人像丙", "341204199301272053");
    let src = staged_photo(&dir.path, "same.bmp", &fake_bmp("face-c"));

    let once = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, &src)).unwrap();
    let twice = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, &src)).unwrap();
    assert_eq!(once.photo_attachment_id, twice.photo_attachment_id, "同一张图重复保存不该换附件 id");
    assert_eq!(attachments(&conn).len(), 1, "更不该在盘上留第二份");
    assert_eq!(audits(&conn, "party.photo.update"), 1, "没发生的事不配留一条修改痕迹");
}

#[test]
fn clearing_a_portrait_removes_row_and_file() {
    let conn = db();
    let dir = PhotoDir::new("clear");
    let party = new_party(&conn, "人像丁", "341204199301272054");
    let src = staged_photo(&dir.path, "d.bmp", &fake_bmp("face-d"));
    let with = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, &src)).unwrap();
    let rel: String = conn
        .query_row("SELECT file_path FROM attachment WHERE id = ?1", params![with.photo_attachment_id.unwrap()], |r| r.get(0))
        .unwrap();

    let cleared = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, "")).unwrap();
    assert_eq!(cleared.photo_attachment_id, None, "空串就是清除");
    assert!(attachments(&conn).is_empty(), "清除后不该留附件行");
    assert!(!dir.path.join(&rel).exists(), "清除后盘上不该留人像");
    assert_eq!(audits(&conn, "party.photo.clear"), 1);
    assert!(party_photo_view(&conn, &dir.path, &actor(1, "station_master"), party).unwrap().is_none());
}

#[test]
fn clearing_when_there_was_no_photo_is_a_no_op() {
    let conn = db();
    let dir = PhotoDir::new("noop");
    let party = new_party(&conn, "没照片戊", "341204199301272055");
    let before = get_party(&conn, party).unwrap().unwrap().party;

    let after = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, "")).unwrap();
    assert_eq!(after.photo_attachment_id, before.photo_attachment_id);
    assert_eq!(party_updated_at(&conn, party), None, "什么都没改就不该把档案标成'已修改'");
    assert_eq!(audits(&conn, "party.photo.clear"), 0);
    assert!(dir.files().is_empty(), "空操作连一个文件都不该新建");
}

#[test]
fn junk_or_missing_source_is_refused_without_touching_the_party() {
    let conn = db();
    let dir = PhotoDir::new("junk");
    let party = new_party(&conn, "坏图己", "341204199301272056");

    // 改个 .bmp 后缀的文本文件：文件头判不过
    let not_image = dir.path.join("not-image.bmp");
    std::fs::write(&not_image, b"this is plain text pretending to be a bitmap, way longer than 16 bytes").unwrap();
    // 扩展名不在白名单
    let exe = dir.path.join("photo.exe");
    std::fs::write(&exe, fake_bmp("ok-content")).unwrap();

    for (label, path) in [
        ("内容不是图片", not_image.display().to_string()),
        ("后缀不允许", exe.display().to_string()),
        ("文件不存在", dir.path.join("gone.bmp").display().to_string()),
    ] {
        let e = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, &path))
            .expect_err(&format!("{label}应当被拒"));
        assert!(is_chinese(&e), "{label}：业务失败要中文短句：{e}");
        assert!(!e.contains(&path), "{label}：错误里不得回显操作员的本机路径：{e}");
    }
    let p = get_party(&conn, party).unwrap().unwrap().party;
    assert_eq!(p.photo_attachment_id, None, "被拒的导入不能留下半个引用");
    assert!(attachments(&conn).is_empty());
    assert_eq!(party_updated_at(&conn, party), None, "照片没成，档案的'已修改'也不该跟着翻");

    let e = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(999_999, &staged_photo(&dir.path, "ok.bmp", &fake_bmp("face-e"))))
        .expect_err("查无此档案应当直接拒绝");
    assert!(e.contains("不存在"), "要说清是找不到档案：{e}");
    assert!(dir.files().iter().all(|f| !f.to_string_lossy().contains("attachments")), "档案都不存在时更不该往数据目录写图");
}

#[test]
fn a_lost_file_reads_back_as_an_actionable_error() {
    let conn = db();
    let dir = PhotoDir::new("lost");
    let party = new_party(&conn, "图丢了庚", "341204199301272057");
    let src = staged_photo(&dir.path, "g.bmp", &fake_bmp("face-g"));
    let p = set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(party, &src)).unwrap();

    // 只还原了 .db、没带 attachments/ 目录，或缓存被清理，都会落到这一支
    for f in dir.files() {
        if f.to_string_lossy().contains("attachments") {
            std::fs::remove_file(f).unwrap();
        }
    }
    let e = party_photo_view(&conn, &dir.path, &actor(1, "station_master"), party).unwrap_err();
    assert!(e.contains("丢失"), "要说'文件已丢失'而不是笼统的读图失败：{e}");
    assert!(e.contains("重新上传") || e.contains("读卡"), "还得给出路：{e}");
    assert_eq!(audits(&conn, "pii.read"), 0, "没看到图就不该记一次'看过'");
    assert!(p.photo_attachment_id.is_some(), "库里的引用保持原样，由人来补图");
}

// ============================================================== 证号明文的读通道（04 §3.3）
// 这一组守的是"点开界面上那一格"在真库里到底成了什么：一次点击＝一条留痕、读不到
// 就一条都不许有、痕迹要挂得对人，以及**不设岗位闸**这条与照片同源的口径。

/// 按 reason 取 `pii.read` 的挂点。计数与审计页筛的都是这一串字，所以断言里用的是
/// `PII_ID_CARD_VIEW_REASON` 常量本身而不是重打一遍中文。
fn id_card_traces(conn: &Connection) -> Vec<(String, String)> {
    let mut stmt = conn
        .prepare("SELECT entity, entity_no FROM audit_log WHERE action = 'pii.read' AND reason = ?1 ORDER BY id")
        .unwrap();
    stmt.query_map(params![PII_ID_CARD_VIEW_REASON], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

fn party_code(conn: &Connection, id: i64) -> String {
    conn.query_row("SELECT code FROM party WHERE id = ?1", params![id], |r| r.get(0))
        .unwrap()
}

/// 一张只留电话、没采集证号的档案（`party_save` 里证号是选填）
fn new_party_without_id_card(conn: &Connection, name: &str, phone: &str) -> i64 {
    save_party(
        conn,
        &actor(1, "station_master"),
        PartySaveInput {
            id: None,
            name: Some(name.into()),
            party_type: Some("farmer".into()),
            id_card_no: None,
            phone: Some(phone.into()),
            address: None,
            bank_name: None,
            bank_account: None, bank_account_name: None, default_agency_method_code: None,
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
    .expect("只留电话的建档应成功")
    .id
}

#[test]
fn reading_an_id_card_number_back_leaves_one_trace_pinned_to_the_party() {
    let conn = db();
    let party = new_party(&conn, "证号甲", "341204199301272061");
    let code = party_code(&conn, party);

    let got = party_id_card_view(&conn, &actor(1, "station_master"), party).unwrap();
    assert_eq!(got.as_deref(), Some("341204199301272061"), "回的就是库里那一串全号，界面自己再去掩码");

    let rows = id_card_traces(&conn);
    assert_eq!(rows.len(), 1, "点开一次＝恰好一条 pii.read");
    assert_eq!(
        rows[0],
        ("party".to_string(), code.clone()),
        "痕迹要挂到这张档案的编码上——迎检查的是'谁翻过谁的证号'，挂到磅单或用户上都查不出来"
    );
}

#[test]
fn two_clicks_by_the_same_person_are_two_traces_not_one() {
    // 界面上那一格刻意不走 useQuery：缓存命中就不发请求、也就不留痕，"看过两次"会被抹成
    // 一次。这条断言钉的就是"点一次必发一次"这个契约——想把 IdCardText 改成缓存优先的，先过这关。
    let conn = db();
    let party = new_party(&conn, "证号乙", "341204199301272079");
    let who = actor(1, "station_master");
    assert!(party_id_card_view(&conn, &who, party).unwrap().is_some());
    assert!(party_id_card_view(&conn, &who, party).unwrap().is_some());
    assert_eq!(id_card_traces(&conn).len(), 2, "同一人连看两次＝两次访问，一次都不能被缓存吃掉");
}

#[test]
fn a_number_that_is_not_there_reads_back_empty_and_leaves_no_trace() {
    let conn = db();
    // ① 档案根本不存在：枚举 id 去拖别人的证号，读不到，更不该留下一条"看过"
    assert_eq!(party_id_card_view(&conn, &actor(1, "station_master"), 999_999).unwrap(), None);
    // ② 只留电话建档、压根没采集证号——那是正常状态不是错误
    let no_id = new_party_without_id_card(&conn, "只留电话的", "13500000002");
    assert_eq!(party_id_card_view(&conn, &actor(1, "station_master"), no_id).unwrap(), None);
    // ③ 档案已停用（软删）：`deleted_at IS NULL` 那道闸在读通道上同样成立
    let gone = new_party(&conn, "证号丙", "341204199301272081");
    conn.execute("UPDATE party SET deleted_at = datetime('now','localtime') WHERE id = ?1", params![gone])
        .unwrap();
    assert_eq!(party_id_card_view(&conn, &actor(1, "station_master"), gone).unwrap(), None);
    assert_eq!(id_card_traces(&conn).len(), 0, "三种'读不到'都不许记成看过——与照片那条同规");
}

#[test]
fn the_read_channel_is_open_to_every_signed_in_role_and_still_names_who() {
    // 不设岗位闸是刻意的，与 `party_photo_view` 头上那句同一口径：viewer/磅员也要能核对档案，
    // 管住这件事的是留痕而不是角色。哪天有人顺手在这里加一道 check_role，这条会红。
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "证号丁", "341204199301272085");
    assert!(party_id_card_view(&conn, &actor(2, "weigher"), party).unwrap().is_some());
    let rows = id_card_traces(&conn);
    assert_eq!(rows.len(), 1, "磅员读得到，但痕迹照记一条");
    let who: String = conn
        .query_row("SELECT actor_name FROM audit_log WHERE action = 'pii.read' AND reason = ?1", params![PII_ID_CARD_VIEW_REASON], |r| r.get(0))
        .unwrap();
    assert_eq!(who, "测试2", "痕迹要署得出具体的操作人，不是'某个人看过'");
}

#[test]
fn party_rows_carry_the_photo_reference_through_list_and_detail() {
    let conn = db();
    let dir = PhotoDir::new("dto");
    let a = new_party(&conn, "带照辛", "341204199301272058");
    let b = new_party(&conn, "无照壬", "341204199301272059");
    set_party_photo(&conn, &dir.path, &actor(1, "station_master"), photo_input(a, &staged_photo(&dir.path, "h.bmp", &fake_bmp("face-h"))))
        .unwrap();

    // 列表也要带这个字段：档案页据此决定"要不要去读图"，缺了它列表就会逐个空查
    let rows = list_parties(&conn, "", None).unwrap();
    let by_id = |id: i64| rows.iter().find(|x| x.id == id).unwrap().photo_attachment_id;
    assert!(by_id(a).is_some());
    assert_eq!(by_id(b), None);
    assert!(get_party(&conn, b).unwrap().unwrap().party.photo_attachment_id.is_none());
}

// --------------------------------------------------------- 制单后就地补改车牌 / 备注

fn update_meta_no(conn: &Connection, no: &str, vehicle: Option<&str>, remark: Option<&str>) -> Option<banghe_lib::orders::WeighOrder> {
    update_meta(
        conn,
        &actor(1, "weigher"),
        UpdateOrderInput { order_no: no.into(), vehicle_no: vehicle.map(str::to_string), remark: remark.map(str::to_string), operator_id: None, custom_values: None },
    )
    .unwrap()
}

fn meta_audit_count(conn: &Connection, no: &str) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM audit_log WHERE action='order.update' AND entity_no=?1", params![no], |r| r.get(0)).unwrap()
}

#[test]
fn meta_edit_autosaves_vehicle_and_remark_with_one_audit_per_change() {
    let conn = db();
    ensure_users(&conn);
    let no = create(&conn, new_party(&conn, "补录车牌", "341204199301272060"), xm_id(&conn));

    // 改车牌 + 补备注：一次事务两条都落，回读到的就是库里的样子
    let o = update_meta_no(&conn, &no, Some("皖K88888"), Some("带皮带过磅")).unwrap();
    assert_eq!(o.vehicle_no.as_deref(), Some("皖K88888"));
    assert_eq!(o.remark.as_deref(), Some("带皮带过磅"));
    assert_eq!(meta_audit_count(&conn, &no), 1, "一次改动画两个字段仍只留一条审计");

    // 值没变：既不写库也不留痕（防抖抖动 / 卸载补发都不该在审计表里堆"改了个寂寞"）
    let same = update_meta_no(&conn, &no, Some("皖K88888"), Some("带皮带过磅")).unwrap();
    assert_eq!(same.vehicle_no.as_deref(), Some("皖K88888"));
    assert_eq!(meta_audit_count(&conn, &no), 1, "无变化不该再记一条");

    // 空串 / 仅空格 → 清除该字段（对齐前端 trim 后落 null）
    let cleared = update_meta_no(&conn, &no, Some("   "), None).unwrap();
    assert_eq!(cleared.vehicle_no, None);
    assert_eq!(cleared.remark, None);
    assert_eq!(meta_audit_count(&conn, &no), 2, "把车牌和备注都清空又是一次变更");
}

#[test]
fn meta_edit_is_not_blocked_by_settlement_state() {
    // 车牌/备注不碰钱也不碰状态机：过磅、结算途中照样能就地补改（与 grade 的 PRE_SETTLE 闸门刻意不同）
    let conn = db();
    ensure_users(&conn);
    let no = create(&conn, new_party(&conn, "结算后补车牌", "341204199301272061"), xm_id(&conn));
    capture_gross(&conn, &no, 52000);
    // 只改这两个字段不该被任何状态闸门挡下
    let o = update_meta_no(&conn, &no, Some("豫B00001"), Some("复检留样")).unwrap();
    assert_eq!(o.vehicle_no.as_deref(), Some("豫B00001"));
    assert_eq!(o.remark.as_deref(), Some("复检留样"));
}

// ------------------------------------------------ 品种：制单必填 · 存量无品种单照旧可读

/// 造一张**没定品种**的单。制单这一步品种现在是必填（`create_order` 直接拒，见下一条），
/// 所以这种单只可能来自两处：升级前的存量行、以及事后被 `order_set_variety` 清空的那类。
/// 它们还在库里，读路径（详情 / 在途看板 / 列表 / 台账 / 码单）必须照旧看得见——
/// 车就在磅上、看板说没车，是最坏的一种丢单。
fn create_no_variety(conn: &Connection, party: i64) -> String {
    let no = create(conn, party, xm_id(conn));
    set_variety(conn, &actor(1, "weigher"), variety_adjust(&no, None)).expect("把品种清回未定应成功");
    no
}

/// 取号那一次到底吃没吃流水号（闸门不过时不许把号吃掉，05 §3.5）
fn seq_rows(conn: &Connection) -> i64 {
    let ym = Local::now().format("%Y%m").to_string();
    conn.query_row("SELECT COUNT(*) FROM seq_counter WHERE prefix_key = ?1", params![format!("BD:01:{ym}")], |r| r.get(0))
        .unwrap()
}

/// 兑现在源码里的那条规矩：**品种在取号这一刻就是必填**。它是这一单往后一切的锚——
/// 结算的单价要对回价目表、化验的指标集与扣量基准全来自品种档案，空着取号等于把这两件事
/// 都往后拖，拖到卸完货才发现，价格已经错过一次对照。
#[test]
fn a_new_order_must_carry_its_variety() {
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "没报品种就取号", "341204199301272116");
    let e = create_order(
        &conn,
        &actor(1, "weigher"),
        CreateOrderInput { fees: None,
            party_id: party,
            variety_id: None,
            vehicle_no: None,
            warehouse_id: None,
            slot_id: None,
            remark: None,
            card_no: Some(free_card(&conn)),
            allow_no_card: false,
            registered_by: None,
            weight_source: "scale".into(),
            custom_values: None,
        },
    )
    .unwrap_err();
    assert!(e.contains("收购品种"), "要说清缺的是品种（磅员照着念就能补），实际：{e}");
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get::<_, i64>(0)).unwrap(), 0, "闸门不过不许留半张单");
    assert_eq!(seq_rows(&conn), 0, "也不该白白吃掉一个流水号");
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM audit_log WHERE action='order.create'", [], |r| r.get::<_, i64>(0)).unwrap(),
        0,
        "没成的单不许留审计，否则账面多一笔没有实体的动作"
    );

    // 补上品种就照常出号，且是这一天的第 1 号——被拦下的那次没有占位
    let no = create(&conn, party, xm_id(&conn));
    assert!(no.ends_with("000001"), "被拦下的那次不许占号，实际：{no}");
}

/// 一个停用品种：验"给了品种仍要在册且启用"这条闸——停用档案只许存量单读出来，不许再挂新单
fn seed_inactive_variety(conn: &Connection, code: &str) -> i64 {
    conn.execute(
        "INSERT INTO grain_variety (code, name, category, enabled_indicators_json, sort_order, is_active, created_at)
         VALUES (?1, ?2, '主粮', '[\"moisture\"]', 90, 0, '2026-09-01T08:00:00.000')",
        params![code, "淘汰杂粮"],
    )
    .unwrap();
    conn.last_insert_rowid()
}

/// 结算框/化验区那个品种下拉提交的最小 payload：事由留空，审计里落「未填写」
fn variety_adjust(no: &str, v: Option<i64>) -> VarietyAdjustInput {
    VarietyAdjustInput { order_no: no.into(), variety_id: v, reason: String::new(), operator_id: None }
}

fn variety_audit(conn: &Connection, no: &str) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT reason FROM audit_log WHERE action='order.variety' AND entity_no=?1 ORDER BY id")
        .unwrap();
    stmt.query_map(params![no], |r| r.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

/// 被闸门拦下的化验不许落库：报个错就把报告写进去，等于凭空多一张化验单
fn qc_count(conn: &Connection, no: &str) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM qc_report WHERE order_id = (SELECT id FROM weigh_order WHERE order_no = ?1)",
        params![no],
        |r| r.get(0),
    )
    .unwrap()
}

#[test]
fn an_order_without_variety_still_reads_back_on_every_path() {
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "先到站后报品种", "341204199301272111");
    let no = create_no_variety(&conn, party);

    let o = load_order_full(&conn, &no).unwrap().expect("详情读得回来");
    assert_eq!(o.variety_id, None, "品种列就是 NULL，不是某个默认品种");
    assert_eq!(o.variety_name, None);
    // 时间轴与审计里那一格必须写「未定品种」——打出 "null" 的磅单没人敢签。
    // 时间轴那条是 `build_timeline` 在**读的时候**按 `o.variety_name` 现算的（不是照抄审计），
    // 所以这一条钉的正是读路径对 NULL 的处置
    let timeline = o.timeline.clone().unwrap_or_default();
    assert!(
        timeline.iter().any(|e| e.action == "order.create" && e.detail.as_deref().is_some_and(|d| d.contains("未定品种"))),
        "时间轴要写「未定品种」，实际：{:?}",
        timeline.iter().map(|e| (&e.action, &e.detail)).collect::<Vec<_>>()
    );
    // 清品种那一次落的审计（这张单的来路）同样不许打 null
    let audited: String = conn
        .query_row("SELECT reason FROM audit_log WHERE action='order.variety' AND entity_no = ?1", params![&no], |r| r.get(0))
        .unwrap();
    assert!(audited.contains("未定品种"), "审计 detail 同样不许打 null，实际：{audited}");

    // 在途看板读的是 v_open_order：那支视图没换成 LEFT JOIN，这张单就从看板上凭空消失——
    // 车就在磅上、看板说没车，这是最坏的一种丢单，所以单独钉一条。
    let in_view: i64 = conn
        .query_row("SELECT COUNT(*) FROM v_open_order WHERE order_no = ?1", params![&no], |r| r.get(0))
        .unwrap();
    assert_eq!(in_view, 1, "没品种的在途单必须还在看板视图里");
    assert!(open_orders(&conn).unwrap().iter().any(|x| x.order_no == no), "open_orders 也要含这张单");

    // 列表：能查得到、汇总也带上它（净重为零所以金额不变），按品种筛又确实筛得掉
    let listed = list_orders(&conn, &filters()).unwrap();
    assert!(listed.rows.iter().any(|r| r.order_no == no), "磅单列表不许漏掉没品种的单");
    let mut f_variety = filters();
    f_variety.variety_id = Some(serde_json::json!(xm_id(&conn)));
    let by_variety = list_orders(&conn, &f_variety).unwrap();
    assert!(!by_variety.rows.iter().any(|r| r.order_no == no), "按具体品种筛时这张单该被筛掉");
}

#[test]
fn variety_is_a_hard_gate_before_qc_and_settlement() {
    // 制单那边已经有闸了，但库里仍可能有没品种的单（存量行 / 事后被清空），
    // 所以化验与结算各自的闸门一条都不能撤——这时拦住才是最后一道防线
    let conn = db();
    ensure_users(&conn);
    let xm = xm_id(&conn);
    seed_price(&conn, xm);
    let no = create_no_variety(&conn, new_party(&conn, "库存单没品种", "341204199301272112"));
    capture_gross(&conn, &no, 52000);
    capture_tare(&conn, &no, 12000, None);

    // 化验的指标集、限值与扣量基准全部来自品种：没品种的化验单它的 grade 无从判定
    let e = try_qc(&conn, &no).unwrap_err();
    assert!(e.contains("还没有定收购品种"), "化验该拦下并说清缺什么，实际：{e}");
    assert_eq!(qc_count(&conn, &no), 0, "被拦下的化验不许落库");

    // 单价由前端送、服务端只判它 >0：品种是唯一能对回价目表的锚，这道闸必须在服务端
    let e = settle_full(&conn, &no, |_| {}).unwrap_err();
    assert!(e.contains("还没有定收购品种"), "结算该拦下并说清缺什么，实际：{e}");

    // 补定品种（结算框与化验区那个下拉走的就是这一条命令）→ 化验、结算一路走通
    let after = set_variety(&conn, &actor(3, "inspector"), variety_adjust(&no, Some(xm))).unwrap().expect("单应存在");
    assert_eq!(after.variety_id, Some(xm));
    assert_eq!(after.variety_name.as_deref(), Some("小麦"));
    accept_qc(&conn, &no);
    let r = settle_now(&conn, &no, 240000, true);
    assert_eq!(r.settlement.payable_fen, (40000 * 240000) / 10_000, "补上品种后金额与原口径一致");
}

/// `order_set_variety` 的四条：合法改判留痕、停用品种拒、已结算拒、值未变既不写库也不留痕
#[test]
fn set_variety_gates_and_stays_silent_when_nothing_changed() {
    let conn = db();
    ensure_users(&conn);
    let xm = xm_id(&conn);
    let ym = conn.query_row("SELECT id FROM grain_variety WHERE code='YM'", [], |r| r.get::<_, i64>(0)).unwrap();
    let dead = seed_inactive_variety(&conn, "ZZ");
    let no = create_no_variety(&conn, new_party(&conn, "改品种留痕", "341204199301272113"));
    // 这张单的来路是"先有品种、后被清成未定"，所以起点本来就有一条痕；下面判的是一共再多几条
    let base = variety_audit(&conn, &no).len();

    // 清成"仍然没定"＝值没变：库里这行不该被 touch，审计表里更不该有"改了个寂寞"
    set_variety(&conn, &actor(1, "weigher"), variety_adjust(&no, None)).unwrap().expect("单应存在");
    assert_eq!(variety_audit(&conn, &no).len(), base, "没变出一道痕迹就是噪音");

    // 停用的品种档案只许存量单读出来，不许再挂新单
    let e = set_variety(&conn, &actor(1, "weigher"), variety_adjust(&no, Some(dead))).unwrap_err();
    assert!(e.contains("不存在或已停用"), "实际：{e}");

    set_variety(&conn, &actor(1, "weigher"), variety_adjust(&no, Some(xm))).unwrap().expect("定品种应成功");
    let a = variety_audit(&conn, &no);
    assert_eq!(a.len(), base + 1, "定一次品种只留一条痕");
    assert!(a.last().unwrap().contains("未定品种 → 小麦"), "审计要写得清旧→新，实际：{a:?}");
    set_variety(&conn, &actor(1, "weigher"), variety_adjust(&no, Some(xm))).unwrap().expect("重复提交同一值不该报错");
    assert_eq!(variety_audit(&conn, &no).len(), base + 1, "值没变就不该再记一条");

    set_variety(&conn, &actor(1, "weigher"), variety_adjust(&no, Some(ym))).unwrap().expect("换成另一个品种应成功");
    let a = variety_audit(&conn, &no);
    assert_eq!(a.len(), base + 2, "两次改判两条痕");
    assert!(a.last().unwrap().contains("小麦 → 玉米"), "改判痕要写清新旧，实际：{a:?}");

    // 已结算：钱的凭据已经按这个品种印出去了，要改只能由站长红冲重录
    seed_price(&conn, ym);
    let paid = create(&conn, new_party(&conn, "已结算改品种", "341204199301272114"), xm);
    capture_gross(&conn, &paid, 52000);
    capture_tare(&conn, &paid, 12000, None);
    settle_now(&conn, &paid, 240000, true);
    let e = set_variety(&conn, &actor(1, "station_master"), variety_adjust(&paid, Some(ym))).unwrap_err();
    assert!(e.contains("已结算") && e.contains("红冲"), "要说清去走红冲，实际：{e}");
    assert_eq!(variety_audit(&conn, &paid), Vec::<String>::new(), "被拦下的改判不留痕");
}

/// `order_set_party`（支付前改售粮人）：合法换人留痕、目标档案不存在拒、值没变不留痕；
/// 已结算未付的单要「结算后改单」权限、结算单归属一并平移；本单付过钱一律拦下走红冲。
#[test]
fn set_party_gates_and_moves_the_settlement_with_it() {
    let conn = db();
    ensure_users(&conn);
    let xm = xm_id(&conn);
    seed_price(&conn, xm);
    let a = new_party(&conn, "张三甲", "341204199301272121");
    let b = new_party(&conn, "李四乙", "341204199301272122");
    let party_audit = |no: &str| -> Vec<String> {
        let mut st = conn
            .prepare("SELECT reason FROM audit_log WHERE action='order.party' AND entity_no=?1 ORDER BY id")
            .unwrap();
        let rows = st.query_map(params![no], |r| r.get::<_, Option<String>>(0)).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        rows.into_iter().map(|r| r.unwrap_or_default()).collect()
    };
    let party_adjust = |no: &str, p: i64| PartyAdjustInput {
        order_no: no.to_string(),
        party_id: p,
        reason: "制单选错了人".into(),
        operator_id: None,
    };

    // ① 结算前：磅员就能换人（与车牌同一道 order.create 闸），读路径 JOIN 活引用，审计写清新旧
    let no = create(&conn, a, xm);
    let o = set_party(&conn, &actor(2, "weigher"), party_adjust(&no, b)).unwrap().expect("单应存在");
    assert_eq!(o.party_id, b, "磅单归属应换成新售粮人");
    assert_eq!(o.party_name, "李四乙", "读路径按档案现取，不存旧名快照");
    let audited = party_audit(&no);
    assert_eq!(audited.len(), 1, "换一次人只留一条痕");
    assert!(audited[0].contains("张三甲 → 李四乙") && audited[0].contains("制单选错了人"), "实际：{audited:?}");

    // ② 目标档案不存在：拦下并说清
    let e = set_party(&conn, &actor(2, "weigher"), party_adjust(&no, 999_999)).unwrap_err();
    assert!(e.contains("不存在或已删除"), "实际：{e}");
    assert_eq!(party_audit(&no).len(), 1, "被拦下的换人不留痕");

    // ③ 值没变：既不写库也不留痕（审计表里不该有"改了个寂寞"的噪音）
    set_party(&conn, &actor(2, "weigher"), party_adjust(&no, b)).unwrap().expect("重复提交同一值不该报错");
    assert_eq!(party_audit(&no).len(), 1, "值没变就不该再记一条");

    // ④ 已结算但一分未付：放开给有「结算后改单」权限的岗位——磅员拦下，站长放行，
    //    且结算单归属跟着平移（party_id / payee_name），收款计划重置回「付款时再定」
    let no2 = create(&conn, a, xm);
    capture_gross(&conn, &no2, 52000);
    capture_tare(&conn, &no2, 12000, None);
    settle_now(&conn, &no2, 240000, false);
    let e = set_party(&conn, &actor(2, "weigher"), party_adjust(&no2, b)).unwrap_err();
    assert!(e.contains("结算后改单"), "实际：{e}");
    assert_eq!(party_audit(&no2), Vec::<String>::new(), "被拦下的换人不留痕");
    let o = set_party(&conn, &actor(1, "station_master"), party_adjust(&no2, b)).unwrap().expect("站长应可改");
    assert_eq!(o.party_id, b);
    let (spid, spname, choice): (i64, String, String) = conn
        .query_row(
            "SELECT s.party_id, s.payee_name, s.payee_choice FROM settlement s
             JOIN settlement_order so ON so.settlement_id = s.id
             WHERE so.order_id = (SELECT id FROM weigh_order WHERE order_no = ?1)",
            params![&no2],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(spid, b, "结算单归属应跟着平移");
    assert_eq!(spname, "李四乙", "payee_name 快照要落到新售粮人名下");
    assert_eq!(choice, "unset", "收款计划重置为「付款时再定」");
    let audited2 = party_audit(&no2);
    assert!(audited2[0].contains("结算单归属一并平移"), "平移结算单这件事要留痕，实际：{audited2:?}");

    // ⑤ 当场付清：钱已经动过，站长也拦——改已入账的归属是红冲的事
    let no3 = create(&conn, a, xm);
    capture_gross(&conn, &no3, 52000);
    capture_tare(&conn, &no3, 12000, None);
    settle_now(&conn, &no3, 240000, true);
    let e = set_party(&conn, &actor(1, "station_master"), party_adjust(&no3, b)).unwrap_err();
    assert!(e.contains("已付款") && e.contains("红冲"), "要说清去走红冲，实际：{e}");
    assert_eq!(party_audit(&no3), Vec::<String>::new(), "被拦下的换人不留痕");
}

/// 定价 / 改价（02 §F1.4，2026-09-14）：价是成交的前提，票面要把它印给客户，
/// 所以偏离价目表就是一次真实议价——**可以**留一句事由，但不留也放行（事由选填）；
/// 已结算的单则一律不许再改（只能走红冲）。
#[test]
fn set_price_keeps_reason_optional_and_blocks_settled_orders() {
    let conn = db();
    ensure_users(&conn);
    let xm = xm_id(&conn);
    let list_id = seed_price(&conn, xm);
    let party = new_party(&conn, "定价留痕", "341204199301272116");
    // 制单即带挂牌价：农户到站先问价，票打出来之前价就得在单上
    let no = create(&conn, party, xm);
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(o.price_fen_per_ton, Some(240000), "制单应按价目表带出挂牌价");
    assert_eq!(o.price_list_id, Some(list_id));

    let price_audit = |no: &str| -> Vec<String> {
        let mut st = conn
            .prepare("SELECT reason FROM audit_log WHERE action='price.override' AND entity_no=?1 ORDER BY id")
            .unwrap();
        let rows = st.query_map(params![no], |r| r.get::<_, Option<String>>(0)).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
        rows.into_iter().map(|r| r.unwrap_or_default()).collect()
    };
    let adjust = |price: i64, reason: &str| PriceAdjustInput {
        order_no: no.clone(),
        price_fen_per_ton: price,
        price_list_id: None,
        reason: reason.into(),
        operator_id: None,
    };

    // ① 照价目执行：事由不必填，取价来源记回那一行
    let o = set_price(&conn, &actor(1, "weigher"), PriceAdjustInput { price_list_id: Some(list_id), ..adjust(240000, "") }).unwrap().unwrap();
    assert_eq!((o.price_fen_per_ton, o.price_list_id, o.price_override_reason.clone()), (Some(240000), Some(list_id), None));
    assert!(price_audit(&no).is_empty(), "值没变就不该留痕");

    // ② 偏离价目、写清事由 → 落价、清掉取价来源、审计里能看见前后值
    let o = set_price(&conn, &actor(1, "weigher"), adjust(250000, "当日市场价上浮，站长口头确认")).unwrap().unwrap();
    assert_eq!(o.price_fen_per_ton, Some(250000));
    assert_eq!(o.price_override_reason.as_deref(), Some("当日市场价上浮，站长口头确认"));
    assert_eq!(o.price_list_id, None, "议价即与价目表脱钩（0001_init.sql:217）");
    let a = price_audit(&no);
    assert_eq!(a.len(), 1, "改一次价只留一条痕");
    assert!(a[0].contains("2.400") && a[0].contains("2.500"), "审计要写清前后值，实际：{a:?}");

    // ③ 不写事由同样放行（选填）：价照落、事由那列落 NULL，审计里写明"没写"而不是留一句空的
    let o = set_price(&conn, &actor(1, "weigher"), adjust(260000, "")).unwrap().unwrap();
    assert_eq!((o.price_fen_per_ton, o.price_override_reason.clone()), (Some(260000), None), "选填＝不写也落价");
    let a = price_audit(&no);
    assert_eq!(a.len(), 2);
    assert!(a[1].contains("未填写改价事由"), "没写事由审计里要写明没写，实际：{a:?}");

    // ④ 改回价目表价：事由随之清空（照价目执行不是议价）
    let o = set_price(&conn, &actor(1, "weigher"), PriceAdjustInput { price_list_id: Some(list_id), ..adjust(240000, "") }).unwrap().unwrap();
    assert_eq!((o.price_fen_per_ton, o.price_override_reason.clone()), (Some(240000), None));

    // ⑤ 已结算但一分未付（payment_status=unpaid）：不再一律挡红冲，但改价收紧到仅站长——磅员先被挡回
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None);
    settle_now(&conn, &no, 240000, false); // pay_now=false ⇒ 挂账，payment_status = unpaid
    let e = set_price(&conn, &actor(1, "weigher"), adjust(260000, "市场价又涨了")).unwrap_err();
    assert!(e.contains("结算后改单"), "已结算改价要挡在无「结算后改单」权限的岗位之外，实际：{e}");
    assert_eq!(price_audit(&no).len(), 3, "被拦下的改价不留痕");

    // ⑥ 站长改这张已结算未付款单的价：单价落库，货款/应付按结算重量重算，并回写结算单与明细
    //    结算重量 = 净重 100000(0.1kg)、无扣量扣款 ⇒ 货款 = 260000 × 100000 ÷ 10000 = 2600000 分
    let o = set_price(&conn, &actor(2, "station_master"), adjust(260000, "市场价又涨了")).unwrap().unwrap();
    assert_eq!(o.price_fen_per_ton, Some(260000));
    assert_eq!(
        (o.goods_amount_fen, o.payable_amount_fen, o.payment_status.as_str()),
        (Some(2600000), Some(2600000), "unpaid"),
        "改价后货款/应付须随结算重量重算，且未付款仍挂账"
    );
    let (sg, sp): (i64, i64) = conn
        .query_row(
            "SELECT s.total_goods_fen, s.payable_fen FROM settlement s
             JOIN settlement_order so ON so.settlement_id = s.id
             WHERE so.order_id = (SELECT id FROM weigh_order WHERE order_no = ?1)",
            params![no],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((sg, sp), (2600000, 2600000), "结算单货款/应付须与本单同步重算");
    let (sog, sop): (i64, i64) = conn
        .query_row(
            "SELECT goods_amount_fen, price_fen_per_ton FROM settlement_order
             WHERE order_id = (SELECT id FROM weigh_order WHERE order_no = ?1)",
            params![no],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((sog, sop), (2600000, 260000), "结算明细按重算后的货款/单价回写");
    assert_eq!(price_audit(&no).len(), 4, "改价成功留一条痕");

    // ⑦ 一旦付过款（payment_status ≠ unpaid），改价重新锁死——票面=账上不能再被单方改动
    conn.execute(
        "UPDATE weigh_order SET payment_status = 'partial', paid_amount_fen = 100000 WHERE order_no = ?1",
        params![no],
    )
    .unwrap();
    let e = set_price(&conn, &actor(2, "station_master"), adjust(270000, "再涨")).unwrap_err();
    assert!(e.contains("红冲"), "付过款要说清走红冲/退款，实际：{e}");
    assert_eq!(price_audit(&no).len(), 4, "被拦下的改价不留痕");
}

/// 还没定品种的单不许定价：价对不回价目表，"偏离了多少"在库里没有任何一处能发现
#[test]
fn set_price_requires_a_variety() {
    let conn = db();
    ensure_users(&conn);
    let no = create_no_variety(&conn, new_party(&conn, "无品种定价", "341204199301272117"));
    let e = set_price(
        &conn,
        &actor(1, "weigher"),
        PriceAdjustInput { order_no: no.clone(), price_fen_per_ton: 240000, price_list_id: None, reason: "现场谈的价".into(), operator_id: None },
    )
    .unwrap_err();
    assert!(e.contains("品种"), "实际：{e}");
}

/// 全链路时间轴要把「碰钱碰账」的字段改写显式带出来（迎检时一眼看到谁把价从多少改成多少），
/// 而车牌 / 备注这类不碰钱碰账的轻字段只留在操作日志、不进这条链。
/// 同时改写节点必须带区分标记（warning 色 +「改」字前缀），与主链正常步骤分得开。
#[test]
fn timeline_surfaces_sensitive_edits_but_not_light_ones() {
    let conn = db();
    ensure_users(&conn);
    let xm = xm_id(&conn);
    seed_price(&conn, xm);
    let no = create(&conn, new_party(&conn, "改写进链", "341204199301272118"), xm);

    // 改价（敏感）：偏离价目、写清事由，审计 reason 落「单价 2.400 → 2.500：…」
    set_price(
        &conn,
        &actor(1, "weigher"),
        PriceAdjustInput { order_no: no.clone(), price_fen_per_ton: 250000, price_list_id: None, reason: "当日市场价上浮，站长口头确认".into(), operator_id: None },
    )
    .unwrap()
    .unwrap();

    // 改车牌 / 备注（轻字段）：审计里确实留了痕，但它不该爬到时间轴上
    update_meta_no(&conn, &no, Some("皖K88888"), Some("皮重按农户要求调整"));
    assert_eq!(meta_audit_count(&conn, &no), 1, "轻字段仍照常落操作日志审计");

    let tl = load_order_full(&conn, &no).unwrap().unwrap().timeline.unwrap();

    // 敏感改写进链：带区分标记，detail 用现成的「旧 → 新」串
    let price = tl.iter().find(|e| e.action == "price.override").expect("改价要出现在全链路时间轴");
    assert_eq!(price.tone, "warning", "改写节点要 warning 色，与主链步骤区分");
    assert_eq!(price.label, "改价", "加「改」字前缀标识这是一次事后修改");
    assert!(price.detail.as_deref().is_some_and(|d| d.contains("→")), "detail 要看得见前后值，实际：{:?}", price.detail);

    // 轻字段不进链
    assert!(
        !tl.iter().any(|e| e.action == "order.update"),
        "车牌/备注属轻字段，只留操作日志，不得混进时间轴；实际链：{:?}",
        tl.iter().map(|e| &e.action).collect::<Vec<_>>()
    );
}

#[test]
fn creating_with_an_inactive_variety_is_still_refused() {
    // 必填的是"必须给一个品种"，不是"给什么都行"：给了就得过在册 + 启用那道闸（02 §F6.1）
    let conn = db();
    ensure_users(&conn);
    let dead = seed_inactive_variety(&conn, "ZZ");
    let e = create_order(
        &conn,
        &actor(1, "weigher"),
        CreateOrderInput { fees: None,
            party_id: new_party(&conn, "选了停用品种", "341204199301272115"),
            variety_id: Some(dead),
            vehicle_no: None,
            warehouse_id: None,
            slot_id: None,
            remark: None,
            card_no: Some(free_card(&conn)),
            allow_no_card: false,
            registered_by: None,
            weight_source: "scale".into(),
            custom_values: None,
        },
    )
    .unwrap_err();
    assert!(e.contains("停用") || e.contains("不存在"), "实际：{e}");
    assert_eq!(conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get::<_, i64>(0)).unwrap(), 0, "闸门不过不许留半张单");
}

// ========================================================== 整量化（aligned_weight_01kg）

/// 在台账里配一台启用的默认磅。`config` 传扁平表单时按驱动预设套完整模板，
/// 与设备中心「编辑」只给波特率与帧族的现场形态一致。
fn seed_scale(conn: &Connection, config: &str) {
    conn.execute(
        "INSERT INTO device_config (code, name, kind, driver, config_json, is_mock, is_enabled, is_default)
         VALUES ('scale1', '1 号汽车衡', 'scale', 'yaohua_xk3190', ?1, 0, 1, 1)",
        params![config],
    )
    .expect("登记测试地磅");
}

#[test]
fn weigh_record_stores_the_quantized_reading_alongside_the_raw_one() {
    // 04 §2.4 第 4 点「存原始值 + 取整值」欠的那一步：这一列 0001 建库时就有、注释写着
    // "按分度值取整后的值"、详情页专门占一栏，但落库那条 INSERT 是 `VALUES (..., ?4, ?4, ...)`，
    // 于是它从来没记过法定读数。这一条钉住"两列两个值"。
    let conn = db();
    ensure_users(&conn);
    seed_scale(&conn, r#"{"port":"COM3","baud":9600}"#);
    let party = new_party(&conn, "王五", "341204199301272017");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let no = create(&conn, party, xm);

    capture_gross(&conn, &no, 5640);
    let o = load_order_full(&conn, &no).unwrap().unwrap();
    let r = &o.records.as_ref().unwrap()[0];
    assert_eq!(r.weight_01kg, 5640, "原始值照存，取整不得把它盖掉");
    assert_eq!(r.aligned_weight_01kg, 5600, "这台磅的分度是 10 kg（耀华预设），564.0 就近到 560.0");
    assert_eq!(r.device_code, "scale1");

    // 当轮拍板的边界：整量化只管轨迹列，单头与结算照旧吃原始捕获值。
    // 哪天要改这一条（让票面与库里都是法定值），会真实改变结算金额，得重新拍板——
    // 这条断言就是那一次的门槛，别顺手把它改成"看起来更一致"的样子。
    assert_eq!(o.gross_weight_01kg, Some(5640), "单头毛重仍是原始捕获值");
}

#[test]
fn manual_capture_is_quantized_by_the_scale_that_is_actually_on_site() {
    // 手录是**这台磅的替身读数**（04 §2.4 第 5 点）：仪表坏了不等于法制分度消失了，
    // 磅员敲 564.3 落库仍是 560.0。而 `device_id` 那一列记 NULL 是另一件事——
    // "没人替这一捕的在线状态背书"，与取整用哪台磅的模板无关。
    let conn = db();
    ensure_users(&conn);
    seed_scale(&conn, r#"{"align":{"division_01kg":100,"mode":"floor_div"}}"#);
    let party = new_party(&conn, "赵六", "341204199301272018");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let no = create(&conn, party, xm);

    capture(
        &conn,
        &actor(2, "weigher"),
        CaptureInput {
            order_no: no.clone(),
            weigh_type: "gross".into(),
            weight_01kg: 5690,
            source: "manual".into(),
            operator_id: None,
            raw_frame: None,
            has_photo: Some(false),
            tare_override: None,
            tare_warning: None,
            frames: Vec::new(),
            tare_confirmed: None,
        },
    )
    .unwrap();
    let r = &load_order_full(&conn, &no).unwrap().unwrap().records.unwrap()[0];
    assert_eq!((r.weight_01kg, r.aligned_weight_01kg), (5690, 5600), "floor_div：向下到 560.0");
    assert_eq!(r.source, "manual");
    assert_eq!(r.device_code, "—", "手录没有设备归属，这一列与取整依据是两件事");
}

#[test]
fn capture_without_any_enabled_scale_leaves_the_quantized_column_equal_to_raw() {
    // 台账里没有启用的磅（新站还没登记、或磅全停用）→ 没有设备就没有分度，
    // 绝不套文档默认的 10 kg 去改动录进来的数。这一条同时是"不许擅自加默认限制"的哨兵。
    let conn = db();
    ensure_users(&conn);
    let party = new_party(&conn, "钱七", "341204199301272019");
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let no = create(&conn, party, xm);

    capture_gross(&conn, &no, 5643);
    let r = &load_order_full(&conn, &no).unwrap().unwrap().records.unwrap()[0];
    assert_eq!(r.weight_01kg, 5643);
    assert_eq!(r.aligned_weight_01kg, 5643, "没有启用的磅时整量化 = 读数");
}

// ==================================================== 数据一致性修复回归（外部审查复核）

/// P0：作废一张「已结算 + 去向已定」的入库磅单，必须把库存账入库侧那条 in 投影一并撤掉，
/// 否则磅单退出汇总、结存却还挂着那几吨 → 库存虚增。
#[test]
fn voiding_a_settled_order_with_destination_reverses_the_stock_in_projection() {
    let conn = db();
    ensure_users(&conn);
    let keeper = ensure_keeper(&conn);
    let wh = seed_warehouse(&conn, "CW-VOID", true);
    let xm = xm_id(&conn);
    seed_price(&conn, xm);
    let p = new_party(&conn, "库存作废", "341204199301272181");
    let no = create(&conn, p, xm);
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None); // 结算重量 = 净重 100000（0.1kg）
    assign(&conn, keeper, &no, Some(wh), None).unwrap();
    settle_now(&conn, &no, 240000, false);

    let oid: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no=?1", params![no], |r| r.get(0)).unwrap();
    let in_rows = |c: &Connection| c
        .query_row(
            "SELECT COUNT(*) FROM stock_movement WHERE kind='in' AND order_id=?1 AND reversal_of_id IS NULL",
            params![oid],
            |r| r.get::<_, i64>(0),
        )
        .unwrap();
    let in_qty = |c: &Connection| c
        .query_row(
            "SELECT COALESCE(SUM(weight_01kg),0) FROM stock_movement WHERE kind='in' AND order_id=?1 AND reversal_of_id IS NULL",
            params![oid],
            |r| r.get::<_, i64>(0),
        )
        .unwrap();
    assert_eq!(in_rows(&conn), 1, "结算且去向已定 → 库存账应有一条入库投影");
    assert_eq!(in_qty(&conn), 100000);

    void_order(&conn, &actor(1, "station_master"), void_input(&no, "作废已入仓的单必须把库存扣回")).unwrap();

    assert_eq!(in_rows(&conn), 0, "作废后入库投影必须撤掉，否则结存虚增");
    assert_eq!(in_qty(&conn), 0);
    let bal = banghe_lib::stock::balance(&conn).unwrap();
    assert!(
        bal.iter().all(|b| b.warehouse_id != wh || b.in_01kg == 0),
        "作废后该仓房入库侧结存应归零：{bal:?}"
    );
}

/// P1：已结算挂账单被站长改价到应付归零后——磅单、结算单付款状态必须一起翻成 paid，零元单退出挂账；
/// 且库存账入库侧那条投影的金额/单价要跟着改价后的磅单同步，不能停在结算时的旧值。
#[test]
fn repricing_a_settled_credit_to_zero_pays_off_settlement_and_resyncs_stock() {
    let conn = db();
    ensure_users(&conn);
    let keeper = ensure_keeper(&conn);
    let wh = seed_warehouse(&conn, "CW-REPRICE", true);
    let xm = xm_id(&conn);
    seed_price(&conn, xm);
    let p = new_party(&conn, "改价归零", "341204199301272182");
    let no = create(&conn, p, xm);
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None);
    assign(&conn, keeper, &no, Some(wh), None).unwrap();
    // 结算：货款 240000×100000÷10000 = 2400000，扣款 1400000 ⇒ 应付 1000000，挂账未付
    settle_full(&conn, &no, |i| i.deduction_fee_fen = 1_400_000).unwrap().expect("应可结算");
    let oid: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no=?1", params![no], |r| r.get(0)).unwrap();
    let stock_amount = |c: &Connection| c
        .query_row(
            "SELECT amount_fen FROM stock_movement WHERE kind='in' AND order_id=?1 AND reversal_of_id IS NULL",
            params![oid],
            |r| r.get::<_, Option<i64>>(0),
        )
        .unwrap();
    assert_eq!(stock_amount(&conn), Some(2_400_000), "结算后库存投影记的是货款 2400000");

    // 改价到 140000 ⇒ 新货款 1400000 = 扣款 ⇒ 应付 0（未付款单允许站长改价）
    set_price(
        &conn,
        &actor(2, "station_master"),
        PriceAdjustInput { order_no: no.clone(), price_fen_per_ton: 140000, price_list_id: None, reason: "复核后下调至扣款抵满".into(), operator_id: None },
    )
    .unwrap()
    .expect("改价应成功");

    let (o_payable, o_status): (i64, String) = conn
        .query_row("SELECT payable_amount_fen, payment_status FROM weigh_order WHERE id=?1", params![oid], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!((o_payable, o_status.as_str()), (0, "paid"), "磅单应付归零即已付清");
    let (s_payable, s_status): (i64, String) = conn
        .query_row("SELECT s.payable_fen, s.payment_status FROM settlement s JOIN settlement_order so ON so.settlement_id=s.id WHERE so.order_id=?1", params![oid], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap();
    assert_eq!((s_payable, s_status.as_str()), (0, "paid"), "结算单付款状态必须同步翻成 paid，不能仍挂未付");
    let sid: i64 = conn
        .query_row("SELECT s.id FROM settlement s JOIN settlement_order so ON so.settlement_id=s.id WHERE so.order_id=?1", params![oid], |r| r.get(0))
        .unwrap();
    assert!(
        credits(&conn).unwrap().iter().all(|c| c.settlement.id != sid),
        "零元结算单不得留在挂账台账"
    );
    assert_eq!(stock_amount(&conn), Some(1_400_000), "改价后库存投影金额须随货款重算，不能停在 2400000");
}

/// P1：身份证末位 `x` / `X` 是同一证号——指纹须与落库值同口径归一（大写），否则唯一索引放行重复建档。
#[test]
fn same_id_card_lower_and_upper_case_x_is_one_archive() {
    let conn = db();
    let a = new_party(&conn, "末位大写", "34120419930127203X");
    // 同一证号、末位小写 x：查重必须拦下（修复前 id_card_fp 不归一大小写，会放行重复建档）
    let e = save_party(
        &conn,
        &actor(1, "station_master"),
        PartySaveInput {
            id: None,
            name: Some("末位小写".into()),
            party_type: Some("farmer".into()),
            id_card_no: Some("34120419930127203x".into()),
            ..empty_party_input()
        },
    )
    .unwrap_err();
    assert!(e.contains("已建档") && e.contains("末位大写"), "大小写末位应视为同一证号：{e}");
    // 两条路径落库的指纹一致（与 enc 的大写归一同口径）
    let fp_a: String = conn.query_row("SELECT id_card_no_fp FROM party WHERE id=?1", params![a], |r| r.get(0)).unwrap();
    let fp_b: String = conn
        .query_row("SELECT id_card_no_fp FROM party WHERE name='末位大写'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(fp_a, fp_b);
}

// --------------------------------------------------------- 磅单自定义字段（weigh_order，03 §9.31/§9.32）

/// 磅单对象的一个自定义字段定义（子集维本轮不暴露，落空数组）。
fn weigh_field(label: &str, required: i64) -> CustomFieldInput {
    CustomFieldInput {
        id: None, entity: "weigh_order".into(), label: label.into(), data_type: "text".into(),
        unit: None, dict_values: vec![], scope_values: vec![], required, sort_order: 0, is_active: 1,
        description: None, operator_id: 1,
    }
}
fn cfv(field_id: i64, value: &str) -> CustomFieldValue {
    CustomFieldValue { field_id, value_text: value.into() }
}

/// 制单当场填、详情带回、补改写值、必填回滚、停用不删值——五件事同一条链走通。
#[test]
fn weigh_order_field_values_round_trip_through_create_and_update() {
    let mut conn = db();
    let a = actor(1, "weigher");
    let party = new_party(&conn, "磅单字段", "341204199301272061");
    let variety = xm_id(&conn);
    ensure_price(&conn, variety);

    let note = save_custom_field(&conn, &a, weigh_field("磅房备注", 0)).unwrap();
    let team = save_custom_field(&conn, &a, weigh_field("收购班组", 1)).unwrap(); // 必填

    // 制单当场填两格 → 值落库、详情带回
    let no = create_order(
        &conn,
        &a,
        CreateOrderInput { fees: None,
            party_id: party, variety_id: Some(variety), vehicle_no: None, warehouse_id: None, slot_id: None,
            remark: None, card_no: Some(free_card(&conn)), allow_no_card: false, registered_by: None,
            weight_source: "scale".into(),
            custom_values: Some(vec![cfv(note.id, "一车小麦"), cfv(team.id, "白班")]),
        },
    )
    .unwrap()
    .order_no;
    let full = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(full.custom_fields.len(), 2, "制单带出的值应随详情读回");
    assert_eq!(full.custom_fields.iter().find(|x| x.field_id == team.id).unwrap().value_text, "白班");

    // 必填缺格 → 整笔回滚（模拟命令层 write_tx 的事务边界），号取了也不该留下这张单
    let before: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    let card = free_card(&conn);
    {
        let tx = conn.transaction().unwrap();
        let e = create_order(
            &tx,
            &actor(1, "weigher"),
            CreateOrderInput { fees: None,
                party_id: party, variety_id: Some(variety), vehicle_no: None, warehouse_id: None, slot_id: None,
                remark: None, card_no: Some(card), allow_no_card: false, registered_by: None,
                weight_source: "scale".into(),
                custom_values: Some(vec![cfv(note.id, "只填一格，漏了必填班组")]),
            },
        )
        .unwrap_err();
        assert!(e.contains("必填") && e.contains("收购班组"), "必填缺格要报出字段名：{e}");
        drop(tx);
    }
    let after: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    assert_eq!(before, after, "制单事务里必填没过，整张单都不该落库");

    // 补改：清空必填那格应被拦（不能清），非必填改动落库
    let e = update_meta(
        &conn,
        &a,
        UpdateOrderInput { order_no: no.clone(), vehicle_no: None, remark: None, operator_id: None, custom_values: Some(vec![cfv(note.id, "改了"), cfv(team.id, "")]) },
    )
    .unwrap_err();
    assert!(e.contains("必填"), "必填格清空要拦住：{e}");
    let touched: i64 = conn.query_row("SELECT COUNT(*) FROM weigh_order", [], |r| r.get(0)).unwrap();
    assert_eq!(touched, after, "补改校验失败同样回滚，不该顺带把车牌写进去");

    let ok = update_meta(
        &conn,
        &a,
        UpdateOrderInput { order_no: no.clone(), vehicle_no: Some("豫B00000".into()), remark: None, operator_id: None, custom_values: Some(vec![cfv(note.id, "改成两行"), cfv(team.id, "白班")]) },
    )
    .unwrap()
    .unwrap();
    assert_eq!(ok.custom_fields.iter().find(|x| x.field_id == note.id).unwrap().value_text, "改成两行");
    assert_eq!(ok.vehicle_no.as_deref(), Some("豫B00000"));

    // 停用字段：旧值留在库里、详情照旧带回；停用后从可见集消失，补改交空也不抹它
    let mut off = weigh_field("收购班组", 1);
    off.id = Some(team.id);
    off.is_active = 0;
    save_custom_field(&conn, &a, off).unwrap();
    let after_off = update_meta(
        &conn,
        &a,
        UpdateOrderInput { order_no: no, vehicle_no: None, remark: None, operator_id: None, custom_values: Some(vec![cfv(note.id, "改成两行")]) },
    )
    .unwrap()
    .unwrap();
    assert!(after_off.custom_fields.iter().any(|x| x.field_id == team.id), "停用字段的旧值不该被抹掉");
    assert_eq!(after_off.custom_fields.iter().find(|x| x.field_id == team.id).unwrap().value_text, "白班");
}

/// 进货台账行与详情带出人工费用派生摘要（0064 费用引擎 + 0070 登记即生效）：
/// 合计只算 recorded，未结算行（amount=0）在明细标「待结算」，明细带对象/承担方，exempt 不出现。
#[test]
fn list_orders_and_detail_expose_fee_summary() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let p = new_party(&conn, "费用测试农户", "341204199301272023");
    let no = create(&conn, p, xm);
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None);
    settle_now(&conn, &no, 240000, false);

    let (oid, bd): (i64, String) = conn
        .query_row("SELECT id, business_date FROM weigh_order WHERE order_no = ?1", params![no], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    let ts = "2026-01-01T00:00:00.000+08:00";
    let add_item = |code: &str, name: &str| -> i64 {
        conn.execute(
            "INSERT INTO fee_item (station_id, code, name, doc_scope, calc_unit, default_payer, created_at, updated_at)
             VALUES (1, ?1, ?2, 'inbound,outbound', 'trip', 'station', ?3, ?3)",
            params![code, name, ts],
        )
        .unwrap();
        conn.last_insert_rowid()
    };
    let unload = add_item("in_fee_unload", "卸车费");
    let haul = add_item("in_fee_haul", "拉货费");
    let exempt_item = add_item("in_fee_exempt", "免收项目");

    conn.execute(
        "INSERT INTO fee_provider (station_id, code, name, provider_type, created_at, updated_at)
         VALUES (1, 'in_p_zhang', '张三', 'person', ?1, ?1)",
        params![ts],
    )
    .unwrap();
    let provider = conn.last_insert_rowid();

    let insert_rec = |item_id: i64, item_name: &str, status: &str, is_exempt: i64, provider: Option<i64>, payer: Option<&str>, amount: i64| {
        // 金额落定（recorded 且 amount>0）的行必须齐备对象/计重/单价，与 0070 表级 CHECK 同口径
        let mut insert = conn.prepare(
            "INSERT INTO fee_record (station_id, doc_kind, doc_id, doc_no, business_date, status, fee_item_id, fee_item_name,
                 is_exempt, provider_id, provider_name, payer, weight_basis, weight_01kg, rate_fen, rate_source,
                 amount_fen, deduction_fen, operator_id, version, created_at, updated_at)
             VALUES (1, 'inbound', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                 CASE WHEN ?4 = 'recorded' AND ?11 > 0 THEN 'net' ELSE NULL END,
                 CASE WHEN ?4 = 'recorded' AND ?11 > 0 THEN 1000 ELSE NULL END,
                 CASE WHEN ?4 = 'recorded' AND ?11 > 0 THEN 2000 ELSE NULL END,
                 CASE WHEN ?4 = 'recorded' AND ?11 > 0 THEN 'item_default' ELSE NULL END,
                 ?11, 0, 1, 1, ?12, ?12)",
        )
        .unwrap();
        insert.execute(params![
            oid, no, bd, status, item_id, item_name, is_exempt,
            provider, if provider.is_some() { Some("张三") } else { None }, payer, amount, ts
        ])
        .unwrap();
    };
    insert_rec(unload, "卸车费", "recorded", 0, Some(provider), Some("station"), 2000);
    insert_rec(haul, "拉货费", "recorded", 0, None, None, 0);
    insert_rec(exempt_item, "免收项目", "exempt", 1, None, None, 0);

    let page = list_orders(&conn, &filters()).unwrap();
    let row = page.rows.iter().find(|r| r.order_no == no).expect("列表应返回该磅单");
    assert_eq!(row.fee_total_fen, 2000);
    assert!(row.fee_detail.contains("卸车费 20.00元（张三·粮站承担）"), "实际：{}", row.fee_detail);
    assert!(row.fee_detail.contains("拉货费（未选对象·待结算）"), "实际：{}", row.fee_detail);
    assert!(!row.fee_detail.contains("免收项目"), "免收项不应进明细：{}", row.fee_detail);

    assert!(row.fee_lines.is_empty(), "列表不查结构化费用行，只有详情挂载");
    let detail = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(detail.fee_total_fen, 2000);
    assert_eq!(detail.fee_detail, row.fee_detail);
    // 打印模板按费用项目取「单笔金额 / 对应工人」：详情要带出每条 fee_record 的结构化摘要
    assert_eq!(detail.fee_lines.len(), 3, "三条非作废记录（已登记 / 未结算 / 免收）都要带出");
    let unload_line = detail.fee_lines.iter().find(|l| l.fee_item_id == unload).expect("卸车费那一行");
    assert_eq!(unload_line.fee_item_name, "卸车费");
    assert_eq!(unload_line.status, "recorded");
    assert_eq!(unload_line.is_exempt, 0);
    assert_eq!(unload_line.provider_id, Some(provider));
    assert_eq!(unload_line.provider_name.as_deref(), Some("张三"));
    assert_eq!(unload_line.payer.as_deref(), Some("station"));
    assert_eq!(unload_line.amount_fen, 2000);
    let haul_line = detail.fee_lines.iter().find(|l| l.fee_item_id == haul).expect("拉货费那一行");
    assert_eq!(haul_line.status, "recorded");
    assert_eq!(haul_line.provider_name, None);
    assert_eq!(haul_line.amount_fen, 0);
    let exempt_line = detail.fee_lines.iter().find(|l| l.fee_item_id == exempt_item).expect("免收项目那一行");
    assert_eq!(exempt_line.status, "exempt");
    assert_eq!(exempt_line.is_exempt, 1);
}

/// 0070 登记即生效的端到端主链路：建单勾选费用 → 记录直接 recorded（没有待确认态）、
/// 金额 0；过磅结算时服务端按最终净重自动落定金额；缺收款对象则结算被整笔拦下。
#[test]
fn fee_record_is_live_at_creation_and_finalized_by_settlement() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let ts = "2026-01-01T00:00:00.000+08:00";
    conn.execute(
        "INSERT INTO fee_provider (station_id, code, name, provider_type, created_at, updated_at)
         VALUES (1, 'e2e_zhang', '张三', 'person', ?1, ?1)",
        params![ts],
    ).unwrap();
    let provider = conn.last_insert_rowid();
    // 元/吨（净重）、粮站承担、默认 30 元/吨
    conn.execute(
        "INSERT INTO fee_item (station_id, code, name, doc_scope, calc_unit, default_rate_fen, default_payer, created_at, updated_at)
         VALUES (1, 'e2e_unload', '卸货费', 'inbound', 'ton_net', 3000, 'station', ?1, ?1)",
        params![ts],
    ).unwrap();
    let item = conn.last_insert_rowid();

    // 建单时就选好收款对象：记录应立刻 recorded、金额尚未落定（0）
    let p = new_party(&conn, "费用e2e农户", "341204199301272023");
    let no = create_order(&conn, &actor(1, "weigher"), CreateOrderInput {
        fees: Some(vec![banghe_lib::fees::FeeCreateAssignment { fee_item_id: item, exempt: false, provider_id: Some(provider), ..Default::default() }]),
        party_id: p, variety_id: Some(xm), vehicle_no: Some("豫A12345".into()),
        warehouse_id: None, slot_id: None, remark: None, card_no: Some(free_card(&conn)),
        allow_no_card: false, registered_by: None, weight_source: "scale".into(), custom_values: None,
    }).unwrap().order_no;
    let (st0, amt0): (String, i64) = conn.query_row(
        "SELECT status, amount_fen FROM fee_record WHERE doc_kind='inbound' AND doc_no=?1",
        params![no], |r| Ok((r.get(0)?, r.get(1)?)),
    ).unwrap();
    assert_eq!((st0.as_str(), amt0), ("recorded", 0), "建单勾选后费用应登记即生效，不再有中间态");

    // 毛 20000.0kg − 皮 10000.0kg ＝ 净 10000.0kg ＝ 10 吨 → 30 元/吨 = 3000 分×10 = 30000 分
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None);
    // 结算前票面就要有数：费用行按净重×单价给预估（与粮款「金额（预估）」同口径），不再印状态词
    let pre = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(pre.fee_total_fen, 30000, "未结算台账合计应取预估额");
    assert!(pre.fee_detail.contains("300.00元（张三·粮站承担·预估）"), "实际：{}", pre.fee_detail);
    let pre_line = pre.fee_lines.iter().find(|l| l.fee_item_id == item).expect("卸货费那一行");
    assert_eq!(pre_line.amount_fen, 30000, "票面按项目取金额：未结算给预估");
    settle_now(&conn, &no, 240000, false);
    let (st1, w1, rate1, amt1): (String, i64, i64, i64) = conn.query_row(
        "SELECT status, weight_01kg, rate_fen, amount_fen FROM fee_record WHERE doc_kind='inbound' AND doc_no=?1",
        params![no], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).unwrap();
    assert_eq!((st1.as_str(), w1, rate1, amt1), ("recorded", 100000, 3000, 30000),
        "结算应自动按最终净重落定金额，状态仍是 recorded");

    // 缺收款对象的占位记录：结算整笔拦下（必填闸门还在，只是不再叫「确认」）
    let p2 = new_party(&conn, "费用缺对象农户", "341204199301272024");
    let no2 = create(&conn, p2, xm);
    capture_gross(&conn, &no2, 200000);
    capture_tare(&conn, &no2, 100000, None);
    let err = settle(&conn, &actor(4, "cashier"), SettleInput {
        unload: None, fee_deduction_fen: None, payee_account_id: None, payer_account_id: None, expected_org_party_id: None,
        order_no: no2.clone(), price_fen_per_ton: 240000,
        package_deduct_01kg: 0, moisture_deduct_01kg: 0, impurity_deduct_01kg: 0, other_deduct_01kg: 0,
        deduction_fee_fen: 0, pay_now: false, paid_amount_fen: None, payment_method: "cash".into(),
        settler_id: None, price_list_id: Some(latest_price(&conn)), price_override_reason: Some("测试结算价".into()),
        party_signed: Some(true), grade: None, payee_choice: None,
    }).unwrap_err();
    assert!(err.contains("收款对象") && err.contains("再结算"), "实际：{err}");
}

/// 0071 一口价：登记时可把本单改成固定总价（fee.rate_override＋必填原因），
/// 结算落定金额与重量无关；切回按重量会重新取价；顺带补元/车次项目的结算回归
/// （此前按车次行结算落库会撞 0070 的落定 CHECK）。
#[test]
fn fee_fixed_price_total_is_weight_independent() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let ts = "2026-01-01T00:00:00.000+08:00";
    conn.execute(
        "INSERT OR IGNORE INTO role_permission (role, permission, granted)
         VALUES ('station_master','fee.assign',1),('station_master','fee.rate_override',1)",
        [],
    ).unwrap();
    conn.execute(
        "INSERT INTO fee_provider (station_id, code, name, provider_type, created_at, updated_at)
         VALUES (1, 'fp_zhang', '张三', 'person', ?1, ?1)",
        params![ts],
    ).unwrap();
    let provider = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO fee_item (station_id, code, name, doc_scope, calc_unit, default_rate_fen, default_payer, created_at, updated_at)
         VALUES (1, 'fp_unload', '卸货费', 'inbound', 'ton_net', 3000, 'station', ?1, ?1)",
        params![ts],
    ).unwrap();
    let item = conn.last_insert_rowid();
    let ma = actor(1, "station_master");
    let ver_of = |conn: &Connection, oid: i64, item: i64| -> i64 {
        conn.query_row("SELECT version FROM fee_record WHERE doc_kind='inbound' AND doc_id=?1 AND fee_item_id=?2",
            params![oid, item], |r| r.get(0)).unwrap()
    };
    let assign = |conn: &Connection, oid: i64, item: i64, ver: i64, fixed: Option<i64>, reason: Option<&str>| -> Result<(), String> {
        banghe_lib::fees::assign(conn, &ma, banghe_lib::fees::FeeAssignInput {
            doc_kind: "inbound".into(), doc_id: oid, fee_item_id: item, expected_version: ver,
            exempt: false, provider_id: Some(provider),
            override_rate_fen: None,
            override_reason: reason.map(str::to_string),
            fixed_amount_fen: fixed,
            rate_key: None,
            remark: None,
        }).map(|_| ())
    };

    // ---- 一口价主链路：先按重量登记，再改本单一口价 500 元
    let p = new_party(&conn, "一口价农户", "341204199301272101");
    let no = create(&conn, p, xm);
    let oid: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no=?1", params![no], |r| r.get(0)).unwrap();
    capture_gross(&conn, &no, 200000);
    capture_tare(&conn, &no, 100000, None); // 净 10.000 吨，按重量本应 300 元
    assign(&conn, oid, item, ver_of(&conn, oid, item), None, None).unwrap();
    let e = assign(&conn, oid, item, ver_of(&conn, oid, item), Some(50000), None).unwrap_err();
    assert!(e.contains("原因"), "一口价缺原因要拦：{e}");
    assign(&conn, oid, item, ver_of(&conn, oid, item), Some(50000), Some("与班组约定每车固定价")).unwrap();
    let (mode, rate, basis): (String, i64, Option<String>) = conn.query_row(
        "SELECT calc_mode, rate_fen, weight_basis FROM fee_record WHERE doc_id=?1 AND fee_item_id=?2",
        params![oid, item], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
    assert_eq!((mode.as_str(), rate, basis.as_deref()), ("fixed", 50000, None), "一口价：总价入 rate_fen，不挂计重依据");
    let pre = load_order_full(&conn, &no).unwrap().unwrap();
    assert_eq!(pre.fee_total_fen, 50000, "结算前台账预估即一口价总价");
    settle_now(&conn, &no, 240000, false);
    let (amt, w): (i64, Option<i64>) = conn.query_row(
        "SELECT amount_fen, weight_01kg FROM fee_record WHERE doc_id=?1 AND fee_item_id=?2",
        params![oid, item], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((amt, w), (50000, None), "结算落定＝一口价，不随 10 吨×30 元重算");

    // ---- 切回按重量：不带一口价再提交即回价目链重取
    let p2 = new_party(&conn, "改回重量农户", "341204199301272102");
    let no2 = create(&conn, p2, xm);
    let oid2: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no=?1", params![no2], |r| r.get(0)).unwrap();
    capture_gross(&conn, &no2, 200000);
    capture_tare(&conn, &no2, 100000, None);
    assign(&conn, oid2, item, ver_of(&conn, oid2, item), Some(66000), Some("每车一口价")).unwrap();
    assign(&conn, oid2, item, ver_of(&conn, oid2, item), None, None).unwrap();
    let (mode2, rate2): (String, i64) = conn.query_row(
        "SELECT calc_mode, rate_fen FROM fee_record WHERE doc_id=?1 AND fee_item_id=?2",
        params![oid2, item], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((mode2.as_str(), rate2), ("weight", 3000), "切回按重量应重新取价");
    settle_now(&conn, &no2, 240000, false);
    let (amt2, w2): (i64, Option<i64>) = conn.query_row(
        "SELECT amount_fen, weight_01kg FROM fee_record WHERE doc_id=?1 AND fee_item_id=?2",
        params![oid2, item], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((amt2, w2), (30000, Some(100000)), "按重量结算＝净重×单价");

    // ---- 元/车次项目结算回归：金额＝车次价，不再撞落定 CHECK
    conn.execute(
        "INSERT INTO fee_item (station_id, code, name, doc_scope, calc_unit, default_rate_fen, default_payer, created_at, updated_at)
         VALUES (1, 'fp_haul', '拉货费', 'inbound', 'trip', 8000, 'station', ?1, ?1)",
        params![ts],
    ).unwrap();
    let trip_item = conn.last_insert_rowid();
    let p3 = new_party(&conn, "车次农户", "341204199301272103");
    let no3 = create(&conn, p3, xm);
    let oid3: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no=?1", params![no3], |r| r.get(0)).unwrap();
    capture_gross(&conn, &no3, 200000);
    capture_tare(&conn, &no3, 100000, None);
    assign(&conn, oid3, trip_item, ver_of(&conn, oid3, trip_item), None, None).unwrap();
    let mode3: String = conn.query_row("SELECT calc_mode FROM fee_record WHERE doc_id=?1 AND fee_item_id=?2",
        params![oid3, trip_item], |r| r.get(0)).unwrap();
    assert_eq!(mode3, "fixed", "按车次项目本身就是每车一口价");
    let e = assign(&conn, oid3, trip_item, ver_of(&conn, oid3, trip_item), Some(9000), Some("不该有"));
    assert!(e.is_err() && e.unwrap_err().contains("按车次"), "按车次项目再叠一口价要拦");
    // 卸货费占位行也得选对象（required_on_confirm 闸门），否则整单结算被拦——这是正确行为
    assign(&conn, oid3, item, ver_of(&conn, oid3, item), None, None).unwrap();
    settle_now(&conn, &no3, 240000, false);
    let (amt3, rate3): (i64, i64) = conn.query_row(
        "SELECT amount_fen, rate_fen FROM fee_record WHERE doc_id=?1 AND fee_item_id=?2",
        params![oid3, trip_item], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((amt3, rate3), (8000, 8000), "按车次结算金额＝车次价");
}

/// 0073 适用流程多选：item_save 把提交值规范化为固定顺序 CSV、空集合与未知流程都拒；
/// 多流程项目同时出现在各适用单据的费用视图与按方向的筛选里（scope_has 集合成员判定）。
#[test]
fn fee_item_multi_scope_normalizes_and_filters() {
    let conn = db();
    ensure_users(&conn);
    let xm: i64 = conn.query_row("SELECT id FROM grain_variety WHERE code='XM'", [], |r| r.get(0)).unwrap();
    seed_price(&conn, xm);
    let ma = actor(1, "station_master");
    conn.execute(
        "INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES ('station_master','fee.manage',1)",
        [],
    ).unwrap();
    let save = |code: &str, scope: &str| -> Result<String, String> {
        banghe_lib::fees::item_save(&conn, &ma, banghe_lib::fees::FeeItemSaveInput {
            id: None, code: code.into(), name: code.into(),
            doc_scope: scope.into(), calc_unit: "ton_net".into(),
            default_rate_fen: Some(2000), default_payer: "station".into(),
            required_on_create: 0, required_on_confirm: 0, allow_exempt: 1, enabled: 1,
            sort_order: 0, remark: None, expected_updated_at: None,
        }).map(|it| {
            conn.query_row("SELECT doc_scope FROM fee_item WHERE id=?1", params![it.id], |r| r.get::<_, String>(0)).unwrap()
        })
    };

    // 1) 乱序＋重复成员 → 规范化为固定顺序 CSV
    assert_eq!(save("ms_a", "outbound,inbound,outbound").unwrap(), "inbound,outbound", "应规范化为固定顺序、去重");
    // 2) 空集合拒
    assert!(save("ms_b", "").unwrap_err().contains("至少"), "空流程集合应被拒");
    // 3) 未知流程拒
    assert!(save("ms_c", "inbound,transfer").unwrap_err().contains("适用流程"), "未知流程应被拒");

    // 4) 按方向筛选：入库/出库都命中，加工不命中（CSV 成员判定，非子串误配）
    let multi: i64 = conn.query_row("SELECT id FROM fee_item WHERE code='ms_a'", [], |r| r.get(0)).unwrap();
    let has = |dk: &str| -> bool {
        banghe_lib::fees::item_list(&conn, banghe_lib::fees::FeeItemFilters { doc_kind: Some(dk.into()), enabled: Some(1) })
            .unwrap().iter().any(|i| i.id == multi)
    };
    assert!(has("inbound") && has("outbound"), "多流程项应同时命中入库与出库筛选");
    assert!(!has("processing"), "未勾选加工，不应命中加工筛选");

    // 5) 入库单据费用视图按集合成员带出该项目（scope_has）
    let p = new_party(&conn, "多流程农户", "341204199301272201");
    let no = create(&conn, p, xm);
    let oid: i64 = conn.query_row("SELECT id FROM weigh_order WHERE order_no=?1", params![no], |r| r.get(0)).unwrap();
    let view = banghe_lib::fees::get_doc_view(&conn, &ma, "inbound", oid).unwrap().unwrap();
    assert!(view.items.iter().any(|iv| iv.item.id == multi), "入库单费用视图应带出多流程项目");
}
