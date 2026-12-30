//! 损耗管理的行为守卫（docs/design/briefs/库存调拨-开发设计与验收 §7/§8/§9 S/R）
//!
//!  1. 成功形状（§7.1）：一张损耗单 + 一条出仓流水 + 一条审计；无销售额、无资金侧变动。
//!     `before_after` 由服务端重算差值——**不接受前端算好的损耗量**（§8.1）。
//!  2. 校验闸门（S03）：前重 0 / 前重超库存 / 后重 ≥ 前重 / 直接损耗超库存 / 结存零负、
//!     全部损耗未二次确认、`other` 缺说明、水分越界或落错类型、未来日期，全拒且无写入。
//!     0.0001 吨（1 个 0.1kg 单位）可准确扣减。
//!  3. 版本闸口与幂等：与盘点同一条纪律（§8.1 沿用调拨的确认即生效/幂等重试）。
//!  4. 红冲（R01/R02）：一条 in 回仓指回原行；后续有效盘点挡红冲并报单号；重复拒。
//!  5. 列表按全筛选范围汇总有效损耗量，排除已红冲（§7.1 末段）。
//!  6. RBAC 默认授权。

use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::rbac;
use banghe_lib::stock;
use banghe_lib::stock_count::{create as count_create, reverse as count_reverse, CountCreateInput, CountReverseInput};
use banghe_lib::stock_loss::{
    create, list, load_row, reverse, LossCreateInput, LossFilters, LossReverseInput,
};
use banghe_lib::stock_transfer::{create as transfer_create, TransferCreateInput};

const T: i64 = 10_000;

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

