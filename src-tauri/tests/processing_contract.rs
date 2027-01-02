//! 加工业务的行为守卫（docs/design/briefs/加工业务-开发设计与验收.md §4.1/§8）
//!
//!  1. 生命周期（P1）：草稿可改（整单替换子表、服务端重算合计/出成率）→ 完工过账
//!     逐条写投入 `out` / 产出 `in` 流水；投入超库存**只警示不拦**（stock_warning 留痕）。
//!  2. 闸门：无投入/无产出/零重量/非法日期/非法 output_role 全拒；done 后不能改、
//!     不能作废；draft 不能红冲；作废只发生在过账前且零流水。
//!  3. 红冲（P3）：逐条反向补行、净额归零；产出已被售出卖空时**拦下并报缺口**；
//!     同 request_id 幂等取回原结果，不同 request 重复红冲拒。
//!  4. 幂等：confirm 同 request_id 重试不重复扣库存。
//!  5. 列表统计排除草稿/作废/红冲；RBAC 出厂默认授权。

use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::fees::{self, FeeAssignInput, FeeCreateAssignment, FeeRateOverride};
use banghe_lib::processing::{
    confirm, load_detail, load_row, list, reverse, save, void, ProcessingConfirmInput,
    ProcessingFilters, ProcessingInputLine, ProcessingOutputLine, ProcessingReverseInput,
    ProcessingSaveInput, ProcessingVoidInput,
};
use banghe_lib::rbac;
use banghe_lib::stock;

const T: i64 = 10_000; // 1 吨 = 10000 个 0.1kg

fn db() -> Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

fn master() -> AuthProfile {
    AuthProfile {
        id: 1,
        username: "master".into(),
        display_name: "站长".into(),
        role: "station_master".into(),
        must_change_pwd: false,
    }
}

