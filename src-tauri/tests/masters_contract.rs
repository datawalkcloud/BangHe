//! 基础档案读写的行为守卫（docs/design/02 §7 M6、03 §9.8–§9.10、§9.21）
//!
//! 这一层换的是**真库**，所以守的必须是"接上 SQLite 才会犯、纸面 review 看不出来"的错：
//!  1. 软删除漏掉一处过滤 ⇒ 档案页列出一条界面上根本删不掉的记录；
//!  2. 唯一约束直接把 SQLite 原文怼给界面 ⇒ 站长读到 `UNIQUE constraint failed`；
//!  3. 可空列被 `COALESCE` 成 0 ⇒ "国标规定水分 0.00%"这种假基准会进化验提示；
//!  4. 重叠价按 id 排除自身没写对 ⇒ 调过一次价的站点再也发不了新价；
//!  5. 新员工落了能用的哈希 ⇒ 等于全站共用一个后门密码。
//!  6. 参数存的是 `value_json`（`"preview"` 带引号）而界面只吃扁平文本；
//!     前端参数目录与库里的键名一漂移，设置页就静默少一整组。
//!
//! 全部走内存库 + 真实迁移脚本（含 0002/0003/0004 的种子），所以"库里到底有几条种子"
//! 这类前提一旦变了，这里会先红。结构层面的断言（列、快照、枚举三源）归 `schema_contract.rs`。

use rusqlite::{params, Connection};

use banghe_lib::auth::{self, authenticate, Kind, PWD_UNSET};
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::masters::{
    apply_custom_field_values, custom_field_values, delete_bag_type, delete_custom_field, delete_slot, delete_variety_category,
    delete_variety, delete_warehouse, get_station,
    list_custom_field_value_rows, list_custom_fields, list_prices, list_settings,
    list_staff, list_varieties, list_variety_categories, list_variety_grades, list_warehouses, save_bag_type,
    save_custom_field, save_price, save_setting, save_slot, save_staff, save_variety, save_variety_category, save_variety_grade,
    save_warehouse, BagTypeInput, CustomFieldInput, CustomFieldValue, DeleteCustomFieldInput,
    PriceInput, Setting, SettingInput, SlotInput, StaffInput, VarietyCategoryInput, VarietyGradeInput, VarietyInput,
    WarehouseInput, CUSTOM_FIELD_ENTITIES,
};
use banghe_lib::orders::{get_party, list_parties, save_party, PartySaveInput};


fn db() -> Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

/// 命令层的 `operator()` 从会话里拿人，测试直接构造同一个结构，
/// 保证被测的库函数与线上跑的是同一份入参形状。
fn actor() -> auth::AuthProfile {
    auth::AuthProfile {
        id: 1,
        username: "admin".into(),
        display_name: "站长".into(),
        role: "station_master".into(),
        must_change_pwd: false,
    }
}

fn variety_input(code: &str) -> VarietyInput {
    VarietyInput {
        id: None,
        code: code.into(),
        name: format!("测试{code}"),
        category: "主粮".into(),
        std_moisture_001pct: None,
        std_impurity_001pct: None,
        std_unsound_001pct: None,
        std_bulk_density: None,
        reject_moisture_001pct: None,
        enabled_indicators: vec!["moisture".into()],
        default_package_deduct_01kg: 0,
        default_package_deduct_001pct: None,
        sort_order: 90,
        is_active: 1,
        // 老测试不传 0068 商品画像字段 = 沿用后端保守默认（进货/销售都开、质检必检、按重量）
        kind: None,
        base_unit: None,
        purchase_enabled: None,
        sale_enabled: None,
        qc_required: None,
        sale_mode: None,
        default_bag_type_id: None,
        default_piece_weight_01kg: None,
        // None＝这次不碰值表；要测字段值的用例自己带上
        custom_values: None,
    }
}

fn warehouse_input(code: &str) -> WarehouseInput {
    WarehouseInput {
        id: None,
        code: code.into(),
        name: format!("{code}号仓"),
        kind: "house".into(),
        capacity_ton: None,
        is_active: 1,
        // 0022 给仓房加了期初两项，这个测试助手没跟上（HEAD 上 `cargo test` 就编不过）。
        // 期初与本文件的用例无关，一律留空。
        opening_01kg: None,
        opening_variety_id: None,
    }
}

fn slot_input(warehouse_id: i64, code: &str) -> SlotInput {
    SlotInput {
        id: None,
        warehouse_id,
        code: code.into(),
        label: String::new(),
        is_active: 1,
    }
}

fn price_input(variety_id: i64, from: &str, to: &str) -> PriceInput {
    PriceInput {
        id: None,
        variety_id,
        grade: "二等".into(),
        price_fen_per_ton: 2_500_00,
        effective_from: from.into(),
        effective_to: to.into(),
        basis: "周农发〔2026〕3号".into(),
        remark: None,
    }
}

fn staff_input(username: &str, role: &str) -> StaffInput {
    StaffInput {
        id: None,
        username: username.into(),
        display_name: format!("测试·{username}"),
        role: role.into(),
        phone: String::new(),
        is_active: 1,
    }
}

fn seed_variety_id(conn: &Connection, code: &str) -> i64 {
    conn.query_row(
        "SELECT id FROM grain_variety WHERE code = ?1",
        params![code],
        |r| r.get(0),
    )
    .expect("0002 应已种下该品种")
}

fn audit_count(conn: &Connection, action: &str, entity_no: &str) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM audit_log WHERE action = ?1 AND entity_no = ?2",
        params![action, entity_no],
        |r| r.get(0),
    )
    .unwrap_or(-1)
}

fn err_of<T>(r: Result<T, String>) -> String {
    match r {
        Ok(_) => panic!("本应被拒绝，却保存成功了"),
        Err(e) => e,
    }
}

// --------------------------------------------------------------- 软删除 §3.4

#[test]
fn soft_deleted_rows_never_reach_the_archive_page() {
    let conn = db();
    let id = seed_variety_id(&conn, "YM");
    conn.execute(
        "UPDATE grain_variety SET deleted_at = '2026-09-11T10:00:00.000+08:00' WHERE id = ?1",
        params![id],
    )
    .unwrap();

    let codes: Vec<String> = list_varieties(&conn).unwrap().into_iter().map(|v| v.code).collect();
    assert!(!codes.contains(&"YM".to_string()), "软删的品种仍在档案页可见：{codes:?}");
    assert!(
        codes.contains(&"XM".to_string()),
        "过滤过头了，正常品种也没了：{codes:?}"
    );
}

#[test]
fn a_soft_deleted_variety_still_owns_its_code() {
    // 唯一索引不带 deleted_at 条件，所以"删掉再建同名"必然撞库。
    // 这条测试钉的是：撞了要回人话，而不是把 SQLite 原文怼到界面上。
    let conn = db();
    let id = seed_variety_id(&conn, "YM");
    conn.execute(
        "UPDATE grain_variety SET deleted_at = '2026-09-11T10:00:00.000+08:00' WHERE id = ?1",
        params![id],
    )
    .unwrap();

    let message = err_of(save_variety(&conn, &actor(), variety_input("YM")));
    assert!(message.contains("YM") && message.contains("已存在"), "文案没给出冲突的编码：{message}");
    assert!(!message.contains("UNIQUE"), "把 SQLite 原文泄露给界面了：{message}");
}

// ------------------------------------------------------------------- 品种

#[test]
fn a_blank_standard_stays_null_instead_of_becoming_zero() {
    let conn = db();
    let saved = save_variety(&conn, &actor(), variety_input("GT")).unwrap();
    let read = list_varieties(&conn).unwrap().into_iter().find(|v| v.code == "GT").unwrap();

    assert_eq!(saved.id, read.id, "保存后重新读出的必须是同一行");
    assert_eq!(read.std_moisture_001pct, None, "0 会被读成「国标规定水分 0.00%」");
    assert_eq!(read.std_bulk_density, None);
    assert_eq!(read.category, "主粮", "空类别按未填处理，不能出现一串空白");
}

#[test]
fn the_package_deduct_ratio_survives_a_save_and_a_clear() {
    let conn = db();
    let mut input = variety_input("PKG1");
    input.default_package_deduct_01kg = 5;
    input.default_package_deduct_001pct = Some(250);
    let saved = save_variety(&conn, &actor(), input).unwrap();
    assert_eq!(saved.default_package_deduct_001pct, Some(250), "比例读不回来，折算就永远走固定公斤那一支");
    assert_eq!(saved.default_package_deduct_01kg, 5, "两列并存，谁赢由 `varietyPackageDeduct01kg` 一处判");

    // 界面切回"按公斤"那一档时传的是 null，库里得真的空回来：
    // 残留的比例会继续赢过公斤数，而档案列表显示的是公斤，两边各说各话
    let mut back = variety_input("PKG1");
    back.id = Some(saved.id);
    back.default_package_deduct_01kg = 5;
    back.default_package_deduct_001pct = None;
    let cleared = save_variety(&conn, &actor(), back).unwrap();
    assert_eq!(cleared.default_package_deduct_001pct, None, "切档必须清掉比例，不能留暗账");
    assert_eq!(list_varieties(&conn).unwrap().iter().find(|v| v.code == "PKG1").unwrap().default_package_deduct_001pct, None, "列表读路径与保存回执要一致");
}

#[test]
fn a_variety_without_indicators_is_refused() {
    let conn = db();
    let mut input = variety_input("GT2");
    input.enabled_indicators.clear();
    let message = err_of(save_variety(&conn, &actor(), input));
    assert!(message.contains("检测项目"), "应说明为什么存不了：{message}");
}

#[test]
fn editing_a_variety_keeps_its_own_id_out_of_the_uniqueness_check() {
    let conn = db();
    let id = seed_variety_id(&conn, "XM");
    let mut input = variety_input("XM");
    input.id = Some(id);
    input.name = "小麦（更新）".into();
    let saved = save_variety(&conn, &actor(), input).unwrap();
    assert_eq!(saved.id, id, "改自己不该变成新增");
    assert_eq!(saved.name, "小麦（更新）");
}

#[test]
fn code_is_trimmed_and_upper_cased_before_it_lands() {
    let conn = db();
    let mut input = variety_input("  gt3  ");
    input.name = "  " .into();
    assert!(err_of(save_variety(&conn, &actor(), input)).contains("名称"));

    let saved = save_variety(&conn, &actor(), variety_input(" gt4 ")).unwrap();
    assert_eq!(saved.code, "GT4");
}

// ------------------------------------------------------------------- 仓房

#[test]
fn warehouses_carry_their_slots_so_the_page_needs_one_request() {
    let conn = db();
    let wh = save_warehouse(&conn, &actor(), warehouse_input("cw01")).unwrap();
    assert_eq!(wh.code, "CW01", "编码统一大写，与品种同一口径");
    assert_eq!(wh.capacity_ton, None, "容量没填不能变成 0 吨");

    save_slot(&conn, &actor(), slot_input(wh.id, "C01-01")).unwrap();
    save_slot(&conn, &actor(), slot_input(wh.id, "C01-02")).unwrap();
    let again = list_warehouses(&conn).unwrap().into_iter().find(|w| w.id == wh.id).unwrap();
    assert_eq!(again.slots.len(), 2);
    // label 留空 ⇒ SQL 里 COALESCE(label, code)，界面拿到的永远是可直出的字符串
    assert_eq!(again.slots[0].label, "C01-01");
}