fn seed_warehouse(conn: &Connection, code: &str, active: i64) -> i64 {
    conn.execute(
        "INSERT INTO warehouse (code, name, kind, is_active, created_at)
         VALUES (?1, ?1, 'house', ?2, '2026-01-01T00:00:00.000+08:00')",
        params![code, active],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn variety(conn: &Connection, code: &str) -> i64 {
    conn.query_row("SELECT id FROM grain_variety WHERE code = ?1", params![code], |r| r.get(0))
        .unwrap()
}

fn opening(conn: &Connection, wh: i64, var: i64, weight: i64) {
    stock::set_opening(conn, &master(), wh, Some(var), Some(weight)).unwrap();
}

fn rev(conn: &Connection, wh: i64, var: i64) -> String {
    stock::snapshot(conn, wh, var).unwrap().revision
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn base_input(request_id: &str, wh: i64, var: i64, r: &str) -> LossCreateInput {
    LossCreateInput {
        request_id: request_id.into(),
        business_date: today(),
        warehouse_id: wh,
        variety_id: var,
        revision: r.into(),
        loss_type: "drying".into(),
        calc_mode: "before_after".into(),
        before_weight_01kg: Some(40 * T),
        after_weight_01kg: Some(38 * T),
        loss_01kg: None,
        moisture_before: None,
        moisture_after: None,
        remark: None,
        confirm_full: false,
    }
}

fn direct_input(request_id: &str, wh: i64, var: i64, r: &str, loss: i64, loss_type: &str, remark: Option<&str>) -> LossCreateInput {
    LossCreateInput {
        request_id: request_id.into(),
        business_date: today(),
        warehouse_id: wh,
        variety_id: var,
        revision: r.into(),
        loss_type: loss_type.into(),
        calc_mode: "direct".into(),
        before_weight_01kg: None,
        after_weight_01kg: None,
        loss_01kg: Some(loss),
        moisture_before: None,
        moisture_after: None,
        remark: remark.map(str::to_string),
        confirm_full: false,
    }
}

fn loss_moves(conn: &Connection, loss_id: i64) -> Vec<(i64, String, i64, Option<i64>)> {
    let mut st = conn
        .prepare("SELECT id, kind, weight_01kg, reversal_of_id FROM stock_movement WHERE loss_id = ?1 ORDER BY id")
        .unwrap();
    st.query_map(params![loss_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

fn docs(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(1) FROM stock_loss", [], |r| r.get(0)).unwrap()
}

// =========================================================== 成功形状

#[test]
fn before_after_loses_exactly_the_difference_once() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    // S01：烘干 40→38、录前后水分——损耗 2 吨、库存 98 吨、只一条出仓流水
    let mut i = base_input("s1", a, xm, &rev(&conn, a, xm));
    i.moisture_before = Some(18.5);
    i.moisture_after = Some(14.0);
    i.remark = Some("第一批玉米烘干，批次 A01".into());
    let d = create(&conn, &master(), &i).expect("烘干损耗应成功");
    assert_eq!(d.loss.loss_01kg, 2 * T, "损耗量由服务端按前重−后重算出");
    assert_eq!(d.loss.balance_before_01kg, 100 * T);
    assert_eq!(d.loss.balance_after_01kg, 98 * T);
    assert_eq!(d.loss.moisture_before, Some(18.5), "水分只作追溯照记");
    let legs = loss_moves(&conn, d.loss.id);
    assert_eq!(legs.len(), 1);
    assert_eq!((legs[0].1.as_str(), legs[0].2), ("out", 2 * T));
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 98 * T);
    // 不产生销售额与资金侧（§7.1）：结算/付款/出库表零变动
    for t in ["settlement", "payment_record", "outbound_order"] {
        let n: i64 = conn.query_row(&format!("SELECT COUNT(1) FROM {t}"), [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "损耗不得碰资金侧的 {t}");
    }
    let audits: i64 = conn
        .query_row("SELECT COUNT(1) FROM audit_log WHERE action='stock.loss.create' AND entity='stock_loss'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(audits, 1);
    assert!(d.loss.loss_no.len() > 10);

    // 红冲（R01）：一条 in 回仓指回原行，统计口径排除已红冲
    let r = reverse(
        &conn,
        &master(),
        &LossReverseInput { loss_id: d.loss.id, request_id: "s1r".into(), reason: "复秤发现水分扣重".into() },
    )
    .unwrap();
    assert_eq!(r.loss.status, "reversed");
    let legs = loss_moves(&conn, d.loss.id);
    assert_eq!(legs.len(), 2);
    assert_eq!((legs[1].1.as_str(), legs[1].2), ("in", 2 * T));
    assert_eq!(legs[1].3, Some(legs[0].0));
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 100 * T);
    let page = list(&conn, &LossFilters::default()).unwrap();
    assert_eq!((page.total, page.loss_sum_01kg), (1, 0), "红冲单保留但不计入有效汇总");
}

#[test]
fn direct_mode_records_known_loss_without_rates_or_fund_effects() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    // S02：直接登记自然损耗 2 吨；前后重量留空（损耗率由界面按「—」处理）
    let d = create(&conn, &master(), &direct_input("s2", a, xm, &rev(&conn, a, xm), 2 * T, "natural", None)).unwrap();
    assert_eq!((d.loss.before_weight_01kg, d.loss.after_weight_01kg), (None, None));
    assert_eq!(d.loss.loss_01kg, 2 * T);
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 98 * T);
    assert_eq!(loss_moves(&conn, d.loss.id).len(), 1);

    // S03 中段：0.0001 吨（1 个 0.1kg 单位）直接登记可准确扣减
    let d2 = create(&conn, &master(), &direct_input("s2f", a, xm, &rev(&conn, a, xm), 1, "natural", None)).unwrap();
    assert_eq!(d2.loss.loss_01kg, 1);
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 98 * T - 1);
}

// =========================================================== 校验闸门

#[test]
fn validation_gates_reject_without_writing() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let off = seed_warehouse(&conn, "CW-OFF", 0);
    let xm = variety(&conn, "XM");
    let dd = variety(&conn, "DD");
    opening(&conn, a, xm, 100 * T);
    conn.execute("UPDATE grain_variety SET is_active = 0 WHERE id = ?1", params![dd]).unwrap();
    let r = rev(&conn, a, xm);

    let cases: Vec<(&str, LossCreateInput)> = vec![
        ("前重为 0", LossCreateInput { before_weight_01kg: Some(0), ..base_input("g1", a, xm, &r) }),
        ("前重缺后重", LossCreateInput { after_weight_01kg: None, ..base_input("g2", a, xm, &r) }),
        ("前重超库存", LossCreateInput { before_weight_01kg: Some(101 * T), after_weight_01kg: Some(100 * T), ..base_input("g3", a, xm, &r) }),
        ("后重≥前重", LossCreateInput { after_weight_01kg: Some(40 * T), ..base_input("g4", a, xm, &r) }),
        ("直接损耗超库存", direct_input("g5", a, xm, &r, 101 * T, "natural", None)),
        ("直接损耗为 0", direct_input("g6", a, xm, &r, 0, "natural", None)),
        ("停用仓房", base_input("g7", off, xm, &r)),
        ("停用品种", base_input("g8", a, dd, &r)),
        ("未来日期", LossCreateInput { business_date: "2099-01-01".into(), ..base_input("g9", a, xm, &r) }),
        ("坏日期格式", LossCreateInput { business_date: "2026/12/29".into(), ..base_input("g10", a, xm, &r) }),
        ("空请求标识", base_input("  ", a, xm, &r)),
        ("类型越界", LossCreateInput { loss_type: "roasting".into(), ..base_input("g11", a, xm, &r) }),
        ("其他缺说明", direct_input("g12", a, xm, &r, 2 * T, "other", None)),
        ("非烘干录水分", LossCreateInput { loss_type: "screening".into(), moisture_before: Some(15.0), ..base_input("g13", a, xm, &r) }),
        ("水分越界", LossCreateInput { moisture_before: Some(101.0), ..base_input("g14", a, xm, &r) }),
        ("空白版本", base_input("g15", a, xm, "")),
    ];
    for (name, i) in cases {
        let e = create(&conn, &master(), &i).unwrap_err();
        assert!(!e.is_empty(), "{name} 必须拒绝");
    }
    assert_eq!(docs(&conn), 0, "被拒不得落单");
    assert_eq!(conn.query_row("SELECT COUNT(1) FROM stock_movement WHERE loss_id IS NOT NULL", [], |r| r.get::<_, i64>(0)).unwrap(), 0);

    // 全部损耗（= 可用量）必须带 confirm_full（§7.1 / S03 末段）
    let e = create(&conn, &master(), &direct_input("full1", a, xm, &r, 100 * T, "natural", None)).unwrap_err();
    assert!(e.contains("确认全部损耗"), "实际：{e}");
    let ok = create(
        &conn,
        &master(),
        &LossCreateInput { confirm_full: true, ..direct_input("full2", a, xm, &r, 100 * T, "natural", None) },
    )
    .unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 0);

    // 结存归零后再报损：拒（零库存禁止报损）
    let e = create(&conn, &master(), &direct_input("zero", a, xm, &rev(&conn, a, xm), T, "natural", None)).unwrap_err();
    assert!(e.contains("没有已入账库存") || e.contains("当前可用 0"), "实际：{e}");
    let _ = ok;
}