fn seed_warehouse(conn: &Connection, code: &str) -> i64 {
    conn.execute(
        "INSERT INTO warehouse (code, name, kind, is_active, created_at)
         VALUES (?1, ?1, 'house', 1, '2026-01-01T00:00:00.000+08:00')",
        params![code],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn seed_variety(conn: &Connection, code: &str, category: &str) -> i64 {
    conn.execute(
        "INSERT INTO grain_variety (code, name, category, enabled_indicators_json, sort_order, is_active, created_at)
         VALUES (?1, ?1, ?2, '[]', 99, 1, '2026-01-01T00:00:00.000+08:00')",
        params![code, category],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn variety(conn: &Connection, code: &str) -> i64 {
    conn.query_row("SELECT id FROM grain_variety WHERE code = ?1", params![code], |r| r.get(0))
        .unwrap()
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn line(warehouse_id: i64, variety_id: i64, weight: i64) -> ProcessingInputLine {
    ProcessingInputLine { warehouse_id, variety_id, grade: None, weight_01kg: weight, fee_rate_id: None }
}

fn tiered_line(warehouse_id: i64, variety_id: i64, weight: i64, tier_code: &str) -> ProcessingInputLine {
    let rate_id: i64 = conn_rate_id(tier_code);
    ProcessingInputLine { warehouse_id, variety_id, grade: None, weight_01kg: weight, fee_rate_id: Some(rate_id) }
}

fn conn_rate_id(tier_code: &str) -> i64 {
    let conn = db();
    conn.query_row(
        "SELECT r.id FROM fee_rate r JOIN fee_item i ON i.id=r.fee_item_id
          WHERE i.code='processing_labor' AND r.tier_code=?1 AND r.enabled=1",
        params![tier_code], |r| r.get(0),
    ).unwrap_or_else(|e| panic!("种子价格档 {tier_code} 应存在：{e}"))
}

fn seed_provider(conn: &Connection) -> i64 {
    let sid: i64 = conn.query_row("SELECT id FROM station LIMIT 1", [], |r| r.get(0)).unwrap();
    conn.execute(
        "INSERT INTO fee_provider (station_id, code, name, provider_type, enabled, created_at, updated_at)
         VALUES (?1,'P01','加工班组','team',1,'2026-01-01T00:00:00.000+08:00','2026-01-01T00:00:00.000+08:00')",
        params![sid],
    ).unwrap();
    conn.last_insert_rowid()
}

fn oline(warehouse_id: i64, variety_id: i64, weight: i64, role: &str) -> ProcessingOutputLine {
    ProcessingOutputLine { warehouse_id, variety_id, grade: None, output_role: role.into(), weight_01kg: weight }
}

/// 一次典型的「大豆榨油」草稿：1 条投入 + 3 条产出（1 主产品 + 2 副产品）。
fn press_input(a: i64, b: i64, c: i64, dd: i64, oil: i64, cake: i64,residue: i64) -> ProcessingSaveInput {
    ProcessingSaveInput {
        id: None,
        business_date: today(),
        batch_no: Some("B2026-12-30-01".into()),
        workshop: Some("榨油一班".into()),
        remark: Some("领料压榨".into()),
        inputs: vec![line(a, dd, 10 * T)],
        outputs: vec![oline(b, oil, 18 * (T / 10), "main"), oline(c, cake, 78 * (T / 10), "byproduct"), oline(c,residue, 2 * (T / 10), "byproduct")],
        fee_assignments: None,
    }
}

struct Fix {
    a: i64,
    b: i64,
    c: i64,
    dd: i64,
    oil: i64,
    cake: i64,
   residue: i64,
}

fn fixture(conn: &Connection) -> Fix {
    let a = seed_warehouse(conn, "原料仓");
    let b = seed_warehouse(conn, "成品油罐");
    let c = seed_warehouse(conn, "副产品库");
    let dd = variety(conn, "DD");
    let oil = seed_variety(conn, "大豆油", "成品油");
    let cake = seed_variety(conn, "油饼", "副产品");
    let residue = seed_variety(conn, "油渣", "副产品");
    Fix { a, b, c, dd, oil, cake,residue }
}

// ---------------------------------------------------------------- 生命周期（P1）

#[test]
fn draft_edit_then_confirm_writes_symmetric_movements() {
    let conn = db();
    let fx = fixture(&conn);
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();

    // 1) 建草稿：只有单据，零流水
    let d = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();
    assert_eq!(d.order.status, "draft");
    assert!(d.order.processing_no.starts_with("01"), "单号走 JG 序列前缀: {}", d.order.processing_no);
    assert_eq!(d.order.total_input_01kg, 10 * T);
    assert_eq!(d.order.total_output_01kg, 10 * T - 2 * (T / 10)); // 1.8+7.8+0.2 = 9.8 吨
    assert_eq!(d.order.loss_01kg, 2 * (T / 10));
    assert!(d.movements.is_empty(), "草稿不得动库存");
    assert_eq!(d.outputs[0].yield_001pct, 1800, "主产品出成率 18%");
    assert_eq!(d.outputs[1].yield_001pct, 7800);
    assert_eq!(d.outputs[2].yield_001pct, 200);

    // 2) 改草稿（上午投料下午改产出）：投入 12 吨
    let mut edit = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    edit.id = Some(d.order.id);
    edit.inputs = vec![line(fx.a, fx.dd, 12 * T)];
    let d = save(&conn, &master(), &edit).unwrap();
    assert_eq!(d.order.total_input_01kg, 12 * T);
    assert_eq!(d.order.loss_01kg, 2 * T + 2 * (T / 10));
    assert!(d.movements.is_empty());

    // 3) 完工过账：1 条 out + 3 条 in，同一事务；库存充足无警示
    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-1".into() }).unwrap();
    assert_eq!(done.order.status, "done");
    assert!(done.order.stock_warning.is_none());
    assert_eq!(done.movements.len(), 4);
    let outs = done.movements.iter().filter(|m| m.kind == "out").count();
    let ins = done.movements.iter().filter(|m| m.kind == "in").count();
    assert_eq!((outs, ins), (1, 3), "每条投入一笔领料 out、每条产出一笔 in");
    assert!(done.movements.iter().all(|m| m.processing_no.as_deref() == Some(done.order.processing_no.as_str())));
    assert_eq!(stock::available_01kg(&conn, fx.a, Some(fx.dd)).unwrap(), 30 * T - 12 * T);
    assert_eq!(stock::available_01kg(&conn, fx.b, Some(fx.oil)).unwrap(), 18 * (T / 10));

    // 4) 同 request_id 重试幂等：不再写流水
    let again = confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-1".into() }).unwrap();
    assert_eq!(again.movements.len(), 4);
    assert_eq!(stock::available_01kg(&conn, fx.a, Some(fx.dd)).unwrap(), 30 * T - 12 * T);

    // 5) 审计留痕
    let n: i64 = conn
        .query_row("SELECT COUNT(1) FROM audit_log WHERE entity = 'processing_order' AND action IN ('processing.save','processing.confirm')", [], |r| r.get(0))
        .unwrap();
    assert!(n >= 3, "建单/改单/过账各一条审计，实际 {n}");

    // 6) 列表统计只算 done
    let page = list(&conn, &ProcessingFilters::default()).unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.total_input_01kg, 12 * T);
    assert_eq!(page.total_output_01kg, 98 * (T / 10));
}

#[test]
fn overdraw_posts_with_warning_not_blocked() {
    let conn = db();
    let fx = fixture(&conn);
    // 原料仓一粒不剩：加工语义是「账对不上照常过账」，警示不拦（P5）
    let d = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();
    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-w".into() }).unwrap();
    assert_eq!(done.order.status, "done");
    let warn = done.order.stock_warning.clone().expect("超库存必须留警示");
    assert!(warn.contains("超出") && warn.contains("原料仓"), "警示文案报仓名与缺口：{warn}");
    assert_eq!(stock::available_01kg(&conn, fx.a, Some(fx.dd)).unwrap(), -10 * T);
}

// -------------------------------------------------------------------- 状态闸门

#[test]
fn validation_gates_reject_everything_bad() {
    let conn = db();
    let fx = fixture(&conn);
    let base = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);

    let mut no_in = base.clone();
    no_in.inputs = vec![];
    assert!(save(&conn, &master(), &no_in).unwrap_err().contains("投入"));

    let mut no_out = base.clone();
    no_out.outputs = vec![];
    assert!(save(&conn, &master(), &no_out).unwrap_err().contains("产出"));

    let mut zero = base.clone();
    zero.inputs = vec![line(fx.a, fx.dd, 0)];
    assert!(save(&conn, &master(), &zero).unwrap_err().contains("大于 0"));

    let mut future = base.clone();
    future.business_date = "2099-01-01".into();
    assert!(save(&conn, &master(), &future).unwrap_err().contains("未来"));

    let mut bad_date = base.clone();
    bad_date.business_date = "2026-13-45".into();
    assert!(save(&conn, &master(), &bad_date).unwrap_err().contains("日期"));

    let mut bad_role = base.clone();
    bad_role.outputs[0].output_role = "primary".into();
    assert!(save(&conn, &master(), &bad_role).unwrap_err().contains("main"));
}

#[test]
fn void_draft_is_clean_and_state_machine_locks_down() {
    let conn = db();
    let fx = fixture(&conn);
    let d = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();

    assert!(void(&conn, &master(), &ProcessingVoidInput { id: d.order.id, reason: "手滑".into() }).unwrap_err().contains("6 个字"));
    let v = void(&conn, &master(), &ProcessingVoidInput { id: d.order.id, reason: "这批料实际没加工，开错了".into() }).unwrap();
    assert_eq!(v.order.status, "voided");
    assert!(v.movements.is_empty(), "过账前作废不留任何流水");
    assert_eq!(v.order.void_reason.as_deref(), Some("这批料实际没加工，开错了"));

    assert!(confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-v".into() }).unwrap_err().contains("草稿"));
    assert!(save(&conn, &master(), &{ let mut e = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue); e.id = Some(d.order.id); e }).unwrap_err().contains("不能再改"));

    // done 之后：改与作废都被拒，只能走红冲
    let d2 = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();
    confirm(&conn, &master(), &ProcessingConfirmInput { id: d2.order.id, request_id: "req-2".into() }).unwrap();
    let mut e2 = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    e2.id = Some(d2.order.id);
    assert!(save(&conn, &master(), &e2).unwrap_err().contains("已完工"));
    assert!(void(&conn, &master(), &ProcessingVoidInput { id: d2.order.id, reason: "想作废重来一下".into() }).unwrap_err().contains("红冲"));
    // 草稿不能红冲
    let d3 = save(&conn, &master(), &e2_without_id(&e2)).unwrap();
    assert!(reverse(&conn, &master(), &ProcessingReverseInput { id: d3.order.id, request_id: "req-r0".into(), reason: "还没完工冲什么".into() }).unwrap_err().contains("已完工"));
}

fn e2_without_id(e: &ProcessingSaveInput) -> ProcessingSaveInput {
    let mut c = e.clone();
    c.id = None;
    c
}

// ------------------------------------------------------------------------ 红冲

#[test]
fn reverse_restores_everything_to_zero_and_is_idempotent() {
    let conn = db();
    let fx = fixture(&conn);
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();
    let d = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();
    confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-3".into() }).unwrap();

    let r = reverse(
        &conn,
        &master(),
        &ProcessingReverseInput { id: d.order.id, request_id: "rev-1".into(), reason: "整批质量不合格，加工作废重来".into() },
    )
    .unwrap();
    assert_eq!(r.order.status, "reversed");
    assert_eq!(r.movements.len(), 8, "4 条原始 + 4 条反向");
    // 净额归零：每仓每品种回到期初（原料仓剩 30-10=20 吨：红冲后回到 30 吨）
    assert_eq!(stock::available_01kg(&conn, fx.a, Some(fx.dd)).unwrap(), 30 * T);
    assert_eq!(stock::available_01kg(&conn, fx.b, Some(fx.oil)).unwrap(), 0);
    // 反向行逐条指回原行
    let revs: Vec<_> = r.movements.iter().filter(|m| m.reversal_of_id.is_some()).collect();
    assert_eq!(revs.len(), 4);
    for m in &revs {
        let orig = r.movements.iter().find(|x| x.id == m.reversal_of_id.unwrap()).expect("指回原行");
        assert_ne!(orig.kind, m.kind, "反向行方向必须相反");
        assert_eq!(orig.weight_01kg, m.weight_01kg, "反向行按原行量冲");
    }

    // 同 request 幂等取回；不同 request 重复红冲被状态闸拒
    let again = reverse(
        &conn,
        &master(),
        &ProcessingReverseInput { id: d.order.id, request_id: "rev-1".into(), reason: "整批质量不合格，加工作废重来".into() },
    )
    .unwrap();
    assert_eq!(again.movements.len(), 8);
    let dup = reverse(
        &conn,
        &master(),
        &ProcessingReverseInput { id: d.order.id, request_id: "rev-2".into(), reason: "再冲一次会重复回补库存".into() },
    );
    assert!(dup.unwrap_err().contains("再次红冲"));

    // 红冲后统计不掺和
    let page = list(&conn, &ProcessingFilters::default()).unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.total_input_01kg, 0, "已红冲不进有效统计");
}

#[test]
fn reverse_blocked_when_output_already_sold_and_rolled_out() {
    let conn = db();
    let fx = fixture(&conn);
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();
    let d = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();
    confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-4".into() }).unwrap();

    // 大豆油 1.8 吨已售出并出库（模拟既有销售）：成品罐清零
    conn.execute(
        "INSERT INTO stock_movement (kind, from_warehouse_id, variety_id, weight_01kg,
                business_date, operated_at, operator_id, remark)
         VALUES ('out', ?1, ?2, 18 * (10000 / 10), ?3, ?3, 1, '已售出库')",
        params![fx.b, fx.oil, today()],
    )
    .unwrap();

    let err = reverse(
        &conn,
        &master(),
        &ProcessingReverseInput { id: d.order.id, request_id: "rev-sold".into(), reason: "客户把油提走了才想起来冲单".into() },
    )
    .unwrap_err();
    assert!(err.contains("成品油罐") && err.contains("缺口") && err.contains("先红冲"), "报仓名+缺口+处置指引：{err}");
    // 被拦下时零写入：状态与流水都不动
    assert_eq!(load_row(&conn, d.order.id).unwrap().unwrap().status, "done");
    assert_eq!(load_detail(&conn, d.order.id).unwrap().unwrap().movements.len(), 4);
}

// ------------------------------------------------------------------- 其它纪律

#[test]
fn number_unique_and_no_movement_no_reuse_between_orders() {
    let conn = db();
    let fx = fixture(&conn);
    let d1 = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();
    let d2 = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();
    assert_ne!(d1.order.processing_no, d2.order.processing_no);

    // request_id 跨单复用被拒
    confirm(&conn, &master(), &ProcessingConfirmInput { id: d1.order.id, request_id: "req-x".into() }).unwrap();
    let err = confirm(&conn, &master(), &ProcessingConfirmInput { id: d2.order.id, request_id: "req-x".into() }).unwrap_err();
    assert!(err.contains("另一张"), "跨单复用提示：{err}");
}

#[test]
fn movement_query_exposes_processing_link() {
    let conn = db();
    let fx = fixture(&conn);
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();
    let d = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();
    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-m".into() }).unwrap();

    let page = stock::movements(&conn, &stock::MovementFilters::default()).unwrap();
    let mine: Vec<_> = page.rows.into_iter().filter(|m| m.processing_id == Some(done.order.id)).collect();
    assert_eq!(mine.len(), 4);
    assert!(mine.iter().all(|m| m.processing_no.as_deref() == Some(done.order.processing_no.as_str())));
    assert!(mine.iter().all(|m| m.order_id.is_none() && m.outbound_id.is_none() && m.transfer_id.is_none() && m.count_id.is_none() && m.loss_id.is_none()));
}

#[test]
fn rbac_defaults_match_spec() {
    let conn = db();
    let matrix = rbac::load_matrix(&conn).unwrap();
    for perm in ["processing.manage", "processing.reverse"] {
        assert!(matrix.permissions.iter().any(|p| p.key == perm), "权限目录缺 {perm}");
        assert!(matrix.grants["station_master"].iter().any(|p| p == perm), "站长默认应含 {perm}");
    }
    // 出厂默认：保管员/磅员可制单完工，不能红冲
    let rows: Vec<(String, String, i64)> = {
        let mut stmt = conn
            .prepare("SELECT role, permission, granted FROM role_permission WHERE permission LIKE 'processing.%' ORDER BY role, permission")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    let has = |role: &str, perm: &str| rows.iter().any(|(r, p, g)| r == role && p == perm && *g == 1);
    assert!(has("keeper", "processing.manage") && !has("keeper", "processing.reverse"));
    assert!(has("weigher", "processing.manage") && !has("weigher", "processing.reverse"));
    assert!(has("station_master", "processing.reverse"));
}

// ------------------------------------------------ 评审回归：警示按 仓×品种 聚合（bug#3）

#[test]
fn overdraw_warning_aggregates_same_cell_lines() {
    let conn = db();
    let fx = fixture(&conn);
    // 账面 6 吨，同仓同品种拆两行各领 4 吨：逐行都不超，合计超 2 吨——必须报出来
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(6 * T)).unwrap();
    let mut inp = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    inp.inputs = vec![line(fx.a, fx.dd, 4 * T), line(fx.a, fx.dd, 4 * T)];
    let d = save(&conn, &master(), &inp).unwrap();
    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-agg".into() }).unwrap();
    let warn = done.order.stock_warning.expect("同格多行合计超库存必须警示");
    assert!(warn.contains("超出 2 吨") || warn.contains("超出 2.000 吨"), "按聚合量报缺口：{warn}");
    assert_eq!(warn.matches("账面结存").count(), 1, "同一 仓×品种 只报一句（不是逐行各报）");
}

// ---------------------------------------- 评审加固：confirm 过账前复核档案启用（建议#4）

#[test]
fn confirm_refuses_after_line_master_deactivated() {
    let conn = db();
    let fx = fixture(&conn);
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();
    let d = save(&conn, &master(), &press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue)).unwrap();

    // 草稿放了一天，榨油间被停用
    conn.execute("UPDATE warehouse SET is_active = 0 WHERE id = ?1", params![fx.c]).unwrap();
    let err = confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-dead".into() }).unwrap_err();
    assert!(err.contains("已停用"), "过账拦停用档案并报名：{err}");
    // 拦下即零写入：单据仍是草稿、没有流水
    assert_eq!(load_row(&conn, d.order.id).unwrap().unwrap().status, "draft");
    assert!(load_detail(&conn, d.order.id).unwrap().unwrap().movements.is_empty());
}