#[test]
fn an_out_of_range_warehouse_kind_is_named_in_the_error() {
    let conn = db();
    let mut input = warehouse_input("CW09");
    input.kind = "igloo".into();
    let message = err_of(save_warehouse(&conn, &actor(), input));
    assert!(message.contains("igloo"), "要指出是哪个值不对：{message}");
    assert!(message.contains("house"), "要给出可用值，否则站长猜不到：{message}");
}

#[test]
fn slot_codes_are_unique_within_a_warehouse_and_free_across_it() {
    let conn = db();
    let a = save_warehouse(&conn, &actor(), warehouse_input("CW02")).unwrap();
    let b = save_warehouse(&conn, &actor(), warehouse_input("CW03")).unwrap();

    save_slot(&conn, &actor(), slot_input(a.id, "S01")).unwrap();
    let same_again = err_of(save_slot(&conn, &actor(), slot_input(a.id, "S01")));
    assert!(same_again.contains("同一仓房"), "文案要说清重复范围：{same_again}");
    assert!(!same_again.contains("UNIQUE"), "把 SQLite 原文泄露给界面了：{same_again}");

    let other = save_slot(&conn, &actor(), slot_input(b.id, "S01")).unwrap();
    assert_eq!(other.warehouse_id, b.id, "不同仓房之间编码互不相干");

    // 给已存在的货位改名（label），编码不变，不该撞 uk_slot
    let mut rename = slot_input(b.id, "S01");
    rename.id = Some(other.id);
    rename.label = "东一列".into();
    let renamed = save_slot(&conn, &actor(), rename).unwrap();
    assert_eq!(renamed.label, "东一列");
}

#[test]
fn a_slot_pointing_at_a_missing_warehouse_is_refused() {
    let conn = db();
    let message = err_of(save_slot(&conn, &actor(), slot_input(9999, "SX")));
    assert!(message.contains("仓房"), "应指向仓房而不是外键原文：{message}");
    assert!(!message.contains("FOREIGN KEY"), "{message}");
}

// -------------------------------------------------------- 删除：仓房（软删）/ 货位（硬删）

/// 建一个往来单位，可把它「常用去向」挂到某仓房（§9.6：created_by 指向种子 admin）
fn seed_party(conn: &Connection, name: &str, default_wh: Option<i64>) -> i64 {
    conn.execute(
        "INSERT INTO party (name, party_type, default_warehouse_id, created_at, created_by)
         VALUES (?1, 'farmer', ?2, '2026-09-01T10:00:00.000+08:00', 1)",
        params![name, default_wh],
    )
    .unwrap();
    conn.last_insert_rowid()
}

/// 直接落一张最小磅单，按需把 warehouse_id / slot_id 挂上，用来造「已被引用」的场景
fn seed_order_ref(conn: &Connection, order_no: &str, warehouse_id: Option<i64>, slot_id: Option<i64>) {
    let station_id: i64 = conn
        .query_row("SELECT id FROM station LIMIT 1", [], |r| r.get(0))
        .unwrap();
    let variety_id = seed_variety_id(conn, "YM");
    let party_id = seed_party(conn, &format!("农户{order_no}"), None);
    conn.execute(
        "INSERT INTO weigh_order
            (order_no, station_id, business_date, status, party_id, variety_id, warehouse_id, slot_id, registered_by, registered_at, created_at, created_by)
         VALUES (?1, ?2, '2026-09-01', 'registered', ?3, ?4, ?5, ?6, 1, '2026-09-01T10:00:00.000+08:00', '2026-09-01T10:00:00.000+08:00', 1)",
        params![order_no, station_id, party_id, variety_id, warehouse_id, slot_id],
    )
    .unwrap();
}

fn slot_count(conn: &Connection, wh_id: i64) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM storage_slot WHERE warehouse_id = ?1",
        params![wh_id],
        |r| r.get(0),
    )
    .unwrap()
}