#[test]
fn stale_revision_and_idempotency_follow_transfer_discipline() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    let stale = rev(&conn, a, xm);
    // 别人先调走 20 吨（确认时服务端复核可用量与版本）
    transfer_create(
        &conn,
        &master(),
        &TransferCreateInput {
            request_id: "mv".into(),
            business_date: today(),
            from_warehouse_id: a,
            to_warehouse_id: b,
            variety_id: xm,
            weight_01kg: 20 * T,
            remark: None,
        },
    )
    .unwrap();
    let e = create(&conn, &master(), &base_input("st", a, xm, &stale)).unwrap_err();
    assert!(e.contains("自取数后已变化"), "实际：{e}");

    // 幂等：同标识同内容取回原单；改内容拒（R03）
    let fresh = rev(&conn, a, xm);
    let first = create(&conn, &master(), &base_input("dup", a, xm, &fresh)).unwrap();
    let again = create(&conn, &master(), &base_input("dup", a, xm, &fresh)).unwrap();
    assert_eq!(again.loss.id, first.loss.id);
    assert_eq!(loss_moves(&conn, first.loss.id).len(), 1, "重试不重复扣减");
    let e = create(&conn, &master(), &LossCreateInput { after_weight_01kg: Some(37 * T), ..base_input("dup", a, xm, &fresh) })
        .unwrap_err();
    assert!(e.contains("请求标识已用于损耗单"), "实际：{e}");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 78 * T);
}

// =========================================================== 红冲与 §7.2 防线