// ---------------------------------------- 0072 加工人工费：同项目多价格档

#[test]
fn processing_labor_fee_supports_multiple_price_tiers() {
    let conn = db();
    let fx = fixture(&conn);
    let pid = seed_provider(&conn);
    let item_id: i64 = conn.query_row(
        "SELECT id FROM fee_item WHERE code='processing_labor'", [], |r| r.get(0),
    ).unwrap();
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();

    let mut inp = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    // 同一张加工单混投两档：10 吨 × 18 元/吨 + 5 吨 × 22 元/吨
    inp.inputs = vec![
        tiered_line(fx.a, fx.dd, 10 * T, "tier_18"),
        tiered_line(fx.a, fx.dd, 5 * T, "tier_22"),
    ];
    inp.fee_assignments = Some(vec![FeeCreateAssignment { fee_item_id: item_id, exempt: false, provider_id: Some(pid), ..Default::default() }]);

    let draft = save(&conn, &master(), &inp).unwrap();
    assert_eq!(draft.order.fee_total_fen, 0, "草稿期费用尚未落定");
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM fee_record WHERE doc_kind='processing' AND doc_id=?1 AND status='recorded'",
        params![draft.order.id], |r| r.get(0),
    ).unwrap();
    assert_eq!(n, 2, "两档各出一条费用记录");

    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: draft.order.id, request_id: "req-fee".into() }).unwrap();
    assert_eq!(done.order.fee_total_fen, 18000 + 11000, "180 元 + 110 元 = 290 元");
    let mut amounts: Vec<i64> = done.fee_lines.iter().map(|l| l.amount_fen).collect();
    amounts.sort_unstable();
    assert_eq!(amounts, vec![11000, 18000]);

    let rows: Vec<(i64, i64, i64)> = {
        let mut st = conn.prepare(
            "SELECT weight_01kg, rate_fen, amount_fen FROM fee_record
              WHERE doc_kind='processing' AND doc_id=?1 AND status='recorded' ORDER BY rate_fen",
        ).unwrap();
        st.query_map(params![done.order.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(rows, vec![(10 * T, 1800, 18000), (5 * T, 2200, 11000)]);

    let page = list(&conn, &ProcessingFilters::default()).unwrap();
    assert_eq!(page.total_fee_fen, 29000);
    // 幂等重试不重复计费用
    let again = confirm(&conn, &master(), &ProcessingConfirmInput { id: done.order.id, request_id: "req-fee".into() }).unwrap();
    assert_eq!(again.order.fee_total_fen, 29000);
}

#[test]
fn processing_labor_fee_edit_tier_exempt_and_void() {
    let conn = db();
    let fx = fixture(&conn);
    let pid = seed_provider(&conn);
    let item_id: i64 = conn.query_row("SELECT id FROM fee_item WHERE code='processing_labor'", [], |r| r.get(0)).unwrap();
    let assign = vec![FeeCreateAssignment { fee_item_id: item_id, exempt: false, provider_id: Some(pid), ..Default::default() }];

    let mut inp = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    inp.inputs = vec![tiered_line(fx.a, fx.dd, 10 * T, "tier_18")];
    inp.fee_assignments = Some(assign.clone());
    let d = save(&conn, &master(), &inp).unwrap();

    // 改草稿换价格档：旧档记录作废，新档生效
    inp.id = Some(d.order.id);
    inp.inputs = vec![tiered_line(fx.a, fx.dd, 10 * T, "tier_22")];
    let d = save(&conn, &master(), &inp).unwrap();
    let active: Vec<(i64, String)> = {
        let mut st = conn.prepare(
            "SELECT rate_fen, status FROM fee_record WHERE doc_kind='processing' AND doc_id=?1 ORDER BY id",
        ).unwrap();
        st.query_map(params![d.order.id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(active, vec![(1800, "voided".to_string()), (2200, "recorded".to_string())]);
    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: d.order.id, request_id: "req-edit".into() }).unwrap();
    assert_eq!(done.order.fee_total_fen, 22000);

    // 免收：落 exempt，不产生费用
    let mut demo = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    demo.inputs = vec![tiered_line(fx.a, fx.dd, 8 * T, "tier_18")];
    demo.fee_assignments = Some(vec![FeeCreateAssignment { fee_item_id: item_id, exempt: true, provider_id: None, ..Default::default() }]);
    let ex = save(&conn, &master(), &demo).unwrap();
    let ex_done = confirm(&conn, &master(), &ProcessingConfirmInput { id: ex.order.id, request_id: "req-ex".into() }).unwrap();
    assert_eq!(ex_done.order.fee_total_fen, 0);

    // 作废草稿：费用记录随单据作废
    let mut v = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    v.inputs = vec![tiered_line(fx.a, fx.dd, 3 * T, "tier_18")];
    v.fee_assignments = Some(assign);
    let vd = save(&conn, &master(), &v).unwrap();
    void(&conn, &master(), &ProcessingVoidInput { id: vd.order.id, reason: "投料重量填错需要重开".into() }).unwrap();
    let voided: i64 = conn.query_row(
        "SELECT COUNT(*) FROM fee_record WHERE doc_kind='processing' AND doc_id=?1 AND status='voided'",
        params![vd.order.id], |r| r.get(0),
    ).unwrap();
    assert_eq!(voided, 1);
}

/// 一张加工单可以同时登记多个费用项目：
///   · 加工人工费按投料行选的价格档计（10 吨 × 18 元 = 180 元）；
///   · 装车费这类与档位无关的按吨费用，按本单投入合计整单计一次（10 吨 × 3 元 = 30 元）。
/// 两项各算各的，都落到同一张加工单的费用明细里。
#[test]
fn processing_order_supports_multiple_fee_items() {
    let conn = db();
    let fx = fixture(&conn);
    let pid = seed_provider(&conn);
    let labor_id: i64 = conn.query_row("SELECT id FROM fee_item WHERE code='processing_labor'", [], |r| r.get(0)).unwrap();
    let sid: i64 = conn.query_row("SELECT id FROM station LIMIT 1", [], |r| r.get(0)).unwrap();
    conn.execute(
        "INSERT INTO fee_item (station_id, code, name, doc_scope, calc_unit, default_rate_fen, default_payer,
             required_on_create, required_on_confirm, allow_exempt, enabled, sort_order, created_at, updated_at)
         VALUES (?1,'loading','装车费','processing','ton_net',300,'station',0,0,1,1,5,
             '2026-01-01T00:00:00.000+08:00','2026-01-01T00:00:00.000+08:00')",
        params![sid],
    ).unwrap();
    let loading_id = conn.last_insert_rowid();

    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();
    let mut inp = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    inp.inputs = vec![tiered_line(fx.a, fx.dd, 10 * T, "tier_18")];
    inp.fee_assignments = Some(vec![
        FeeCreateAssignment { fee_item_id: labor_id, exempt: false, provider_id: Some(pid), ..Default::default() },
        FeeCreateAssignment { fee_item_id: loading_id, exempt: false, provider_id: Some(pid), ..Default::default() },
    ]);
    let draft = save(&conn, &master(), &inp).unwrap();
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM fee_record WHERE doc_kind='processing' AND doc_id=?1 AND status='recorded'",
        params![draft.order.id], |r| r.get(0),
    ).unwrap();
    assert_eq!(n, 2, "两个费用项目各出一条记录");

    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: draft.order.id, request_id: "req-multi".into() }).unwrap();
    assert_eq!(done.order.fee_total_fen, 18000 + 3000, "人工费 180 元 + 装车费 30 元 = 210 元");

    let rows: Vec<(String, i64, i64)> = {
        let mut st = conn.prepare(
            "SELECT fee_item_name, weight_01kg, amount_fen FROM fee_record
              WHERE doc_kind='processing' AND doc_id=?1 AND status='recorded' ORDER BY fee_item_name",
        ).unwrap();
        st.query_map(params![done.order.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap().collect::<Result<_, _>>().unwrap()
    };
    assert_eq!(rows, vec![
        ("加工人工费".to_string(), 10 * T, 18000),
        ("装车费".to_string(), 10 * T, 3000),
    ]);

    // 只登记人工费：装车费不留记录，行级档位仍归人工费
    inp.id = Some(done.order.id);
    inp.fee_assignments = Some(vec![FeeCreateAssignment { fee_item_id: labor_id, exempt: false, provider_id: Some(pid), ..Default::default() }]);
    let back = save(&conn, &master(), &inp);
    assert!(back.is_err(), "已完工的单不能再改费用");
}

/// 行级价格档属于本单没登记的费用项目时，要拦下来并说清楚是谁。
#[test]
fn processing_fee_rejects_tier_of_unregistered_item() {
    let conn = db();
    let fx = fixture(&conn);
    let pid = seed_provider(&conn);
    let labor_id: i64 = conn.query_row("SELECT id FROM fee_item WHERE code='processing_labor'", [], |r| r.get(0)).unwrap();
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();

    let mut inp = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    inp.inputs = vec![tiered_line(fx.a, fx.dd, 10 * T, "tier_18")];
    // 不登记任何费用项目，但行里选了加工人工费的档 → 没人认领这档
    inp.fee_assignments = Some(vec![]);
    let err = save(&conn, &master(), &inp).unwrap_err();
    assert!(err.contains("加工人工费"), "应指出是哪个项目没登记：{err}");

    // 登记了就过
    inp.fee_assignments = Some(vec![FeeCreateAssignment { fee_item_id: labor_id, exempt: false, provider_id: Some(pid), ..Default::default() }]);
    assert!(save(&conn, &master(), &inp).is_ok());
}

/// 加工单人工费支持本单授权改单价（与入库/出库同一道闸门）：
/// 只作用「项目×档」一条记录，重存草稿快照不丢，完工按改后单价落定，落定后硬锁。
#[test]
fn processing_labor_fee_allows_authorized_rate_override() {
    let conn = db();
    let fx = fixture(&conn);
    let pid = seed_provider(&conn);
    let item_id: i64 = conn.query_row("SELECT id FROM fee_item WHERE code='processing_labor'", [], |r| r.get(0)).unwrap();
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();

    let mut inp = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    inp.inputs = vec![
        tiered_line(fx.a, fx.dd, 10 * T, "tier_18"),
        tiered_line(fx.a, fx.dd, 5 * T, "tier_22"),
    ];
    inp.fee_assignments = Some(vec![FeeCreateAssignment { fee_item_id: item_id, exempt: false, provider_id: Some(pid), ..Default::default() }]);
    let draft = save(&conn, &master(), &inp).unwrap();

    let rate_of = |fen: i64| -> String {
        conn.query_row(
            "SELECT rate_key FROM fee_record WHERE doc_kind='processing' AND doc_id=?1 AND rate_fen=?2 AND status='recorded'",
            params![draft.order.id, fen], |r| r.get(0),
        ).unwrap()
    };
    let key18 = rate_of(1800);
    let key22 = rate_of(2200);

    let assign = |rate: Option<i64>, reason: Option<&str>, key: Option<&str>| FeeAssignInput {
        doc_kind: "processing".into(), doc_id: draft.order.id, fee_item_id: item_id,
        expected_version: 0, exempt: false, provider_id: Some(pid),
        override_rate_fen: rate, override_reason: reason.map(str::to_string),
        fixed_amount_fen: None, rate_key: key.map(str::to_string), remark: None,
    };

    // 授权改价缺原因 → 拒
    let err = fees::assign(&conn, &master(), assign(Some(2000), None, Some(&key18))).unwrap_err();
    assert!(err.contains("改价原因"), "缺原因要拦：{err}");
    // 缺 rate_key → 拒（同项目多档必须指明改哪条）
    let err = fees::assign(&conn, &master(), assign(Some(2000), Some("班组临时加价"), None)).unwrap_err();
    assert!(err.contains("价格档"), "缺档标识要拦：{err}");

    // 本单改 18 档 → 20 元/吨，只作用这一条
    fees::assign(&conn, &master(), assign(Some(2000), Some("班组临时加价"), Some(&key18))).unwrap();
    let snap: Vec<(String, Option<i64>, Option<String>, Option<String>)> = {
        let mut st = conn.prepare(
            "SELECT rate_key, rate_fen, rate_source, override_reason FROM fee_record
              WHERE doc_kind='processing' AND doc_id=?1 AND status='recorded' ORDER BY rate_key",
        ).unwrap();
        st.query_map(params![draft.order.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap().collect::<Result<_, _>>().unwrap()
    };
    let hit18 = snap.iter().find(|(k, ..)| *k == key18).unwrap();
    assert_eq!((hit18.1, hit18.2.as_deref(), hit18.3.as_deref()), (Some(2000), Some("override"), Some("班组临时加价")));
    let hit22 = snap.iter().find(|(k, ..)| *k == key22).unwrap();
    assert_eq!(hit22.1, Some(2200), "另一档不受影响");
    assert_ne!(hit22.2.as_deref(), Some("override"));

    // 重存草稿：改价快照原样保留
    inp.id = Some(draft.order.id);
    save(&conn, &master(), &inp).unwrap();
    let kept: Option<i64> = conn.query_row(
        "SELECT rate_fen FROM fee_record WHERE doc_kind='processing' AND doc_id=?1 AND rate_key=?2 AND status='recorded'",
        params![draft.order.id, key18], |r| r.get(0),
    ).unwrap();
    assert_eq!(kept, Some(2000), "改档重存不能冲掉本单改价");

    // 完工落定：10 吨 × 20 元 + 5 吨 × 22 元 = 310 元
    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: draft.order.id, request_id: "req-ov".into() }).unwrap();
    assert_eq!(done.order.fee_total_fen, 20000 + 11000);
    let src: Option<String> = conn.query_row(
        "SELECT rate_source FROM fee_record WHERE doc_kind='processing' AND doc_id=?1 AND rate_key=?2",
        params![done.order.id, key18], |r| r.get(0),
    ).unwrap();
    assert_eq!(src.as_deref(), Some("override"), "落定后仍留本单改价痕迹");

    // 落定后再改 → 硬锁拒绝
    let err = fees::assign(&conn, &master(), assign(Some(2500), Some("再来一次"), Some(&key18))).unwrap_err();
    assert!(err.contains("不能"), "完工后不能再改价：{err}");
}

/// 新建/改草稿弹窗直接覆盖人工费单价（随建单请求带 rate_overrides）：
///   建单缺原因 → 拒；带原因建单即落 override；改价后完工按覆盖价落定。
#[test]
fn processing_create_dialog_overrides_labor_rate() {
    let conn = db();
    let fx = fixture(&conn);
    let pid = seed_provider(&conn);
    let item_id: i64 = conn.query_row("SELECT id FROM fee_item WHERE code='processing_labor'", [], |r| r.get(0)).unwrap();
    let rate18: i64 = conn.query_row(
        "SELECT r.id FROM fee_rate r JOIN fee_item i ON i.id=r.fee_item_id WHERE i.code='processing_labor' AND r.tier_code='tier_18' AND r.enabled=1",
        [], |r| r.get(0),
    ).unwrap();
    let key18 = format!("r:{rate18}");
    stock::set_opening(&conn, &master(), fx.a, Some(fx.dd), Some(30 * T)).unwrap();

    let mut inp = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    inp.inputs = vec![
        tiered_line(fx.a, fx.dd, 10 * T, "tier_18"),
        tiered_line(fx.a, fx.dd, 5 * T, "tier_22"),
    ];

    // 缺改价原因：建单被拒（改价须说明）
    inp.fee_assignments = Some(vec![FeeCreateAssignment {
        fee_item_id: item_id, exempt: false, provider_id: Some(pid),
        rate_overrides: vec![FeeRateOverride { rate_key: key18.clone(), rate_fen: 2000 }],
        override_reason: None,
    }]);
    let err = save(&conn, &master(), &inp).unwrap_err();
    assert!(err.contains("改价原因"), "缺原因拦下：{err}");

    // 带原因：建单即落 override（18 档改 20 元/吨，22 档不动）
    inp.fee_assignments = Some(vec![FeeCreateAssignment {
        fee_item_id: item_id, exempt: false, provider_id: Some(pid),
        rate_overrides: vec![FeeRateOverride { rate_key: key18.clone(), rate_fen: 2000 }],
        override_reason: Some("班组临时加价，凭站长口头授权".into()),
    }]);
    let draft = save(&conn, &master(), &inp).unwrap();
    let snap: Vec<(String, Option<i64>, Option<String>)> = {
        let mut st = conn.prepare(
            "SELECT rate_key, rate_fen, rate_source FROM fee_record WHERE doc_kind='processing' AND doc_id=?1 AND status='recorded' ORDER BY rate_key",
        ).unwrap();
        st.query_map(params![draft.order.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap().collect::<Result<_, _>>().unwrap()
    };
    let hit18 = snap.iter().find(|(k, ..)| *k == key18).unwrap();
    assert_eq!((hit18.1, hit18.2.as_deref()), (Some(2000), Some("override")), "建单即带覆盖价");
    let hit22 = snap.iter().find(|(k, ..)| *k != key18).unwrap();
    assert_eq!((hit22.1, hit22.2.as_deref()), (Some(2200), Some("general_rate")), "另一档按规则价");

    // 完工按覆盖价落定：10 吨 × 20 元 + 5 吨 × 22 元 = 310 元
    let done = confirm(&conn, &master(), &ProcessingConfirmInput { id: draft.order.id, request_id: "req-cov".into() }).unwrap();
    assert_eq!(done.order.fee_total_fen, 20000 + 11000);

    // 权限闸门：磅员无 fee.rate_override，建单带改价被拒
    let weigher = AuthProfile { id: 2, username: "w".into(), display_name: "磅员".into(), role: "weigher".into(), must_change_pwd: false };
    let mut p2 = press_input(fx.a, fx.b, fx.c, fx.dd, fx.oil, fx.cake, fx.residue);
    p2.inputs = vec![tiered_line(fx.a, fx.dd, 4 * T, "tier_18")];
    p2.fee_assignments = Some(vec![FeeCreateAssignment {
        fee_item_id: item_id, exempt: false, provider_id: Some(pid),
        rate_overrides: vec![FeeRateOverride { rate_key: key18.clone(), rate_fen: 2000 }],
        override_reason: Some("越权尝试".into()),
    }]);
    let err = save(&conn, &weigher, &p2).unwrap_err();
    assert!(err.contains("授权") || err.contains("权限") || err.contains("无权"), "磅员越权改价被拒：{err}");
}