#[test]
fn deleting_a_clean_warehouse_soft_deletes_it_and_removes_its_slots() {
    let conn = db();
    let a = actor();
    let wh = save_warehouse(&conn, &a, warehouse_input("CW70")).unwrap();
    save_slot(&conn, &a, slot_input(wh.id, "CW70-01")).unwrap();
    save_slot(&conn, &a, slot_input(wh.id, "CW70-02")).unwrap();
    assert_eq!(slot_count(&conn, wh.id), 2);

    let deleted = delete_warehouse(&conn, &a, wh.id).unwrap();
    assert_eq!(deleted.code, "CW70");

    assert!(
        !list_warehouses(&conn).unwrap().iter().any(|w| w.id == wh.id),
        "软删的仓房还在档案页可见"
    );
    assert_eq!(slot_count(&conn, wh.id), 0, "删仓房要连带清掉名下没有历史的货位，别留孤儿");
    // 软删而非硬删：行仍留在库里、deleted_at 有值，历史单据此旧能读回去向
    let still: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM warehouse WHERE id = ?1 AND deleted_at IS NOT NULL",
            params![wh.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(still, 1, "仓房走的是软删，行不该物理消失");
    assert_eq!(audit_count(&conn, "warehouse.delete", "CW70"), 1);
}

#[test]
fn a_warehouse_reachable_only_through_its_slots_is_not_deletable() {
    let conn = db();
    let a = actor();
    let wh = save_warehouse(&conn, &a, warehouse_input("CW71")).unwrap();
    let slot = save_slot(&conn, &a, slot_input(wh.id, "CW71-01")).unwrap();
    // 磅单只登记到货位、没填仓房：仓房级引用计数必须把这条一并算进来
    seed_order_ref(&conn, "BD-CW71", None, Some(slot.id));

    let message = err_of(delete_warehouse(&conn, &a, wh.id));
    assert!(message.contains("磅单"), "应说明被磅单引用：{message}");
    assert!(message.contains("停用"), "应给出下一步（改停用）：{message}");
    assert!(!message.contains("FOREIGN KEY"), "{message}");
    assert!(
        list_warehouses(&conn).unwrap().iter().any(|w| w.id == wh.id),
        "被引用的仓房不该被删掉"
    );
    assert_eq!(slot_count(&conn, wh.id), 1, "拒删时名下货位一根手指都不能动");
}

#[test]
fn a_warehouse_used_as_a_party_default_destination_is_not_deletable() {
    let conn = db();
    let a = actor();
    let wh = save_warehouse(&conn, &a, warehouse_input("CW72")).unwrap();
    seed_party(&conn, "张农户", Some(wh.id));

    let message = err_of(delete_warehouse(&conn, &a, wh.id));
    assert!(message.contains("往来单位") && message.contains("常用去向"), "{message}");
    assert!(list_warehouses(&conn).unwrap().iter().any(|w| w.id == wh.id));
}

#[test]
fn a_clean_slot_hard_deletes_but_a_referenced_one_only_stops() {
    let conn = db();
    let a = actor();
    let wh = save_warehouse(&conn, &a, warehouse_input("CW73")).unwrap();
    let junk = save_slot(&conn, &a, slot_input(wh.id, "CW73-01")).unwrap();
    let used = save_slot(&conn, &a, slot_input(wh.id, "CW73-02")).unwrap();
    seed_order_ref(&conn, "BD-CW73", Some(wh.id), Some(used.id));

    // 没有历史的错录货位：storage_slot 无 deleted_at，就地硬删
    assert_eq!(delete_slot(&conn, &a, junk.id).unwrap().code, "CW73-01");
    let gone: i64 = conn
        .query_row("SELECT COUNT(*) FROM storage_slot WHERE id = ?1", params![junk.id], |r| r.get(0))
        .unwrap();
    assert_eq!(gone, 0, "干净货位应被物理删除");

    // 被磅单挂过的货位：拒删、引导停用
    let message = err_of(delete_slot(&conn, &a, used.id));
    assert!(message.contains("磅单") && message.contains("停用"), "{message}");
    let still: i64 = conn
        .query_row("SELECT COUNT(*) FROM storage_slot WHERE id = ?1", params![used.id], |r| r.get(0))
        .unwrap();
    assert_eq!(still, 1, "被引用的货位不能消失");
    assert_eq!(audit_count(&conn, "slot.delete", "CW73-01"), 1);
}

// --------------------------------------------------- 编码选填：留空由系统补号

#[test]
fn blank_codes_get_numbered_instead_of_bouncing_back_to_the_operator() {
    let conn = db();
    let a = actor();

    let wh = save_warehouse(&conn, &a, warehouse_input("")).unwrap();
    assert_eq!(wh.code, "CW01", "仓房补号 = CW + 两位序号，与界面上的示例同形");
    let slot = save_slot(&conn, &a, slot_input(wh.id, "")).unwrap();
    assert_eq!(slot.code, "CW01-01", "货位补号带上所属仓房编码，磅单一眼看得出是哪处");
    assert_eq!(save_variety(&conn, &a, variety_input("")).unwrap().code, "V01", "补号另起 V 段，避开种子里的拼音码");
    assert_eq!(save_staff(&conn, &a, staff_input("", "weigher")).unwrap().username, "u01");

    // 再留空一次要往后号，不能回头撞刚补出去的那条
    assert_eq!(save_warehouse(&conn, &a, warehouse_input("")).unwrap().code, "CW02");
    assert_eq!(save_slot(&conn, &a, slot_input(wh.id, "")).unwrap().code, "CW01-02");

    // 编辑时清空编码＝沿用原号：历史磅单按编码留痕，重新编号会把历史接不上
    let mut rename = warehouse_input("");
    rename.id = Some(wh.id);
    assert_eq!(save_warehouse(&conn, &a, rename).unwrap().code, "CW01");
    let mut slot_rename = slot_input(wh.id, "");
    slot_rename.id = Some(slot.id);
    assert_eq!(save_slot(&conn, &a, slot_rename).unwrap().code, "CW01-01");

    // 补号必须避开软删行仍占着的编码——code 上的 UNIQUE 索引不过滤 deleted_at，
    // 撞号的后果是 INSERT 直接失败，而不是安静地多出一条同型号。
    let mut retired = variety_input("");
    retired.name = "高粱".into();
    let retired = save_variety(&conn, &a, retired).unwrap();
    assert_eq!(retired.code, "V02");
    conn.execute(
        "UPDATE grain_variety SET deleted_at = ?2 WHERE id = ?1",
        params![retired.id, "2026-01-01T00:00:00+08:00"],
    )
    .unwrap();
    let mut next = variety_input("");
    next.name = "荞麦".into();
    // 只查活行的补号会拿出 V02 —— 看着空着，INSERT 却当场撞 UNIQUE。要 V03 才算避开了软删行。
    assert_eq!(save_variety(&conn, &a, next).unwrap().code, "V03", "补号要避开软删行仍占着的编码");
}

// ------------------------------------------------------------------- 价目

#[test]
fn overlapping_price_ranges_are_rejected_with_the_offending_period() {
    let conn = db();
    let xm = seed_variety_id(&conn, "XM");
    save_price(&conn, &actor(), price_input(xm, "2026-01-01", "2026-06-30")).unwrap();

    let message = err_of(save_price(&conn, &actor(), price_input(xm, "2026-06-01", "2026-12-31")));
    assert!(message.contains("2026-01-01") && message.contains("2026-06-30"), "要指出跟哪条撞：{message}");
    assert!(message.contains("截止日"), "要给出下一步动作：{message}");

    // 首尾相接不算重叠：6/30 止、7/1 起可以同时存在
    save_price(&conn, &actor(), price_input(xm, "2026-07-01", "2026-12-31")).unwrap();
    assert_eq!(
        list_prices(&conn).unwrap().into_iter().filter(|p| p.variety_id == xm).count(),
        2
    );
}

#[test]
fn editing_a_price_does_not_conflict_with_itself() {
    let conn = db();
    let xm = seed_variety_id(&conn, "XM");
    let created = save_price(&conn, &actor(), price_input(xm, "2026-01-01", "2026-12-31")).unwrap();

    let mut reprice = price_input(xm, "2026-01-01", "2026-12-31");
    reprice.id = Some(created.id);
    reprice.price_fen_per_ton = 2_600_00;
    let saved = save_price(&conn, &actor(), reprice).unwrap();
    assert_eq!(saved.id, created.id, "改价目是就地更新这一条，不新增");
    assert_eq!(saved.price_fen_per_ton, 2_600_00);
}

#[test]
fn a_price_with_a_bad_period_or_nonpositive_unit_is_refused() {
    let conn = db();
    let xm = seed_variety_id(&conn, "XM");

    let mut backwards = price_input(xm, "2026-12-31", "2026-01-01");
    backwards.id = None;
    assert!(err_of(save_price(&conn, &actor(), backwards)).contains("起始日"));

    let mut free = price_input(xm, "2026-01-01", "2026-12-31");
    free.price_fen_per_ton = 0;
    assert!(err_of(save_price(&conn, &actor(), free)).contains("单价"));

    let ghost = price_input(9999, "2026-01-01", "2026-12-31");
    assert!(err_of(save_price(&conn, &actor(), ghost)).contains("品种"));
}

// ------------------------------------------------------------------- 员工

#[test]
fn new_staff_get_the_placeholder_hash_not_a_usable_one() {
    let conn = db();
    let created = save_staff(&conn, &actor(), staff_input("WangWei", "weigher")).unwrap();
    assert_eq!(created.username, "wangwei", "登录名统一小写，避免 Wang/wang 两个账号");

    let (hash, must): (String, i64) = conn
        .query_row(
            "SELECT password_hash, must_change_pwd FROM user_account WHERE id = ?1",
            params![created.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(hash, PWD_UNSET, "库里落死哈希等于全站共用一个后门密码");
    assert_eq!(must, 1);

    // 占位哈希这条路只认装机初始密码，且登录后立刻要求改密
    let wrong = authenticate(&conn, "wangwei", "随便一个密码", Kind::Login, None);
    assert!(!wrong.ok);
    let boot = authenticate(&conn, "wangwei", auth::bootstrap_password(), Kind::Login, None);
    assert!(boot.ok, "新员工应能用装机初始密码登入：{:?}", boot.error);
    assert_eq!(boot.needs_password_setup, Some(true));
    assert!(boot.session.unwrap().actor.must_change_pwd);
}

#[test]
fn username_collisions_and_out_of_range_roles_fail_in_plain_words() {
    let conn = db();
    let message = err_of(save_staff(&conn, &actor(), staff_input("ADMIN", "weigher")));
    assert!(message.contains("admin"), "要说清被占用的是哪个登录名：{message}");
    assert!(!message.contains("UNIQUE"), "{message}");

    let message = err_of(save_staff(&conn, &actor(), staff_input("newbie", "auditor")));
    assert!(message.contains("auditor"), "{message}");
}

#[test]
fn the_last_active_station_master_cannot_be_demoted_or_disabled() {
    let conn = db();
    // 种子给了 admin + superadmin 两名站长，先停掉一个才能验"最后一名"
    conn.execute("UPDATE user_account SET is_active = 0 WHERE username = 'superadmin'", [])
        .unwrap();
    let admin = conn
        .query_row("SELECT id FROM user_account WHERE username = 'admin'", [], |r| r.get::<_, i64>(0))
        .unwrap();

    for (role, active, label) in [
        ("weigher", 1_i64, "改岗"),
        ("station_master", 0, "停用"),
    ] {
        let mut input = staff_input("admin", role);
        input.id = Some(admin);
        input.is_active = active;
        let message = err_of(save_staff(&conn, &actor(), input));
        assert!(message.contains("最后一名在职站长"), "{label}应被挡住：{message}");
    }

    // 同一个人改电话（岗位与在职都不动）必须放行，否则档案页就成了只读页
    let mut rename = staff_input("admin", "station_master");
    rename.id = Some(admin);
    rename.phone = "13900000000".into();
    let saved = save_staff(&conn, &actor(), rename).unwrap();
    assert_eq!(saved.phone, "13900000000");

    // 另立一名在职站长之后，原来那位就可以改岗了
    save_staff(&conn, &actor(), staff_input("heir", "station_master")).unwrap();
    let mut demote = staff_input("admin", "weigher");
    demote.id = Some(admin);
    assert!(save_staff(&conn, &actor(), demote).is_ok(), "有接班人在岗时不该再拦");
}

#[test]
fn staff_listing_never_carries_a_password_hash_or_lock_counters() {
    let conn = db();
    save_staff(&conn, &actor(), staff_input("lisi", "weigher")).unwrap();
    let json = serde_json::to_string(&list_staff(&conn).unwrap()).unwrap();
    for leak in ["password_hash", "failed_count", "locked_until"] {
        assert!(!json.contains(leak), "{leak} 出了 Rust 边界");
    }
    assert!(!json.contains(PWD_UNSET), "占位符本身也不该出现在返回值里");
}

// ------------------------------------------------------------------- 审计

#[test]
fn every_write_leaves_exactly_one_audit_row_with_the_mock_action_names() {
    let conn = db();
    let a = actor();

    save_variety(&conn, &a, variety_input("AU1")).unwrap();
    save_warehouse(&conn, &a, warehouse_input("AU1")).unwrap();
    let wh = list_warehouses(&conn).unwrap().into_iter().find(|w| w.code == "AU1").unwrap();
    save_slot(&conn, &a, slot_input(wh.id, "AU1-01")).unwrap();
    save_price(&conn, &a, price_input(seed_variety_id(&conn, "DG"), "2026-01-01", "2026-12-31")).unwrap();
    save_staff(&conn, &a, staff_input("zhao", "weigher")).unwrap();
    // 改一次，动作名要从 .create 变成 .update，两回事都得留下
    let mut again = variety_input("AU1");
    again.id = Some(list_varieties(&conn).unwrap().into_iter().find(|v| v.code == "AU1").unwrap().id);
    save_variety(&conn, &a, again).unwrap();

    let dg = seed_variety_id(&conn, "DG");
    let price_no = format!("{dg}/二等");
    for (action, entity_no) in [
        ("variety.create", "AU1"),
        ("variety.update", "AU1"),
        ("warehouse.create", "AU1"),
        ("slot.create", "AU1-01"),
        ("price.create", price_no.as_str()),
        ("staff.create", "zhao"),
    ] {
        assert_eq!(audit_count(&conn, action, entity_no), 1, "动作 {action} 的审计对不上");
    }

    let (name, result): (String, String) = conn
        .query_row(
            "SELECT actor_name, result FROM audit_log WHERE action = 'variety.create' AND entity_no = 'AU1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(name, "站长", "审计记的是当时的显示名快照");
    assert_eq!(result, "ok");
}

#[test]
fn a_rejected_write_leaves_no_audit_row_and_no_data() {
    let conn = db();
    let before = audit_count(&conn, "variety.create", "XM");
    let _ = err_of(save_variety(&conn, &actor(), variety_input("XM")));
    assert_eq!(audit_count(&conn, "variety.create", "XM"), before, "没改成东西就不该有成功审计");
    assert_eq!(
        list_varieties(&conn).unwrap().into_iter().filter(|v| v.code == "XM").count(),
        1
    );
}

// ------------------------------------------------------------------- 站点

#[test]
fn station_reads_the_single_active_row_with_blank_instead_of_null() {
    let conn = db();
    let s = get_station(&conn).unwrap();
    assert_eq!(s.code, "01");
    assert!(!s.name.is_empty(), "抬头用的站名不能是空白");
    // address / phone 未填 ⇒ 空串，界面直接渲染，不必每处判 null
    assert_eq!(s.address, "");
    assert_eq!(s.phone, "");
}

#[test]
fn list_helpers_survive_the_seed_baseline() {
    let conn = db();
    assert_eq!(list_varieties(&conn).unwrap().len(), 4, "0002 只种了玉米/小麦/稻谷/大豆");
    assert_eq!(list_warehouses(&conn).unwrap().len(), 0, "不灌演示数据：档案由站长在页面上建");
    assert_eq!(list_prices(&conn).unwrap().len(), 0);
    assert_eq!(list_staff(&conn).unwrap().len(), 2, "admin + superadmin");
    assert!(get_station(&conn).is_ok());
}

// --------------------------------------------------------------- 站点参数 §9.3

use std::collections::BTreeSet;
use std::path::Path;

fn setting_input(key: &str, value: &str) -> SettingInput {
    SettingInput { key: key.into(), value: value.into(), verify_note: None }
}

fn only<'a>(rows: &'a [Setting], key: &str) -> &'a Setting {
    rows.iter().find(|s| s.key == key).unwrap_or_else(|| panic!("参数表里没有「{key}」，设置页会缺这一项"))
}

/// 直接看库里的原文：界面上那个扁平值是它解出来的，两边都要能对上
fn raw_json(conn: &Connection, key: &str) -> String {
    conn.query_row("SELECT value_json FROM app_setting WHERE key = ?1", params![key], |r| r.get(0))
        .unwrap()
}

fn audit_reason(conn: &Connection, key: &str) -> String {
    conn.query_row(
        "SELECT reason FROM audit_log WHERE action = 'setting.update' AND entity_no = ?1",
        params![key],
        |r| r.get(0),
    )
    .unwrap()
}

#[test]
fn settings_read_the_whole_table_with_the_station_name_synthetised_first() {
    let conn = db();
    let rows = list_settings(&conn).unwrap();
    let lib_rows: i64 = conn.query_row("SELECT COUNT(*) FROM app_setting", [], |r| r.get(0)).unwrap();
    assert_eq!(rows.len() as i64, lib_rows + 3, "整表 + 合成的站点三项，一条都不该在读取时丢掉");
    assert_eq!(rows[0].key, "station_name", "站名固定排第一");
    assert!(!rows[0].value.is_empty(), "站名读成空串，参数页的抬头预览就是空的");
    assert_eq!(rows[1].key, "station_address");
    assert_eq!(rows[2].key, "station_phone");

    // 界面拿到的必须是解好引号的值：`"A4"` 漏出去就成了下拉框里带引号的一个字
    assert_eq!(raw_json(&conn, "print_paper"), "\"A4\"");
    assert_eq!(only(&rows, "print_paper").value, "A4");
    assert_eq!(only(&rows, "tare_tolerance_pct").value, "300", "§9.3.1 的皮重容差基线动过就要改这里");
}

#[test]
fn the_six_interface_keys_came_in_with_the_parity_migration() {
    let conn = db();
    let rows = list_settings(&conn).unwrap();
    for key in [
        "stable_window_ms",
        "stable_tolerance_01kg",
        "open_order_alert_minutes",
        "settle_merge_by_day",
        "reprint_need_auth",
        "retention_sample_days",
    ] {
        assert!(rows.iter().any(|s| s.key == key), "「{key}」没进库，设置页改了也不生效");
    }
    // 0011 起 print_channel 已退役（工作台无预览直打，通道按纸型自动分流），不该复活
    assert!(!rows.iter().any(|s| s.key == "print_channel"), "退役的打印通道参数还留在库里");
    // 0028 起 pii_mask_id_card 同：它从没接进过前端的 maskIdCard，只在合规自查卡上显示一句
    // 与屏幕相反的结论，所以请出去；留着或哪天手滑加回来，那格就又开始撒谎
    assert!(!rows.iter().any(|s| s.key == "pii_mask_id_card"), "已退役的界面掩码参数又回来了");
}

#[test]
fn a_value_is_encoded_by_the_type_in_the_library_not_the_text_the_ui_sent() {
    let conn = db();
    let a = actor();

    let rows = save_setting(&conn, &a, setting_input("stable_window_ms", " 2000 ")).unwrap();
    assert_eq!(only(&rows, "stable_window_ms").value, "2000");
    assert_eq!(
        raw_json(&conn, "stable_window_ms"),
        "2000",
        "int 键存成带引号的字符串，看板那些按整数读的地方就读成 0 了"
    );

    let e = err_of(save_setting(&conn, &a, setting_input("stable_window_ms", "两秒")));
    assert!(e.contains("整数"), "{e}");
    let e = err_of(save_setting(&conn, &a, setting_input("settle_merge_by_day", "开")));
    assert!(e.contains("开、关"), "{e}");
    assert_eq!(
        only(&list_settings(&conn).unwrap(), "stable_window_ms").value,
        "2000",
        "被拒的那次不该留下半个字"
    );

    save_setting(&conn, &a, setting_input("print_paper", "dot241")).unwrap();
    assert_eq!(raw_json(&conn, "print_paper"), "\"dot241\"");
    assert_eq!(only(&list_settings(&conn).unwrap(), "print_paper").value, "dot241");
}

/// 自定义纸型登记表（0069 种出的 json 数组键）：库里原样存 JSON，界面读回的扁平文本也是
/// JSON（不叠引号），前端 `lib/custom-papers.ts` 自己解析。这条往返断了，设备中心的纸型
/// 下拉与打印模板的自定义纸张标签就全空——名字丢了不至于打错纸，但表得读得回来。
#[test]
fn the_custom_papers_registry_round_trips_as_json() {
    let conn = db();
    let a = actor();
    assert_eq!(raw_json(&conn, "print_custom_papers"), "[]", "0069 应把这一项种成空表");
    let val = r#"[{"id":"custom:210x140","name":"磅单二联"},"custom:241x93.1"]"#;
    save_setting(&conn, &a, setting_input("print_custom_papers", val)).unwrap();
    assert_eq!(raw_json(&conn, "print_custom_papers"), val);
    assert_eq!(only(&list_settings(&conn).unwrap(), "print_custom_papers").value, val);

    let e = err_of(save_setting(&conn, &a, setting_input("print_custom_papers", "custom:210x140")));
    assert!(e.contains("JSON"), "非 JSON 值要被明确拒绝：{e}");
    assert_eq!(raw_json(&conn, "print_custom_papers"), val, "被拒的保存不该覆盖登记表");
}

#[test]
fn a_key_the_library_does_not_have_is_refused_in_plain_words() {
    let conn = db();
    let before = audit_count(&conn, "setting.update", "allow_credit");
    let e = err_of(save_setting(&conn, &actor(), setting_input("allow_credit", "true")));
    assert!(e.contains("库里没有这一项"), "{e}");
    assert!(!e.contains("no such"), "SQLite 原文不该怼到界面上：{e}");
    assert_eq!(audit_count(&conn, "setting.update", "allow_credit"), before);
}

#[test]
fn a_setting_change_leaves_one_audit_row_naming_old_and_new() {
    let conn = db();
    let a = actor();
    save_setting(&conn, &a, setting_input("tare_tolerance_pct", "500")).unwrap();
    assert_eq!(audit_reason(&conn, "tare_tolerance_pct"), "300 → 500");
    assert_eq!(audit_count(&conn, "setting.update", "tare_tolerance_pct"), 1);

    // 真机测不到也要把这笔账留下，否则日后查打印事故查不出是谁在没验过的情况下改的
    save_setting(
        &conn,
        &a,
        SettingInput {
            key: "print_paper".into(),
            value: "thermal80".into(),
            verify_note: Some("未经真机验证".into()),
        },
    )
    .unwrap();
    let reason = audit_reason(&conn, "print_paper");
    assert!(reason.contains("A4 → thermal80") && reason.contains("未经真机验证"), "{reason}");
}

#[test]
fn station_name_writes_the_station_row_and_no_audit_when_nothing_changed() {
    let conn = db();
    let a = actor();
    let rows = save_setting(&conn, &a, setting_input("station_name", "  验收粮油站  ")).unwrap();
    assert_eq!(rows[0].value, "验收粮油站", "首尾空格会跟着进打印抬头");
    assert_eq!(get_station(&conn).unwrap().name, "验收粮油站");
    let as_setting: i64 = conn
        .query_row("SELECT COUNT(*) FROM app_setting WHERE key = 'station_name'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(as_setting, 0, "站名归 §9.2 的 station 表，参数表里再存一份迟早对不上");
    assert_eq!(audit_count(&conn, "setting.update", "station_name"), 1);

    save_setting(&conn, &a, setting_input("station_name", "验收粮油站")).unwrap();
    assert_eq!(audit_count(&conn, "setting.update", "station_name"), 1, "原样保存不该多记一笔");

    let e = err_of(save_setting(&conn, &a, setting_input("station_name", "   ")));
    assert!(e.contains("不能为空"), "{e}");
    assert_eq!(get_station(&conn).unwrap().name, "验收粮油站");
}

#[test]
fn station_address_and_phone_write_the_station_row_and_allow_clearing() {
    let conn = db();
    let a = actor();
    let rows = save_setting(&conn, &a, setting_input("station_address", "  向阳路 18 号  ")).unwrap();
    assert_eq!(only(&rows, "station_address").value, "向阳路 18 号", "首尾空格会跟着进票头");
    assert_eq!(get_station(&conn).unwrap().address, "向阳路 18 号");
    save_setting(&conn, &a, setting_input("station_phone", "0571-8800 1234")).unwrap();
    assert_eq!(get_station(&conn).unwrap().phone, "0571-8800 1234");
    let as_setting: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM app_setting WHERE key IN ('station_address', 'station_phone')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(as_setting, 0, "站点信息归 §9.2 的 station 表，参数表里再存一份迟早对不上");
    assert_eq!(audit_count(&conn, "setting.update", "station_address"), 1);

    save_setting(&conn, &a, setting_input("station_address", "向阳路 18 号")).unwrap();
    assert_eq!(audit_count(&conn, "setting.update", "station_address"), 1, "原样保存不该多记一笔");

    // 留空是合法操作：票头那行整个不打印，而不是打个空标签
    save_setting(&conn, &a, setting_input("station_phone", "   ")).unwrap();
    assert_eq!(get_station(&conn).unwrap().phone, "");
    assert_eq!(only(&list_settings(&conn).unwrap(), "station_phone").value, "");
}

/// 目录里的键必须在库里真存在，否则设置页渲染出一行"改了也不生效"的死项——
/// 这正是本轮要根治的漂移。反向不要求：库里新增、目录没补的键由 `mergeSettings`
/// 收进"其它"分组，看得见但提示去补目录，比静默少一项好查。
#[test]
fn every_key_the_frontend_catalog_renders_exists_in_the_library() {
    let src = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/lib/settings-catalog.ts"),
    )
    .expect("前端参数目录应当存在");
    let catalog: BTreeSet<String> = src
        .lines()
        .filter_map(|l| l.split_once("key: \""))
        .filter_map(|(_, rest)| rest.split('"').next())
        .map(str::to_string)
        .collect();
    assert!(catalog.len() >= 30, "只解析出 {} 项，八成是目录写法变了让这个断言空转", catalog.len());

    let conn = db();
    let db_keys: BTreeSet<String> = list_settings(&conn).unwrap().into_iter().map(|s| s.key).collect();
    let missing: Vec<&String> = catalog.iter().filter(|k| !db_keys.contains(*k)).collect();
    assert!(missing.is_empty(), "目录里这些键库里没有：{missing:?}");
}

// ------------------------------------------------------- 品种等级字典（§9.29）

fn grade_input(variety_id: i64, name: &str) -> VarietyGradeInput {
    VarietyGradeInput {
        id: None,
        variety_id,
        name: name.into(),
        sort_order: 0,
        is_active: 1,
    }
}

/// 新建品种不该是"零等级"——保存时自动补齐默认 5 档，否则该品种的等级下拉直接空、
/// 结算与价目全被字典校验挡死。
#[test]
fn new_variety_is_seeded_with_the_default_grade_template() {
    let conn = db();
    let a = actor();
    let v = save_variety(&conn, &a, variety_input("NG1")).unwrap();
    let names: Vec<String> = list_variety_grades(&conn, v.id).unwrap().into_iter().map(|g| g.name).collect();
    assert_eq!(names, vec!["一等", "二等", "三等", "四等", "等外"], "新建品种应自动带默认 5 档");
}

/// 升级库里的存量品种由 0040 回填原写死的 5 档，保证向后兼容、现网不瘫。
#[test]
fn existing_varieties_got_their_grades_backfilled_by_migration() {
    let conn = db();
    let xm = seed_variety_id(&conn, "XM");
    let names: Vec<String> = list_variety_grades(&conn, xm).unwrap().into_iter().map(|g| g.name).collect();
    assert_eq!(names, vec!["一等", "二等", "三等", "四等", "等外"], "0040 应给存量品种灌入原 5 档");
}

/// 核心诉求：等级按品种各定一套。红枣加「通货」不串到小麦；价目按品种字典校验。
#[test]
fn grade_is_scoped_per_variety_and_price_validates_against_it() {
    let conn = db();
    let a = actor();
    let hongzao = save_variety(&conn, &a, variety_input("HZ")).unwrap();
    let xiaomai = seed_variety_id(&conn, "XM");

    save_variety_grade(&conn, &a, grade_input(hongzao.id, "通货")).unwrap();
    let hz: Vec<String> = list_variety_grades(&conn, hongzao.id).unwrap().into_iter().map(|g| g.name).collect();
    let xm: Vec<String> = list_variety_grades(&conn, xiaomai).unwrap().into_iter().map(|g| g.name).collect();
    assert!(hz.iter().any(|n| n == "通货"), "红枣应有通货");
    assert!(!xm.iter().any(|n| n == "通货"), "通货不该串到小麦");

    // 给小麦发「通货」→ 拒（不属于该品种）
    let mut bad = price_input(xiaomai, "2026-01-01", "2026-12-31");
    bad.grade = "通货".into();
    let err = save_price(&conn, &a, bad).unwrap_err();
    assert!(err.contains("不属于该品种"), "外来等级应被 save_price 挡下：{err}");

    // 给红枣发「通货」→ 成（该品种有此等级）
    let mut ok = price_input(hongzao.id, "2026-01-01", "2026-12-31");
    ok.grade = "通货".into();
    save_price(&conn, &a, ok).unwrap();
}

/// 同品种重名回人话（撞 uk_variety_grade），跨品种同名各自独立。
#[test]
fn duplicate_grade_within_a_variety_is_rejected_but_cross_variety_is_fine() {
    let conn = db();
    let a = actor();
    let v = save_variety(&conn, &a, variety_input("DUP")).unwrap();
    let err = save_variety_grade(&conn, &a, grade_input(v.id, "一等")).unwrap_err();
    assert!(err.contains("已有等级"), "同品种重名应回人话：{err}");
    let v2 = save_variety(&conn, &a, variety_input("DUP2")).unwrap();
    assert!(list_variety_grades(&conn, v2.id).unwrap().iter().any(|g| g.name == "一等"));
}

// ------------------------------------------------------- 品种分类字典（§9.30）

fn category_input(name: &str) -> VarietyCategoryInput {
    VarietyCategoryInput {
        id: None,
        name: name.into(),
        sort_order: 0,
        is_active: 1,
    }
}

/// 迁移把现有品种 category 的去重非空值灌成字典行（主粮/油料…），升级后下拉一上来就有内容。
#[test]
fn migration_seeds_categories_from_existing_varieties() {
    let conn = db();
    let names: Vec<String> = list_variety_categories(&conn).unwrap().into_iter().map(|c| c.name).collect();
    assert!(names.iter().any(|n| n == "主粮"), "0041 应回填主粮：{names:?}");
    assert!(names.iter().any(|n| n == "油料"), "0041 应回填油料：{names:?}");
}

/// 类别名全局唯一（撞 uk_variety_category），重名回人话；名称必填。
#[test]
fn category_name_is_unique_and_required() {
    let conn = db();
    let a = actor();
    save_variety_category(&conn, &a, category_input("苹果")).unwrap();
    let err = save_variety_category(&conn, &a, category_input("苹果")).unwrap_err();
    assert!(err.contains("已有同名分类"), "重名应回人话：{err}");
    let err2 = save_variety_category(&conn, &a, category_input("  ")).unwrap_err();
    assert!(err2.contains("名称必填"), "空名应被拒：{err2}");
}

/// 软字典口径（与 variety_grade 同）：物理删字典行不动历史——品种的 category 文本照旧保留。
#[test]
fn deleting_a_category_does_not_touch_variety_category_text() {
    let conn = db();
    let a = actor();
    let mut vi = variety_input("HZ");
    vi.category = "通货类".into();
    let v = save_variety(&conn, &a, vi).unwrap();
    let cat = save_variety_category(&conn, &a, category_input("通货类")).unwrap();
    delete_variety_category(&conn, &a, cat.id).unwrap();
    // 字典行删了，但品种的类别文本仍在（报表仍按原文本 roll-up，票面照旧印它）
    let kept = list_varieties(&conn).unwrap().into_iter().find(|x| x.id == v.id).unwrap();
    assert_eq!(kept.category, "通货类", "删字典行不该动品种 category");
}

/* ------------------------------------------------ §9.31 / §9.32 档案自定义字段 */

/// 一条字段定义的测试助手：默认挂在农户 + 种粮大户上、不必填、单行文本。
/// 一条字段定义的测试助手：默认挂在农户 + 种粮大户上、不必填、单行文本。
/// 0045 泛化后一律显式带 `entity`（已接通：`party`、`grain_variety`）。
fn field_input(label: &str) -> CustomFieldInput {
    CustomFieldInput {
        id: None,
        entity: "party".into(),
        label: label.into(),
        data_type: "text".into(),
        unit: None,
        dict_values: vec![],
        scope_values: vec!["farmer".into(), "large_grower".into()],
        required: 0,
        sort_order: 0,
        is_active: 1,
        description: None,
        operator_id: 0,
    }
}

/// 一格的提交值。
fn cf(field_id: i64, value: &str) -> CustomFieldValue {
    CustomFieldValue { field_id, value_text: value.into() }
}

fn empty_party_save() -> PartySaveInput {
    PartySaveInput {
        id: None, name: None, party_type: None, id_card_no: None, phone: None, address: None, bank_name: None,
        bank_account: None, bank_account_name: None, default_agency_method_code: None, credit_limit_fen: None, default_warehouse_id: None, default_vehicle_no: None,
        last_tare_01kg: None, remark: None, id_card_verified: None, status: None, custom_values: None, operator_id: None,
    }
}

/// 只改自定义字段的那次保存：主表一个字段都不动，靠 `custom_values` 触发值表写入。
fn with_values(party_id: i64, values: Vec<CustomFieldValue>) -> PartySaveInput {
    PartySaveInput { id: Some(party_id), custom_values: Some(values), ..empty_party_save() }
}

/// 建一张农户档案，走服务层而不是裸 INSERT（必填闸门在 `save_party` 里）。
fn new_party_named(conn: &Connection, name: &str, idc: &str) -> i64 {
    save_party(
        conn,
        &actor(),
        PartySaveInput {
            name: Some(name.into()),
            party_type: Some("farmer".into()),
            id_card_no: Some(idc.into()),
            ..empty_party_save()
        },
    )
    .expect("建档应成功")
    .id
}

/// 迁移建出来的两张表在空库上是空的：不预置字段是刻意的（站长按本地情况自己加），
/// 任何「升级后凭空多了几根字段」的回归都会红在这一条上。
#[test]
fn migration_leaves_the_field_dictionary_empty() {
    let conn = db();
    assert!(list_custom_fields(&conn, "party").unwrap().is_empty(), "0043 不灌任何种子字段");
    assert!(list_custom_field_value_rows(&conn, "party").unwrap().is_empty());
}

/// 字段字典的基本盘：空名、重名、类型越界、身份越界、一格身份都没勾，五样都要挡。
#[test]
fn custom_field_save_validates_label_type_and_scope() {
    let conn = db();
    let a = actor();
    let v = save_custom_field(&conn, &a, field_input("所属村集体经济组织")).unwrap();
    assert_eq!(v.label, "所属村集体经济组织");
    assert_eq!(v.scope_values, vec!["farmer".to_string(), "large_grower".to_string()]);
    assert!(save_custom_field(&conn, &a, field_input("所属村集体经济组织")).unwrap_err().contains("已有同名字段"));
    assert!(save_custom_field(&conn, &a, field_input("  ")).unwrap_err().contains("字段名称必填"));

    let mut bad_type = field_input("坏类型");
    bad_type.data_type = "money".into();
    assert!(save_custom_field(&conn, &a, bad_type).unwrap_err().contains("不在值域内"));

    let mut bad_scope = field_input("坏身份");
    bad_scope.scope_values = vec!["household".into()];
    assert!(save_custom_field(&conn, &a, bad_scope).unwrap_err().contains("不在值域内"));

    // 空范围是合法值 = 不限子集（03 §9.31），且是本轮界面的常态：不该被挡
    let mut no_scope = field_input("不限身份");
    no_scope.scope_values = vec![];
    let f = save_custom_field(&conn, &a, no_scope).expect("空范围应放行");
    assert!(f.scope_values.is_empty());
}

/// 停用的旧名不挡新建（`uk_custom_field_label` 是部分唯一索引），启用行之间照旧互斥。
/// 站长常要「把老字段停掉、按本地说法重建一根」，全表唯一会把他堵死。
#[test]
fn a_retired_field_frees_its_label_for_reuse() {
    let conn = db();
    let a = actor();
    let old = save_custom_field(&conn, &a, field_input("面积")).unwrap();
    let mut off = field_input("面积");
    off.id = Some(old.id);
    off.is_active = 0;
    save_custom_field(&conn, &a, off).unwrap();

    let fresh = save_custom_field(&conn, &a, field_input("面积")).unwrap();
    assert_ne!(fresh.id, old.id, "停用的同名不该挡新建");

    let mut dup = field_input("面积");
    dup.scope_values = vec!["company".into()];
    assert!(save_custom_field(&conn, &a, dup).unwrap_err().contains("已有同名字段"), "两根启用的同名仍要互斥");
}

/// 形状校验只守形状：数字解析不了、日期不是 `YYYY-MM-DD` 都拒；
/// 但 `select` 不校验候选集——历史值不能因为站长删了某个候选就再也保存不了。
#[test]
fn field_value_shape_is_checked_but_select_candidates_are_not_a_whitelist() {
    let conn = db();
    let a = actor();
    let mut area = field_input("种植面积");
    area.data_type = "number".into();
    area.unit = Some("亩".into());
    let area = save_custom_field(&conn, &a, area).unwrap();
    let mut crop = field_input("主要农作物");
    crop.data_type = "select".into();
    crop.dict_values = vec!["玉米".into(), "小麦".into()];
    let crop = save_custom_field(&conn, &a, crop).unwrap();
    let mut on = field_input("入社年份");
    on.data_type = "date".into();
    let on = save_custom_field(&conn, &a, on).unwrap();
    let pid = new_party_named(&conn, "孙大娘", "341221198203159011");

    let e = save_party(&conn, &a, with_values(pid, vec![cf(area.id, "五十亩")])).unwrap_err();
    assert!(e.contains("要填数字") && e.contains("亩"), "数字格报人话并带上单位：{e}");
    let e = save_party(&conn, &a, with_values(pid, vec![cf(on.id, "2026/05/01")])).unwrap_err();
    assert!(e.contains("要填日期"), "日期格要 YYYY-MM-DD：{e}");

    // 候选之外的值照样写得进去（下拉是引导，不是枚举锁）
    save_party(&conn, &a, with_values(pid, vec![cf(crop.id, "谷子")])).unwrap();
    let got = get_party(&conn, pid).unwrap().unwrap();
    assert_eq!(got.party.custom_fields.iter().find(|v| v.field_id == crop.id).unwrap().value_text, "谷子");
}

/// 必填闸门：`required=1` 那一格没填即拒，并且**整次回滚**——
/// 「档案建出来了但那格空着」是这条闸门最坏的失败形状。回滚靠命令层的 `write_tx`，
/// 所以这条测试也必须照它那样把 `save_party` 包在同一笔事务里跑。
#[test]
fn a_required_field_blocks_the_save_and_leaves_no_orphan_party() {
    let conn = db();
    let a = actor();
    let mut org = field_input("所属村集体经济组织");
    org.required = 1;
    let org = save_custom_field(&conn, &a, org).unwrap();

    let e = {
        // 照命令层 `write_tx` 那样跑：事务 + `?` 即回滚，测试直接调 `save_party` 是没有这层保护的
        let tx = conn.unchecked_transaction().unwrap();
        let out = save_party(
            &tx,
            &a,
            PartySaveInput {
                name: Some("周建国".into()),
                party_type: Some("farmer".into()),
                id_card_no: Some("341221198203159099".into()),
                custom_values: Some(vec![cf(org.id, "")]),
                ..empty_party_save()
            },
        );
        // 不 commit 就等于回滚（rusqlite 的 Transaction Drop 里 rollback），但报错文案要拿到手
        let err = out.err();
        drop(tx);
        err.expect("必填没过就该报错")
    };
    assert!(e.contains("必填"), "空值要挡住：{e}");
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM party WHERE name = '周建国'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0, "事务回滚后不该留下那张档案");

    let id = save_party(
        &conn,
        &a,
        PartySaveInput {
            name: Some("周建国".into()),
            party_type: Some("farmer".into()),
            id_card_no: Some("341221198203159099".into()),
            custom_values: Some(vec![cf(org.id, "三桥村")]),
            ..empty_party_save()
        },
    )
    .expect("填上就该过")
    .id;
    assert!(list_parties(&conn, "三桥村", None).unwrap().iter().any(|x| x.id == id));
}

/// 核心一条：可见字段交空串＝清空那一格（界面上抹掉了，库里就不能还留着一列没人认领的值）；
/// 而**不在可见集里**的字段——已停用的、属于别的身份的——一律不动，那是 §9.31
/// 「停用只挡表单、绝不动历史」那条口径的落点。
#[test]
fn field_values_are_scoped_to_the_visible_set() {
    let conn = db();
    let a = actor();
    let area = save_custom_field(&conn, &a, field_input("种植面积")).unwrap();
    let org = save_custom_field(&conn, &a, field_input("所属村集体经济组织")).unwrap();
    let pid = new_party_named(&conn, "孙大娘", "341221198203159012");

    save_party(&conn, &a, with_values(pid, vec![cf(area.id, "50"), cf(org.id, "三桥村")])).unwrap();
    let got = get_party(&conn, pid).unwrap().unwrap();
    let mut ids: Vec<i64> = got.party.custom_fields.iter().map(|v| v.field_id).collect();
    ids.sort();
    assert_eq!(ids, vec![area.id, org.id], "两格都该落库");

    // 可见字段交空串 → 那一格删掉，另一格不动
    save_party(&conn, &a, with_values(pid, vec![cf(area.id, ""), cf(org.id, "三桥村")])).unwrap();
    let after = get_party(&conn, pid).unwrap().unwrap();
    assert!(after.party.custom_fields.iter().all(|v| v.field_id != area.id), "交空串就是清空那一格");
    assert_eq!(after.party.custom_fields.iter().find(|v| v.field_id == org.id).unwrap().value_text, "三桥村");

    // 先给另一张档案填上面积，**再**停用该字段，然后保存一次只交 org 那一格
    let p2 = new_party_named(&conn, "钱四", "341221198203159014");
    save_party(&conn, &a, with_values(p2, vec![cf(area.id, "88"), cf(org.id, "石桥村")])).unwrap();
    let mut off = field_input("种植面积");
    off.id = Some(area.id);
    off.scope_values = area.scope_values.clone();
    off.is_active = 0;
    save_custom_field(&conn, &a, off).unwrap();
    save_party(&conn, &a, with_values(p2, vec![cf(org.id, "石桥村")])).unwrap();
    let kept = get_party(&conn, p2).unwrap().unwrap();
    assert_eq!(
        kept.party.custom_fields.iter().find(|v| v.field_id == area.id).map(|v| v.value_text.as_str()),
        Some("88"),
        "停用字段已不在表单里，那次保存不该顺手抹掉它的历史值"
    );
}

/// 按别的身份时期填的值不该被一次改类型的保存顺手抹掉：那些字段不在当前可见集里。
#[test]
fn values_filled_for_another_party_type_survive_a_type_change() {
    let conn = db();
    let a = actor();
    let mut corp = field_input("企业补充说明");
    corp.scope_values = vec!["company".into()];
    let corp = save_custom_field(&conn, &a, corp).unwrap();
    let mut farm = field_input("种植面积");
    farm.scope_values = vec!["farmer".into()];
    let farm = save_custom_field(&conn, &a, farm).unwrap();

    let pid = save_party(
        &conn,
        &a,
        PartySaveInput {
            name: Some("某粮油公司".into()),
            party_type: Some("company".into()),
            id_card_no: Some("91341221MA2T00001X".into()),
            custom_values: Some(vec![cf(corp.id, "自填")]),
            ..empty_party_save()
        },
    )
    .unwrap()
    .id;

    // 改成农户、这次只交农户可见那一格 → 企业时期那格原样留着，既不清也不判必填
    save_party(
        &conn,
        &a,
        PartySaveInput { id: Some(pid), party_type: Some("farmer".into()), custom_values: Some(vec![cf(farm.id, "30")]), ..empty_party_save() },
    )
    .unwrap();
    let got = get_party(&conn, pid).unwrap().unwrap();
    assert_eq!(got.party.party_type, "farmer");
    assert_eq!(got.party.custom_fields.iter().find(|v| v.field_id == farm.id).unwrap().value_text, "30");
    assert_eq!(
        got.party.custom_fields.iter().find(|v| v.field_id == corp.id).map(|v| v.value_text.as_str()),
        Some("自填"),
        "别的身份时期填的值不在可见集里，不该被这次保存清掉"
    );
}

/// 关键字要能按字段值与字段名认人（站长按村组筛人比先想起姓名更常见）；
/// 而**已停用**字段的值不参与检索——停用的意思是「别再按它找人」，不是「这格数据消失了」。
#[test]
fn party_search_matches_field_values_but_skips_retired_fields() {
    let conn = db();
    let a = actor();
    let org = save_custom_field(&conn, &a, field_input("所属村集体经济组织")).unwrap();
    let pid = new_party_named(&conn, "孙大娘", "341221198203159013");
    save_party(&conn, &a, with_values(pid, vec![cf(org.id, "石桥村合作社")])).unwrap();

    assert!(list_parties(&conn, "石桥村", None).unwrap().iter().any(|x| x.id == pid), "按字段值要能认人");
    assert!(list_parties(&conn, "集体经济组织", None).unwrap().iter().any(|x| x.id == pid), "按字段名也要能认人");

    let mut off = field_input("所属村集体经济组织");
    off.id = Some(org.id);
    off.scope_values = org.scope_values.clone();
    off.is_active = 0;
    save_custom_field(&conn, &a, off).unwrap();
    assert!(!list_parties(&conn, "石桥村", None).unwrap().iter().any(|x| x.id == pid), "停用字段不再参与检索");
}

/// 删除口径与三张软字典**不同**：值是按 field_id 挂的，删字段定义连带清掉所有档案上那一格。
/// 这是本表唯一会抹掉档案数据的字典操作，所以必须数得出抹了几格，并留在审计里。
#[test]
fn deleting_a_field_cascades_its_values_and_audits_the_count() {
    let conn = db();
    let a = actor();
    let area = save_custom_field(&conn, &a, field_input("种植面积")).unwrap();
    let p1 = new_party_named(&conn, "孙大娘", "341221198203159021");
    let p2 = new_party_named(&conn, "李二", "341221198203159022");
    for pid in [p1, p2] {
        save_party(&conn, &a, with_values(pid, vec![cf(area.id, "42")])).unwrap();
    }
    assert_eq!(list_custom_field_value_rows(&conn, "party").unwrap().len(), 2, "两张档案各一格");

    // 命令层入参形状一并过一遍（operator_id 由会话给出，入参那个数只是占位）
    let input = DeleteCustomFieldInput { id: area.id, operator_id: 999 };
    delete_custom_field(&conn, &a, input.id).unwrap();
    assert!(list_custom_field_value_rows(&conn, "party").unwrap().is_empty(), "删定义必须级联清值，不留孤儿行");
    // 档案本身一行都没少：删的是字段，不是人
    assert_eq!(get_party(&conn, p1).unwrap().unwrap().party.name, "孙大娘");

    let reasons: Vec<String> = conn
        .prepare("SELECT COALESCE(reason,'') FROM audit_log WHERE action='custom_field.delete'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(reasons.len(), 1);
    assert!(reasons[0].contains("2 行"), "审计要点清受影响条数：{}", reasons[0]);
}

/// 「想保数据」的正确出口是停用而不是删除：停用后值仍在，详情与导出照旧看得见。
#[test]
fn retiring_a_field_keeps_its_values_readable() {

    let conn = db();
    let a = actor();
    let org = save_custom_field(&conn, &a, field_input("所属村集体经济组织")).unwrap();
    let pid = new_party_named(&conn, "王三", "341221198203159031");
    save_party(&conn, &a, with_values(pid, vec![cf(org.id, "三桥村第一集体经济组织")])).unwrap();

    let mut off = field_input("所属村集体经济组织");
    off.id = Some(org.id);
    off.scope_values = org.scope_values.clone();
    off.is_active = 0;
    save_custom_field(&conn, &a, off).unwrap();

    let got = get_party(&conn, pid).unwrap().unwrap();
    assert_eq!(got.party.custom_fields.len(), 1, "停用不该动已填的值");
    assert_eq!(got.party.custom_fields[0].value_text, "三桥村第一集体经济组织");
}

/* ---------------------------------------------- 创建人与描述（0044） */

/// 建档人取会话里那个人，而不是前端传来的 `operator_id`。
/// 前端那个数只是占位——命令层 `operator()` 已经按会话核过岗，写库必须以它为准，
/// 否则改一下请求体就能把字段记到别人名下。
#[test]
fn created_by_comes_from_the_session_not_the_payload() {
    let conn = db();
    let a = actor(); // id = 1
    let f = save_custom_field(&conn, &a, field_input("所属村集体经济组织")).unwrap();
    assert_eq!(f.created_by, Some(a.id), "创建人应是会话里的站长");

    // 入参故意填一个别人的 id，仍应以会话为准
    let mut spoof = field_input("种植面积");
    spoof.operator_id = 999;
    let f2 = save_custom_field(&conn, &a, spoof).unwrap();
    assert_eq!(f2.created_by, Some(a.id), "operator_id=999 不该被写进库");
}

/// 改字段不换作者：创建人记的是"谁加的这根字段"，不是"最后一次动它的人"。
#[test]
fn editing_a_field_keeps_its_creator() {
    let conn = db();
    let a = actor();
    let f = save_custom_field(&conn, &a, field_input("旧名")).unwrap();
    assert_eq!(f.created_by, Some(a.id));

    let mut rename = field_input("新名");
    rename.id = Some(f.id);
    rename.scope_values = f.scope_values.clone();
    let after = save_custom_field(&conn, &a, rename).unwrap();
    assert_eq!(after.created_by, Some(a.id), "改名不该把作者抹掉");
    assert_eq!(after.label, "新名");
}

/// 0043 与 0044 之间建的那批字段没有作者记录，留 NULL 让界面显示「--」，
/// 而不是回填一个「站长」——给没有记录的历史编一个作者是伪造留痕。
#[test]
fn fields_created_before_the_author_column_read_as_unknown_creator() {
    let conn = db();
    // 绕过服务层，复刻 0043 当时那条 INSERT（那时还没有 created_by 这一列）
    conn.execute(
        "INSERT INTO custom_field (entity, label, data_type, scope_values, required, sort_order, is_active, created_at)
         VALUES ('party', '历史字段', 'text', '[\"farmer\"]', 0, 1, 1, '2026-12-11T10:00:00.000+08:00')",
        [],
    )
    .unwrap();
    let row = list_custom_fields(&conn, "party").unwrap().into_iter().find(|f| f.label == "历史字段").unwrap();
    assert_eq!(row.created_by, None, "老行作者留空，界面据此显示「--」");
    assert_eq!(row.description, None);
}

/// 描述：去空白后为空一律 NULL（留空串会让"没写说明"与"说明是空"在库里长得一样），
/// 超上限直接拒——它要挂在输入框下面当提示，写成长篇会把建档表单撑变形。
#[test]
fn description_is_trimmed_to_null_and_length_capped() {
    let conn = db();
    let a = actor();
    let mut blank = field_input("是否示范户");
    blank.description = Some("   ".into());
    let f = save_custom_field(&conn, &a, blank).unwrap();
    assert_eq!(f.description, None, "全空白应落成 NULL 而不是空串");

    let mut with = field_input("入社年份");
    with.description = Some("  按流转合同起始日填  ".into());
    let f = save_custom_field(&conn, &a, with).unwrap();
    assert_eq!(f.description.as_deref(), Some("按流转合同起始日填"), "两端空白要削掉，中间保留");

    let mut long = field_input("长说明");
    long.description = Some("字".repeat(121));
    let e = save_custom_field(&conn, &a, long).unwrap_err();
    assert!(e.contains("最长 120 字"), "超上限要报人话：{e}");
}

/// 描述改回空要能清掉（不是只加不改）：UPDATE 带着 description，空串归一成 NULL。
#[test]
fn description_can_be_cleared_back_to_empty() {
    let conn = db();
    let a = actor();
    let mut with = field_input("流转面积");
    with.description = Some("本户流转进来的面积".into());
    let f = save_custom_field(&conn, &a, with).unwrap();
    assert_eq!(f.description.as_deref(), Some("本户流转进来的面积"));

    let mut cleared = field_input("流转面积");
    cleared.id = Some(f.id);
    cleared.scope_values = f.scope_values.clone();
    cleared.description = Some("".into());
    let after = save_custom_field(&conn, &a, cleared).unwrap();
    assert_eq!(after.description, None, "清空要真落成 NULL，不能留着旧说明");
}

/* ---------------------------------------- 按对象分（0045 泛化的两条新不变量） */

/// 没接通的对象连写入口都不给。界面上列不列是一回事，服务层必须也拒——
/// 否则绕过界面就能建出一堆"字段建了、值没人写也没人读"的空壳对象。
///
/// 仓房与货位本轮从 `CUSTOM_FIELD_ENTITIES` 里整条摘掉（不是留着灰显），
/// 所以报的是「不在值域内」而不是「还不能加自定义字段」；`enabled=false` 那条分支
/// 目前无对象命中，是留给"界面上先占个位"的后续对象的。
#[test]
fn an_unwired_entity_refuses_to_store_fields() {
    let conn = db();
    let a = actor();
    for code in ["warehouse", "storage_slot", "customer", "GRAIN_VARIETY", "Party", ""] {
        let mut i = field_input("备注");
        i.entity = code.into();
        let e = save_custom_field(&conn, &a, i).unwrap_err();
        assert!(e.contains("不在值域内") || e.contains("还不能加自定义字段"), "{code} 未接通就该拒：{e}");
    }
    // 对象码就是表名，区分大小写：`Party` 与 `party` 不是同一个码，别让它悄悄落库
    assert!(list_custom_fields(&conn, "warehouse").unwrap().is_empty(), "拒了就不该有任何行落库");
    assert!(list_custom_fields(&conn, "GRAIN_VARIETY").unwrap().is_empty());
    assert!(list_custom_fields(&conn, "customer").unwrap().is_empty());
}

/// 同名只在本对象内互斥，跨对象可重名：仓房的「备注」与农户的「备注」是两回事。
/// 若沿用 0043 那条全局唯一索引，接第二个对象时站长建「备注」会被莫名挡下。
#[test]
fn same_label_is_allowed_across_entities_and_isolated_within_one() {
    let conn = db();
    let a = actor();
    let party = save_custom_field(&conn, &a, field_input("备注")).unwrap();
    assert_eq!(party.entity, "party");

    // 同对象同名（都启用）必须撞
    let mut dup = field_input("备注");
    dup.scope_values = vec!["company".into()];
    assert!(save_custom_field(&conn, &a, dup).unwrap_err().contains("已有同名字段"));

    // 字典按对象取：农户那边只看得到自己那条
    let party_only = list_custom_fields(&conn, "party").unwrap();
    assert_eq!(party_only.len(), 1, "别的对象的字段不许串进来");
    assert!(list_custom_fields(&conn, "warehouse").unwrap().is_empty());
}

/// 值表按 `(entity, entity_id, field_id)` 归堆：同一个主键 id 在两个对象下是两行，
/// 读一个对象不能读到另一个对象的值。泛化成多态列之后最容易出的错就在这里。
#[test]
fn values_are_keyed_by_entity_so_same_id_does_not_collide() {
    let conn = db();
    let a = actor();
    let f = save_custom_field(&conn, &a, field_input("种植面积")).unwrap();
    let pid = new_party_named(&conn, "孙大娘", "341221198203159051");

    save_party(&conn, &a, with_values(pid, vec![cf(f.id, "50")])).unwrap();
    assert_eq!(custom_field_values(&conn, "party", pid).unwrap().len(), 1);
    // 同一个 id 当仓房主键去读：读不到，也不该报"数据错乱"
    assert!(custom_field_values(&conn, "warehouse", pid).unwrap().is_empty(), "多态列必须按 entity 隔离");

    // 批量读也一样：仓房侧拿不到农户的值行
    let rows = list_custom_field_value_rows(&conn, "warehouse").unwrap();
    assert!(rows.is_empty(), "批量读也要按对象过滤：{rows:?}");
    let partyRows = list_custom_field_value_rows(&conn, "party").unwrap();
    assert_eq!(partyRows.len(), 1);
    assert_eq!(partyRows[0].entity, "party");
    assert_eq!(partyRows[0].entity_id, pid);
}

/// 写值时校验对象一致：字段属于 `party`，就不能把值记到 `warehouse` 的同 id 行上。
/// 多态列没有外键兜得住，这一句就是唯一那道闸。
#[test]
fn applying_values_rejects_a_field_from_another_entity() {
    let conn = db();
    let a = actor();
    let f = save_custom_field(&conn, &a, field_input("所属村集体经济组织")).unwrap();
    let pid = new_party_named(&conn, "李二", "341221198203159052");
    // 直接把 entity 传成 warehouse：字段定义是 party 的，可见集为空，不该写进任何东西
    apply_custom_field_values(&conn, "warehouse", pid, "house", &[cf(f.id, "三桥村")]).unwrap();
    assert!(list_custom_field_value_rows(&conn, "warehouse").unwrap().is_empty(), "跨对象写值必须写不进去");
    assert!(custom_field_values(&conn, "party", pid).unwrap().is_empty());
}

/// 空 `scope_values` = **不限子集**（03 §9.31）。本轮界面不暴露这一维、新建一律落空数组，
/// 所以"空"才是常态：它必须让字段在所有身份上都出现。若按"空＝哪都不出现"实现，
/// 界面上一根字段都建不出来——这条断言就是防那个反向。
#[test]
fn an_empty_scope_means_the_field_applies_to_every_row_of_that_entity() {
    let conn = db();
    let a = actor();
    let mut i = field_input("所属村集体经济组织");
    i.scope_values = vec![];
    let f = save_custom_field(&conn, &a, i).unwrap();

    // 农户与合作社两种身份都该看得到、都写得进去
    for (name, idc, ptype) in [
        ("孙大娘", "341221198203159061", "farmer"),
        ("某合作社", "91341221MA2T00006X", "cooperative"),
    ] {
        let pid = save_party(
            &conn,
            &a,
            PartySaveInput {
                name: Some(name.into()),
                party_type: Some(ptype.into()),
                id_card_no: Some(idc.into()),
                ..empty_party_save()
            },
        )
        .unwrap()
        .id;
        apply_custom_field_values(&conn, "party", pid, ptype, &[cf(f.id, "三桥村")]).unwrap();
        assert_eq!(
            custom_field_values(&conn, "party", pid).unwrap().first().map(|v| v.value_text.as_str()),
            Some("三桥村"),
            "{ptype} 也该看到不限范围的字段"
        );
    }
}

/// 不限范围的必填字段对**每种身份**都拦得住（不是只对 farmer 生效）。
#[test]
fn a_required_field_without_scope_blocks_every_identity() {
    let conn = db();
    let a = actor();
    let mut i = field_input("村组编号");
    i.scope_values = vec![];
    i.required = 1;
    let f = save_custom_field(&conn, &a, i).unwrap();

    for (name, idc, ptype) in [("周建国", "341221198203159071", "farmer"), ("某公司", "91341221MA2T00007Y", "company")] {
        let e = {
            let tx = conn.unchecked_transaction().unwrap();
            let out = save_party(
                &tx,
                &a,
                PartySaveInput {
                    name: Some(name.into()),
                    party_type: Some(ptype.into()),
                    id_card_no: Some(idc.into()),
                    custom_values: Some(vec![cf(f.id, "")]),
                    ..empty_party_save()
                },
            );
            let err = out.err();
            drop(tx);
            err.expect("不限范围的必填字段对该身份也该拦")
        };
        assert!(e.contains("必填"), "{ptype}：{e}");
    }
}

/* ---------------- 品种接通自定义字段（03 §9.31，entity="grain_variety"） ---------------- */

/// 给品种建字段。`field_input` 那份写死 `entity="party"`，这里只换对象与范围，
/// 保证两条用例除 entity 之外走的是完全同一套字段判据。
fn variety_field_input(label: &str) -> CustomFieldInput {
    CustomFieldInput { entity: "grain_variety".into(), scope_values: vec![], ..field_input(label) }
}

/// 对象清单是界面的唯一出处，也是写接口那道闸门的依据。
/// 这条钉住「哪些对象已接通」——加对象时必须连表单、值读写、删除清值一起加，
/// 只往数组里塞一项会做出一个「能建字段但值没人读」的空壳（见 masters.rs 那段注释）。
#[test]
fn only_wired_entities_are_offered_and_enabled() {
    let codes: Vec<&str> = CUSTOM_FIELD_ENTITIES.iter().map(|e| e.code).collect();
    assert_eq!(codes, vec!["party", "grain_variety", "weigh_order"], "对象清单变了要同步 docs §9.31 与前端 CUSTOM_FIELD_ENTITY");
    assert!(CUSTOM_FIELD_ENTITIES.iter().all(|e| e.enabled), "灰显项不该留在清单里");
}

/// 品种的值走 `save_variety` 一个入口：新建带上就落、读列表直接带回；改分类只动可见集。
#[test]
fn variety_field_values_round_trip_through_save() {
    let conn = db();
    let a = actor();
    let mut note = variety_field_input("产地证明");
    note.scope_values = vec!["主粮".into()];
    let note = save_custom_field(&conn, &a, note).unwrap();
    let any = save_custom_field(&conn, &a, variety_field_input("质检备注")).unwrap();

    let v = save_variety(
        &conn,
        &a,
        VarietyInput {
            custom_values: Some(vec![cf(note.id, "东北"), cf(any.id, "无霉变")]),
            ..variety_input("VZ1")
        },
    )
    .expect("建品种应成功");
    assert_eq!(v.custom_fields.len(), 2, "新建就把值带回，列表页不必二次查");
    assert_eq!(v.custom_fields.iter().find(|x| x.field_id == note.id).unwrap().value_text, "东北");
    let read = list_varieties(&conn).unwrap().into_iter().find(|x| x.id == v.id).unwrap();
    assert_eq!(read.custom_fields.len(), 2, "列表那条也得挂上值");

    // 换分类：限定了「主粮」那根不再可见，集外的值原样留着——停用与换范围绝不抹历史
    let after = save_variety(
        &conn,
        &a,
        VarietyInput {
            id: Some(v.id),
            category: "杂粮".into(),
            custom_values: Some(vec![cf(note.id, ""), cf(any.id, "仍在看")]),
            ..variety_input("VZ1")
        },
    )
    .unwrap();
    assert_eq!(after.custom_fields.iter().find(|x| x.field_id == any.id).unwrap().value_text, "仍在看");
    assert!(
        after.custom_fields.iter().any(|x| x.field_id == note.id),
        "换分类不该把当时不可见那根的旧值删掉"
    );
    assert_eq!(after.custom_fields.iter().find(|x| x.field_id == note.id).unwrap().value_text, "东北");
}

/// 形状与必填对品种同样生效——判据在 `normalize_field_value` 按字段类型走，与对象无关。
#[test]
fn variety_field_values_hit_the_same_shape_checks() {
    let conn = db();
    let a = actor();
    let v = save_variety(&conn, &a, variety_input("VZ2")).unwrap();

    let mut kg = variety_field_input("单产");
    kg.data_type = "number".into();
    kg.unit = Some("公斤/亩".into());
    let kg = save_custom_field(&conn, &a, kg).unwrap();
    let e = save_variety(
        &conn,
        &a,
        VarietyInput { id: Some(v.id), custom_values: Some(vec![cf(kg.id, "八百")]), ..variety_input("VZ2") },
    )
    .unwrap_err();
    assert!(e.contains("数字"), "数字格要拦得住：{e}");

    let mut permit = variety_field_input("许可编号");
    permit.required = 1;
    permit.scope_values = vec!["主粮".into()];
    save_custom_field(&conn, &a, permit).unwrap();
    // VZ2 落在默认分类「主粮」上，那根必填字段可见，交空集就该拦
    let e = save_variety(
        &conn,
        &a,
        VarietyInput { id: Some(v.id), custom_values: Some(vec![]), ..variety_input("VZ2") },
    )
    .unwrap_err();
    assert!(e.contains("必填") && e.contains("许可编号"), "必填缺格要报出字段名：{e}");
    assert!(list_varieties(&conn).unwrap().iter().any(|x| x.id == v.id), "拦下的是这次保存，不是把行删了");
}

/// 删品种要把它身上的值一并清掉。`entity_id` 是多态列、建不了外键，
/// 原来 `ON DELETE CASCADE` 那道保险没有了，只能靠删除路径手工清。
#[test]
fn deleting_a_variety_clears_its_field_values() {
    let conn = db();
    let a = actor();
    let f = save_custom_field(&conn, &a, variety_field_input("是否转基因")).unwrap();
    let v = save_variety(
        &conn,
        &a,
        VarietyInput { custom_values: Some(vec![cf(f.id, "否")]), ..variety_input("VZ3") },
    )
    .unwrap();
    assert_eq!(list_custom_field_value_rows(&conn, "grain_variety").unwrap().len(), 1);

    delete_variety(&conn, &a, v.id).unwrap();
    assert!(list_custom_field_value_rows(&conn, "grain_variety").unwrap().is_empty(), "删了对象还留着值＝幽灵数据");
}

/// 改农户姓名要连带把历史单据上的「收款人姓名/户名」文本快照刷成新名、保持一致；
/// 但只认按 id 关联到本档案、且文本仍等于旧名的行——归属代发组织的行、
/// 以及同名但另一户的行都不能误伤。见 `orders::sync_party_name_snapshots`。
#[test]
fn renaming_a_farmer_syncs_historical_name_snapshots() {
    let conn = db();
    let a = actor();

    let farmer = new_party_named(&conn, "张三", "410000199001011234");
    let other_same_name = new_party_named(&conn, "张三", "410000199001015678");
    let org = new_party_named(&conn, "西华村集体", "410000199001019999");

    let ins_settle = |settle_no: &str, seller: i64, payee_name: &str, payee_account_name: &str, choice: &str, payee_pid: i64| -> i64 {
        conn.execute(
            "INSERT INTO settlement (settle_no, station_id, party_id, business_date, period_from, period_to,
                order_count, total_net_01kg, total_deduct_01kg, total_settle_01kg, total_goods_fen,
                total_deduction_fen, total_advance_fen, payable_fen, paid_fen, payment_status,
                payee_name, payee_account_name, payee_choice, payee_party_id, status, settled_at, settler_id, created_at, created_by)
             VALUES (?1, (SELECT id FROM station LIMIT 1), ?2, '2026-01-01', '2026-01-01', '2026-01-01',
                1, 100000, 0, 100000, 10000, 0, 0, 10000, 10000, 'paid',
                ?3, ?4, ?5, ?6, 'normal', '2026-01-01T10:00:00.000+08:00', 1, '2026-01-01T10:00:00.000+08:00', 1)",
            params![settle_no, seller, payee_name, payee_account_name, choice, payee_pid],
        ).unwrap();
        conn.last_insert_rowid()
    };
    let ins_pay = |pay_no: &str, sid: i64, payee_name: &str, payee_pid: i64, purpose: &str| {
        conn.execute(
            "INSERT INTO payment_record (pay_no, settlement_id, order_id, amount_fen, method, payee_name, paid_at,
                operator_id, reversed, created_at, created_by, payee_party_id, payee_purpose)
             VALUES (?1, ?2, NULL, 10000, 'cash', ?3, '2026-01-01T10:00:00.000+08:00', 1, 0, '2026-01-01T10:00:00.000+08:00', 1, ?4, ?5)",
            params![pay_no, sid, payee_name, payee_pid, purpose],
        ).unwrap();
    };

    // ① 本人结算（self）：收款人姓名/户名快照=旧名，应随改名刷成新名
    let s_self = ins_settle("JS0001", farmer, "张三", "张三", "self", farmer);
    ins_pay("FK0001", s_self, "张三", farmer, "self");
    // ② 本农户结算但由村里代发（org）：快照是组织名，改名不该动它
    let s_org = ins_settle("JS0002", farmer, "西华村集体", "西华村集体", "org", org);
    ins_pay("FK0002", s_org, "西华村集体", org, "agency");
    // ③ 另一户恰好同名「张三」：按 id 关联，不能跟着改
    let s_other = ins_settle("JS0003", other_same_name, "张三", "张三", "self", other_same_name);
    ins_pay("FK0003", s_other, "张三", other_same_name, "self");

    save_party(
        &conn,
        &a,
        PartySaveInput { id: Some(farmer), name: Some("张三丰".into()), ..empty_party_save() },
    ).expect("改名应成功");

    let settle_name = |no: &str| -> (String, String) {
        conn.query_row("SELECT payee_name, COALESCE(payee_account_name, '') FROM settlement WHERE settle_no=?1", params![no], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    };
    let pay_name = |no: &str| -> String {
        conn.query_row("SELECT payee_name FROM payment_record WHERE pay_no=?1", params![no], |r| r.get(0)).unwrap()
    };

    assert_eq!(settle_name("JS0001"), ("张三丰".into(), "张三丰".into()), "本人结算的姓名/户名要同步");
    assert_eq!(pay_name("FK0001"), "张三丰", "本人付款流水要同步");
    assert_eq!(settle_name("JS0002"), ("西华村集体".into(), "西华村集体".into()), "代发组织的快照不能动");
    assert_eq!(pay_name("FK0002"), "西华村集体", "代发组织流水不能动");
    assert_eq!(settle_name("JS0003"), ("张三".into(), "张三".into()), "同名另一户不能跟着改");
    assert_eq!(pay_name("FK0003"), "张三", "同名另一户的流水不能跟着改");
    assert_eq!(get_party(&conn, farmer).unwrap().unwrap().party.name, "张三丰");
    // 改名动了财务留痕，须有一条可追溯的审计
    let audit_n: i64 = conn.query_row("SELECT COUNT(*) FROM audit_log WHERE action='party.rename_sync' AND entity_no = (SELECT code FROM party WHERE id=?1)", params![farmer], |r| r.get(0)).unwrap();
    assert_eq!(audit_n, 1, "同步历史快照要留审计");
}

/// 0068 商品画像：老品种默认仍是可进可销的原料（保证老站点升级后行为不变）；
/// 新建非粮商品可关掉质检、只销售并按袋建档。销售画像引用的袋型不能被静默删掉。
#[test]
fn product_profiles_backfill_existing_items_and_support_generic_goods() {
    let conn = db();
    let seed = list_varieties(&conn)
        .unwrap()
        .into_iter()
        .find(|v| v.code == "YM")
        .expect("种子玉米应存在");
    assert_eq!(seed.kind, "raw");
    assert_eq!(seed.base_unit, "kg");
    assert_eq!(seed.purchase_enabled, 1);
    assert_eq!(seed.sale_enabled, 1);
    assert_eq!(seed.qc_required, 1);
    assert_eq!(seed.sale_mode, "weight");

    let mut input = variety_input("GEN");
    input.name = "测试一般商品".into();
    input.kind = Some("goods".into());
    input.base_unit = Some("piece".into());
    input.purchase_enabled = Some(0);
    input.sale_enabled = Some(1);
    input.qc_required = Some(0);
    input.enabled_indicators.clear();
    input.sale_mode = Some("piece".into());
    let bag_id: i64 = conn
        .query_row("SELECT id FROM bag_type WHERE name = '吨袋'", [], |r| r.get(0))
        .unwrap();
    input.default_bag_type_id = Some(bag_id);
    input.default_piece_weight_01kg = Some(10_000);
    let saved = save_variety(&conn, &actor(), input).expect("非粮商品关掉质检后应可无检测项目保存");
    assert_eq!(saved.kind, "goods");
    assert_eq!(saved.base_unit, "piece");
    assert_eq!(saved.purchase_enabled, 0);
    assert_eq!(saved.sale_enabled, 1);
    assert_eq!(saved.qc_required, 0);
    assert!(saved.enabled_indicators.is_empty());
    assert_eq!(saved.sale_mode, "piece");
    assert_eq!(saved.default_bag_type_id, Some(bag_id));
    assert_eq!(saved.default_piece_weight_01kg, Some(10_000));

    // 旧列同步保留：旧查询/旧备份即便不 JOIN 画像表，也不会看到空档案。
    let old_columns: (String, String, i64, i64) = conn
        .query_row(
            "SELECT kind, base_unit, purchase_enabled, sale_enabled FROM grain_variety WHERE id = ?1",
            params![saved.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!(old_columns, ("goods".into(), "piece".into(), 0, 1));
    let profile_rows: (i64, i64, i64) = conn
        .query_row(
            "SELECT pp.qc_required, sp.sale_mode = 'piece', sp.default_piece_weight_01kg
               FROM product_purchase_profile pp
               JOIN product_sale_profile sp ON sp.product_id = pp.product_id
              WHERE pp.product_id = ?1",
            params![saved.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(profile_rows, (0, 1, 10_000));

    let err = err_of(delete_bag_type(&conn, &actor(), bag_id));
    assert!(err.contains("销售属性") || err.contains("引用"), "商品画像引用的袋型应拒删：{err}");

    let clean = save_bag_type(
        &conn,
        &actor(),
        BagTypeInput { id: None, name: "测试袋".into(), weight_01kg: 500, remark: None, sort_order: 90, is_active: 1, operator_id: None },
    )
    .expect("新增未引用袋型应成功");
    delete_bag_type(&conn, &actor(), clean.id).expect("未引用袋型应可删除");
}