#[test]
fn reverse_blocks_when_a_later_valid_count_exists_and_rejects_double() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    let d = create(&conn, &master(), &base_input("r1", a, xm, &rev(&conn, a, xm))).unwrap();
    // 之后又盘过一次（有效盘点）——冲回这次损耗会拆掉盘点的账，R02 拦住并报单号
    let c = count_create(
        &conn,
        &master(),
        &CountCreateInput {
            request_id: "rc".into(),
            warehouse_id: a,
            variety_id: xm,
            revision: rev(&conn, a, xm),
            counted_01kg: 96 * T,
            diff_reason: Some("鼠害".into()),
            remark: None,
            pending_excluded: false,
        },
    )
    .unwrap();
    let e = reverse(
        &conn,
        &master(),
        &LossReverseInput { loss_id: d.loss.id, request_id: "rr".into(), reason: "想冲损耗".into() },
    )
    .unwrap_err();
    assert!(e.contains("有效盘点单"), "实际：{e}");
    assert!(e.contains(&c.count.count_no), "要报出盘点单号：{e}");
    assert_eq!(load_row(&conn, d.loss.id).unwrap().unwrap().status, "done");

    // 先撤盘点再撤损耗（§7.2 按时间倒序处理）
    count_reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: c.count.id, request_id: "rcr".into(), reason: "顺序重来".into() },
    )
    .unwrap();
    let back = reverse(
        &conn,
        &master(),
        &LossReverseInput { loss_id: d.loss.id, request_id: "rr2".into(), reason: "重分类为盘亏".into() },
    )
    .unwrap();
    assert_eq!(back.loss.status, "reversed");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 100 * T, "回仓后账面复原");
    let e = reverse(
        &conn,
        &master(),
        &LossReverseInput { loss_id: d.loss.id, request_id: "rr3".into(), reason: "再冲".into() },
    )
    .unwrap_err();
    assert!(e.contains("已红冲"), "实际：{e}");

    // 空原因拒
    let d2 = create(&conn, &master(), &base_input("r2", a, xm, &rev(&conn, a, xm))).unwrap();
    let e = reverse(
        &conn,
        &master(),
        &LossReverseInput { loss_id: d2.loss.id, request_id: "r2x".into(), reason: "   ".into() },
    )
    .unwrap_err();
    assert!(e.contains("红冲原因"), "实际：{e}");
}

#[test]
fn movement_query_carries_loss_doc_and_type() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let d = create(&conn, &master(), &base_input("mq", a, xm, &rev(&conn, a, xm))).unwrap();

    let page = stock::movements(&conn, &stock::MovementFilters { warehouse_id: Some(a), ..Default::default() })
        .unwrap();
    let rows: Vec<_> = page.rows.iter().filter(|m| m.loss_id.is_some()).collect();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].loss_no.as_deref(), Some(d.loss.loss_no.as_str()));
    assert_eq!(rows[0].kind, "out", "损耗走真方向 out，不写预留的 loss");
    assert_eq!(rows[0].remark.as_deref().unwrap(), &format!("库存损耗 {}：烘干损耗", d.loss.loss_no));
    assert!(rows[0].transfer_no.is_none() && rows[0].count_no.is_none());
}

// =========================================================== 复查加固项

/// 审计写不上 = 整笔损耗没发生（复查 P1）：主单、出仓流水、库存全部回滚；红冲同理。
#[test]
fn audit_write_failure_rolls_back_loss_creation_and_reversal() {
    let mut conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    conn.execute("DROP TABLE audit_log", []).unwrap();
    let outcome = {
        let tx = conn.unchecked_transaction().unwrap();
        let r = create(&tx, &master(), &base_input("la1", a, xm, &rev(&tx, a, xm)));
        if r.is_ok() {
            tx.commit().unwrap();
        }
        r
    };
    let e = outcome.unwrap_err();
    assert!(e.contains("审计写入失败"), "实际：{e}");
    assert_eq!(docs(&conn), 0, "审计失败时损耗单必须回滚");
    assert_eq!(conn.query_row("SELECT COUNT(1) FROM stock_movement WHERE loss_id IS NOT NULL", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 100 * T, "库存不得变化");
}

#[test]
fn audit_write_failure_rolls_back_loss_reversal() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let d = create(&conn, &master(), &base_input("la2", a, xm, &rev(&conn, a, xm))).unwrap();

    let mut conn = conn;
    conn.execute("DROP TABLE audit_log", []).unwrap();
    let outcome = {
        let tx = conn.unchecked_transaction().unwrap();
        let r = reverse(&tx, &master(), &LossReverseInput { loss_id: d.loss.id, request_id: "la2r".into(), reason: "要撤".into() });
        if r.is_ok() {
            tx.commit().unwrap();
        }
        r
    };
    let e = outcome.unwrap_err();
    assert!(e.contains("审计写入失败"), "实际：{e}");
    assert_eq!(load_row(&conn, d.loss.id).unwrap().unwrap().status, "done", "红冲状态必须回滚");
    assert_eq!(loss_moves(&conn, d.loss.id).len(), 1, "红冲流水必须回滚");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 98 * T);
}

/// 同标识改直接损耗量必须拒绝（复查 §2 实测：原来 2 吨改 3 吨被当成同内容取回原单）。
#[test]
fn direct_loss_amount_is_part_of_idempotent_content() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let r = rev(&conn, a, xm);
    let first = create(&conn, &master(), &direct_input("dl1", a, xm, &r, 2 * T, "natural", None)).unwrap();
    let e = create(&conn, &master(), &direct_input("dl1", a, xm, &r, 3 * T, "natural", None)).unwrap_err();
    assert!(e.contains("请求标识已用于损耗单"), "实际：{e}");
    assert_eq!(first.loss.loss_01kg, 2 * T);
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 98 * T, "被拒不得再扣");
}

/// 真实日历校验（复查 §6）：2025-02-30 这类不存在的日期不能入账；闰日可以补录。
#[test]
fn rejects_impossible_calendar_dates() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let r = rev(&conn, a, xm);
    for bad in ["2025-02-30", "2026-13-01", "2026-00-10", "2026-1-1", "20260101"] {
        let i = LossCreateInput { business_date: bad.into(), ..base_input("cd", a, xm, &r) };
        let e = create(&conn, &master(), &i).unwrap_err();
        assert!(e.contains("业务日期无效"), "{bad} 必须拒绝，实际：{e}");
    }
    let ok = LossCreateInput { business_date: "2024-02-29".into(), ..base_input("cd-ok", a, xm, &r) };
    assert!(create(&conn, &master(), &ok).is_ok(), "闰年 2 月 29 是真实日期，允许补录");
}

/// 红冲幂等重试换原因拒绝 + 原始流水篡改拒绝（复查 §2/§5）。
#[test]
fn reverse_requires_same_reason_and_intact_leg() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let d = create(&conn, &master(), &base_input("rx1", a, xm, &rev(&conn, a, xm))).unwrap();

    // 篡改原 out 行的重量 → 红冲拒（冲回量按主单算，会留下未抵消差额）
    conn.execute("UPDATE stock_movement SET weight_01kg = 15000 WHERE loss_id = ?1", params![d.loss.id]).unwrap();
    let e = reverse(&conn, &master(), &LossReverseInput { loss_id: d.loss.id, request_id: "rx1r".into(), reason: "先试篡改".into() }).unwrap_err();
    assert!(e.contains("与主单不符"), "实际：{e}");
    conn.execute("UPDATE stock_movement SET weight_01kg = 20000 WHERE loss_id = ?1", params![d.loss.id]).unwrap();

    reverse(&conn, &master(), &LossReverseInput { loss_id: d.loss.id, request_id: "rx1rv".into(), reason: "重分类".into() }).unwrap();
    let e = reverse(&conn, &master(), &LossReverseInput { loss_id: d.loss.id, request_id: "rx1rv".into(), reason: "换个说法".into() }).unwrap_err();
    assert!(e.contains("原因与已落账的不一致"), "实际：{e}");
}

/// 同毫秒先损耗后盘点、盘点 id 更小（跨表 id 不可比）——保守拦截（复查 §5 的验收构造）。
#[test]
fn same_millisecond_count_blocks_loss_reversal() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let d = create(&conn, &master(), &base_input("mm", a, xm, &rev(&conn, a, xm))).unwrap();
    let c = count_create(
        &conn,
        &master(),
        &CountCreateInput {
            request_id: "mmc".into(),
            warehouse_id: a,
            variety_id: xm,
            revision: rev(&conn, a, xm),
            counted_01kg: 96 * T,
            diff_reason: Some("鼠害".into()),
            remark: None,
            pending_excluded: false,
        },
    )
    .unwrap();

    // 压成同一时刻，并构造「盘点 id 更小」：两表自增互不可比（都是 1 起步），
    // 先把损耗单整行挪到大 id（defer 外键，父行与流水同事务改号）——
    // 旧实现（同刻比 id）会漏拦，>= 才拦得住
    let fixed = "2026-12-29T10:00:00.000+08:00";
    {
        let tx = conn.unchecked_transaction().unwrap();
        tx.execute_batch("PRAGMA defer_foreign_keys=ON;").unwrap();
        tx.execute("UPDATE stock_loss SET id = 99, operated_at = ?2 WHERE id = ?1", params![d.loss.id, fixed]).unwrap();
        tx.execute("UPDATE stock_movement SET loss_id = 99 WHERE loss_id = ?1", params![d.loss.id]).unwrap();
        tx.execute("UPDATE stock_count SET operated_at = ?2 WHERE id = ?1", params![c.count.id, fixed]).unwrap();
        tx.commit().unwrap();
    }
    let cid: i64 = conn.query_row("SELECT id FROM stock_count WHERE id = ?1", params![c.count.id], |r| r.get(0)).unwrap();
    let lid: i64 = conn.query_row("SELECT id FROM stock_loss WHERE id = 99", [], |r| r.get(0)).unwrap();
    assert!(cid < lid, "本用例前提：盘点 id 小于损耗 id（实际 {cid} vs {lid}）");
    let e = reverse(&conn, &master(), &LossReverseInput { loss_id: lid, request_id: "mmr".into(), reason: "同毫秒也要拦".into() }).unwrap_err();
    assert!(e.contains("有效盘点单"), "实际：{e}");
    assert_eq!(load_row(&conn, lid).unwrap().unwrap().status, "done");
}

/// 服务端按损耗量精确过滤（同日同量查重的新口径，复查 §6）。
#[test]
fn list_filters_by_exact_loss_weight() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let r = rev(&conn, a, xm);
    create(&conn, &master(), &direct_input("fl2", a, xm, &r, 2 * T, "natural", None)).unwrap();
    create(&conn, &master(), &direct_input("fl3", a, xm, &rev(&conn, a, xm), 3 * T, "natural", None)).unwrap();
    let page = list(&conn, &LossFilters { loss_01kg: Some(2 * T), ..Default::default() }).unwrap();
    assert_eq!((page.total, page.loss_sum_01kg), (1, 2 * T));
}

/// 复查 §6.5：前后重量模式下「作业后重量 = 0」（整炉烧光/全部失水）后端必须放行——
/// 前端曾沿用只认正数的解析函数误拦。损耗量＝前重，仍受全部损耗二次确认闸。
#[test]
fn zero_after_weight_is_legal_and_still_guarded_by_full_loss_ack() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-Z", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 40 * T);

    // 负的后重照旧拒
    let mut neg = base_input("z0n", a, xm, &rev(&conn, a, xm));
    neg.before_weight_01kg = Some(10 * T);
    neg.after_weight_01kg = Some(-1);
    let e = create(&conn, &master(), &neg).unwrap_err();
    assert!(e.contains("不能为负"), "实际：{e}");

    // 40 吨作业后剩 0 吨：合法，但等于扣光全部库存 → 必须先过「确认全部损耗」
    let mut i = base_input("z0a", a, xm, &rev(&conn, a, xm));
    i.after_weight_01kg = Some(0);
    let e = create(&conn, &master(), &i).unwrap_err();
    assert!(e.contains("确认全部损耗"), "实际：{e}");
    i.confirm_full = true;
    let d = create(&conn, &master(), &i).expect("作业后重量 0 不得被服务端拒绝");
    assert_eq!(d.loss.loss_01kg, 40 * T);
    assert_eq!(d.loss.after_weight_01kg, Some(0), "后重为零要如实落单，不得存成 NULL");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 0);
}

#[test]
fn rbac_catalog_and_defaults_cover_loss_permissions() {
    let conn = db();
    for key in ["stock.loss.create", "stock.loss.reverse"] {
        assert!(rbac::is_known_permission(key), "{key} 必须进权限目录");
    }
    let q = |role: &str, perm: &str| -> i64 {
        conn.query_row(
            "SELECT COUNT(1) FROM role_permission WHERE role = ?1 AND permission = ?2 AND granted = 1",
            params![role, perm],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!((q("station_master", "stock.loss.create"), q("station_master", "stock.loss.reverse")), (1, 1));
    assert_eq!((q("keeper", "stock.loss.create"), q("keeper", "stock.loss.reverse")), (1, 0));
}
