//! 库存调拨的行为守卫（docs/design/briefs/库存调拨-开发设计与验收 §3/§5）
//!
//! 守的是接上 SQLite 才会犯、纸面 review 看不出来的错，全部围绕**业务不变式**：
//!  1. 记账形状：一张单两条流水（out 扣 from、in 加 to），数量均正数、和恒为零；
//!     `transfer` 方向不落库（单写一条会漏记调入量，设计稿 §3.1 点名）。
//!  2. 结存联动：available_01kg / balance 矩阵按 MOVE_WH 口径自动吃进调拨，
//!     两仓合计不变；待入账（to_settle）不参与可用量。
//!  3. 超库存硬拦截：调出超过可用量拒绝并报可用数；红冲从调入仓扣回，
//!     已卖出不够冲回时报缺口，禁止部分红冲。
//!  4. 幂等：同 request_id 同内容取回原结果（不重复制单），改内容拒绝。
//!  5. 红冲：done→reversed 原子转换、重复红冲拒、四行可追溯、原业务日期保留、
//!     反向行业务日期取红冲当天。
//!  6. 校验闸门：同仓、停用仓/品种、零/负重量、未来日期、格式坏日期全拒，无写入。
//!  7. RBAC：权限点进目录且出厂默认授权（站长双全、保管员仅建）。
//!
//! 与 outbound_contract 同一套内存库 + 真实迁移（种子：station 01、admin(id=1)、
//! 四个默认品种）。AuthProfile 手工构造，直接调用 pub 服务函数（与生产命令
//! 共用同一实现，权限闸门在命令层 `write_tx`，另由 rbac 断言钉住）。

use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::rbac;
use banghe_lib::stock;
use banghe_lib::stock_transfer::{
    create, list, load_row, reverse, TransferCreateInput, TransferFilters, TransferReverseInput,
};

// --------------------------------------------------------------------- 夹具

fn db() -> Connection {
    in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本")
}

fn actor() -> AuthProfile {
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

fn seed_party(conn: &Connection, name: &str) -> i64 {
    conn.execute(
        "INSERT INTO party (name, party_type, status, created_at, created_by)
         VALUES (?1, 'farmer', 'active', '2026-01-01T00:00:00.000+08:00', 1)",
        params![name],
    )
    .unwrap();
    conn.last_insert_rowid()
}

/// 期初建账（0022 的幂等行），给仓房摆库存最省事的一条路。
fn opening(conn: &Connection, wh: i64, var: i64, weight: i64) {
    stock::set_opening(conn, &actor(), wh, Some(var), Some(weight)).unwrap();
}

fn input(request_id: &str, from: i64, to: i64, var: i64, weight: i64) -> TransferCreateInput {
    TransferCreateInput {
        request_id: request_id.into(),
        business_date: "2026-12-29".into(),
        from_warehouse_id: from,
        to_warehouse_id: to,
        variety_id: var,
        weight_01kg: weight,
        remark: None,
    }
}

fn reverse_input(id: i64, request_id: &str, reason: &str) -> TransferReverseInput {
    TransferReverseInput { transfer_id: id, request_id: request_id.into(), reason: reason.into() }
}

/// 一张单在 stock_movement 里的行数。
fn move_count(conn: &Connection, transfer_id: i64) -> i64 {
    conn.query_row(
        "SELECT COUNT(1) FROM stock_movement WHERE transfer_id = ?1",
        params![transfer_id],
        |r| r.get(0),
    )
    .unwrap()
}

/// 某动作的审计条数。
fn audit_count(conn: &Connection, action: &str, entity_no: &str) -> i64 {
    conn.query_row(
        "SELECT COUNT(1) FROM audit_log WHERE action = ?1 AND entity = 'stock_transfer' AND entity_no = ?2",
        params![action, entity_no],
        |r| r.get(0),
    )
    .unwrap()
}

/// 一张单在 stock_movement 里的行（含 id，按写入顺序）。
fn detail_movements(conn: &Connection, transfer_id: i64) -> Vec<(i64, String, Option<i64>, Option<i64>, i64, String, Option<i64>)> {
    let mut st = conn
        .prepare(
            "SELECT id, kind, from_warehouse_id, to_warehouse_id, weight_01kg, business_date, reversal_of_id
               FROM stock_movement WHERE transfer_id = ?1 ORDER BY id",
        )
        .unwrap();
    st.query_map(params![transfer_id], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<i64>>(2)?,
            r.get::<_, Option<i64>>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, Option<i64>>(6)?,
        ))
    })
    .unwrap()
    .collect::<Result<Vec<_>, _>>()
    .unwrap()
}

// =========================================================== 不变式 1 & 2：记账形状与结存联动

#[test]
fn transfer_writes_two_legs_and_moves_balance_between_warehouses() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000); // 100 吨
    opening(&conn, b, xm, 300_000); // 30 吨

    let detail = create(&conn, &actor(), &input("req-1", a, b, xm, 200_000)).expect("调拨应成功");
    assert_eq!(detail.transfer.status, "done");
    assert!(detail.transfer.transfer_no.len() > 10, "单号应为 站码+年月+流水 的纯数字号面：{}", detail.transfer.transfer_no);

    // 恰好两条流水：out 记 from、in 记 to，另一端留空，数量均正数，变动量之和为零
    assert_eq!(move_count(&conn, detail.transfer.id), 2);
    let legs = detail_movements(&conn, detail.transfer.id);
    assert_eq!(
        (legs[0].1.as_str(), legs[0].2, legs[0].3, legs[0].4),
        ("out", Some(a), None, 200_000),
        "调出腿：out 流水扣 from_warehouse_id"
    );
    assert_eq!(
        (legs[1].1.as_str(), legs[1].2, legs[1].3, legs[1].4),
        ("in", None, Some(b), 200_000),
        "调入腿：in 流水加 to_warehouse_id"
    );
    assert_eq!(legs.iter().map(|l| if l.1 == "in" { l.4 } else { -(l.4 as i64) }).sum::<i64>(), 0);
    assert!(legs[0].6.is_none() && legs[1].6.is_none(), "原始流水 reversal_of_id 留空");
    // 两行业务日期、经办一致（同一 operated_at 由同一事务写入）
    assert_eq!(legs[0].5, legs[1].5);

    // 结存联动：两仓 80/50 吨，全站 130 吨不变
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 800_000);
    assert_eq!(stock::available_01kg(&conn, b, Some(xm)).unwrap(), 500_000);
    let total: i64 = stock::balance(&conn).unwrap().iter().map(|r| r.balance_01kg).sum();
    assert_eq!(total, 1_300_000, "调拨不得改变全站合计");

    // 建档审计一条
    assert_eq!(audit_count(&conn, "stock.transfer.create", &detail.transfer.transfer_no), 1);
}

#[test]
fn transfer_balance_matrix_and_movements_expose_the_doc() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000);

    let detail = create(&conn, &actor(), &input("req-m", a, b, xm, 200_000)).unwrap();

    // balance 矩阵两腿分开给：a 侧 out 200000、b 侧 in 200000
    let rows = stock::balance(&conn).unwrap();
    let ra = rows.iter().find(|r| r.warehouse_id == a).unwrap();
    let rb = rows.iter().find(|r| r.warehouse_id == b).unwrap();
    assert_eq!((ra.in_01kg, ra.out_01kg), (1_000_000, 200_000));
    assert_eq!((rb.in_01kg, rb.out_01kg), (200_000, 0));

    // 库存流水查询（库存台账「流水」页同一份读法）带出调拨单号：调拨行指向同一单，
    // 其余行（期初等）transfer_no 为空
    let page = stock::movements(&conn, &stock::MovementFilters { warehouse_id: Some(a), ..Default::default() }).unwrap();
    let transfer_rows: Vec<_> = page.rows.iter().filter(|m| m.transfer_id.is_some()).collect();
    assert_eq!(transfer_rows.len(), 1, "a 仓应恰有一条调拨流水");
    assert_eq!(transfer_rows[0].transfer_no.as_deref(), Some(detail.transfer.transfer_no.as_str()));
    assert_eq!(transfer_rows[0].kind, "out");

    // 列表：两端仓房任一命中均显示；品种条件同时生效
    for wh in [a, b] {
        let p = list(&conn, &TransferFilters { warehouse_id: Some(wh), ..Default::default() }).unwrap();
        assert_eq!(p.total, 1, "仓房 {wh} 应查到这张单");
    }
    let other = seed_warehouse(&conn, "CW-C", 1);
    let p = list(&conn, &TransferFilters { warehouse_id: Some(other), ..Default::default() }).unwrap();
    assert_eq!(p.total, 0, "无关仓房不命中");
    let p = list(&conn, &TransferFilters { variety_id: Some(xm), ..Default::default() }).unwrap();
    assert_eq!(p.total, 1);
    let p = list(&conn, &TransferFilters { date_from: Some("2027-01-01".into()), ..Default::default() }).unwrap();
    assert_eq!(p.total, 0, "日期范围不命中");
}

// =========================================================== 不变式 3：超库存硬拦截

#[test]
fn overdraw_is_rejected_with_available_figure() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    let farmer = seed_party(&conn, "待入账农户");
    opening(&conn, a, xm, 1_000_000);

    // 待入账 10 吨（to_settle）不参与可用量：调 105 吨必须拒（设计稿 §5 用例 05）
    conn.execute(
        "INSERT INTO weigh_order (order_no, station_id, business_date, status, party_id, variety_id,
                warehouse_id, net_weight_01kg, registered_by, registered_at, created_at, created_by)
         VALUES ('BD-PENDING', (SELECT id FROM station WHERE is_active = 1 ORDER BY id LIMIT 1),
            '2026-12-29', 'to_settle', ?3, ?1, ?2, 100_000, 1,
            '2026-12-29T08:00:00.000+08:00', '2026-12-29T08:00:00.000+08:00', 1)",
        params![xm, a, farmer],
    )
    .unwrap();

    let e = create(&conn, &actor(), &input("req-x", a, b, xm, 1_050_000)).unwrap_err();
    assert!(e.contains("当前可用 100.000 吨"), "要说清可用量：{e}");
    assert!(e.contains("无法调出 105.000 吨"), "要说清想调多少：{e}");
    assert_eq!(move_count(&conn, 1), 0, "被拒不得落流水");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 1_000_000);

    // 0.0001 吨（1 个 0.1kg 单位）能准确移动（设计稿 §5 用例 05 后半）
    let fine = create(&conn, &actor(), &input("req-fine", a, b, xm, 1)).unwrap();
    assert_eq!(fine.transfer.weight_01kg, 1);
    assert_eq!(stock::available_01kg(&conn, b, Some(xm)).unwrap(), 1);
}

// =========================================================== 不变式 4：幂等

#[test]
fn request_id_is_idempotent_and_content_sensitive() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000);

    let first = create(&conn, &actor(), &input("req-dup", a, b, xm, 200_000)).unwrap();
    // 相同标识 + 相同内容：取回原结果，不重复制单（设计稿 §5 用例 07）
    let again = create(&conn, &actor(), &input("req-dup", a, b, xm, 200_000)).unwrap();
    assert_eq!(again.transfer.id, first.transfer.id);
    assert_eq!(move_count(&conn, first.transfer.id), 2, "重试不得再加流水");

    // 相同标识 + 不同内容（改重量）：拒绝
    let e = create(&conn, &actor(), &input("req-dup", a, b, xm, 300_000)).unwrap_err();
    assert!(e.contains("请求标识已用于调拨单"), "实际：{e}");
    assert_eq!(move_count(&conn, first.transfer.id), 2, "被拒不得写库");
}

// =========================================================== 不变式 5：红冲

#[test]
fn reverse_restores_balance_and_appends_symmetric_legs() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000);
    opening(&conn, b, xm, 300_000);
    let created = create(&conn, &actor(), &input("req-r", a, b, xm, 200_000)).unwrap();
    let orig_legs = detail_movements(&conn, created.transfer.id);

    let reversed = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-rv", "重量录错需红冲")).unwrap();
    assert_eq!(reversed.transfer.status, "reversed");
    assert_eq!(reversed.transfer.reverse_reason.as_deref(), Some("重量录错需红冲"));
    assert_eq!(reversed.transfer.reversed_by, Some(1));

    // 四行可追溯：红冲两行逐行指回同仓、相反方向的原流水
    assert_eq!(move_count(&conn, created.transfer.id), 4);
    let legs = detail_movements(&conn, created.transfer.id);
    // C：冲销调入 —— 从 2 号仓扣回，out、指回 B（in 原行）
    assert_eq!((legs[2].1.as_str(), legs[2].2, legs[2].3), ("out", Some(b), None));
    assert_eq!(legs[2].6, Some(orig_legs[1].0), "红冲 out 行指回原 in 行");
    // D：冲销调出 —— 还回 1 号仓，in、指回 A（out 原行）
    assert_eq!((legs[3].1.as_str(), legs[3].2, legs[3].3), ("in", None, Some(a)));
    assert_eq!(legs[3].6, Some(orig_legs[0].0), "红冲 in 行指回原 out 行");

    // 原始流水原样保留、原业务日期不变；反向行业务日期取实际红冲当天
    assert_eq!(legs[0].5, "2026-12-29", "原调出行业务日期不动");
    assert_eq!(legs[1].5, "2026-12-29", "原调入行业务日期不动");

    // 结存复原：100 / 30 吨，四行净变动为零
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 1_000_000);
    assert_eq!(stock::available_01kg(&conn, b, Some(xm)).unwrap(), 300_000);

    assert_eq!(audit_count(&conn, "stock.transfer.reverse", &created.transfer.transfer_no), 1);

    // 再次红冲：拒绝且不新增流水（设计稿 §5 用例 10 后半）
    let e = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-rv2", "再冲一次")).unwrap_err();
    assert!(e.contains("已红冲"), "实际：{e}");
    assert_eq!(move_count(&conn, created.transfer.id), 4);
    // 同一红冲请求标识重试：幂等取回结果
    let retry = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-rv", "重量录错需红冲")).unwrap();
    assert_eq!(retry.transfer.status, "reversed");
    assert_eq!(move_count(&conn, created.transfer.id), 4);
}

/// 红冲的缺口拦截：调入仓已卖出只剩 10 吨时，红冲 20 吨拦下并报缺口 10 吨（设计稿 §2.3）。
#[test]
fn reverse_blocks_when_target_stock_was_sold() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000);
    opening(&conn, b, xm, 300_000);
    let created = create(&conn, &actor(), &input("req-s", a, b, xm, 200_000)).unwrap();

    // 直接模拟"2 号仓已售出"：从 b 仓补一条 out 流水扣 40 吨（销售腿的等价物）
    conn.execute(
        "INSERT INTO stock_movement (kind, from_warehouse_id, variety_id, weight_01kg,
                business_date, operated_at, operator_id, remark)
         VALUES ('out', ?1, ?2, 400_000, '2026-12-29', '2026-12-29T09:00:00.000+08:00', 1, '销售出库')",
        params![b, xm],
    )
    .unwrap();
    assert_eq!(stock::available_01kg(&conn, b, Some(xm)).unwrap(), 100_000); // 10 吨

    let e = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-srv", "要冲回")).unwrap_err();
    assert!(e.contains("当前可用 10.000 吨"), "实际：{e}");
    assert!(e.contains("缺口 10.000 吨"), "要报出缺口：{e}");
    // 原单保持已完成，无半笔红冲
    let cur = load_row(&conn, created.transfer.id).unwrap().unwrap();
    assert_eq!(cur.status, "done");
    assert_eq!(move_count(&conn, created.transfer.id), 2);
}

// =========================================================== 不变式 6：校验闸门

#[test]
fn create_rejects_invalid_input_without_writing() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let off = seed_warehouse(&conn, "CW-OFF", 0);
    let xm = variety(&conn, "XM");
    let dd = variety(&conn, "DD");
    opening(&conn, a, xm, 1_000_000);
    conn.execute("UPDATE grain_variety SET is_active = 0 WHERE id = ?1", params![dd]).unwrap();

    let cases: Vec<(&str, TransferCreateInput)> = vec![
        ("同仓", input("c1", a, a, xm, 100_000)),
        ("停用仓", input("c2", a, off, xm, 100_000)),
        ("停用品种", input("c3", a, b, dd, 100_000)),
        ("零重量", input("c4", a, b, xm, 0)),
        ("负重量", input("c5", a, b, xm, -1)),
        // 用例不能钉死自然日：到 2027 年那天就不再是「未来」。用一个固定远期哨兵，避免跨年时假红。
        ("未来日期", TransferCreateInput { business_date: "2999-12-31".into(), ..input("c6", a, b, xm, 100_000) }),
        ("坏格式", TransferCreateInput { business_date: "2026/12/29".into(), ..input("c7", a, b, xm, 100_000) }),
        ("空请求标识", TransferCreateInput { request_id: "   ".into(), ..input("c8", a, b, xm, 100_000) }),
    ];
    for (name, i) in cases {
        let e = create(&conn, &actor(), &i).unwrap_err();
        assert!(!e.is_empty(), "{name} 必须拒绝");
        let n: i64 = conn.query_row("SELECT COUNT(1) FROM stock_transfer", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 0, "{name} 被拒后不得落单（实际 {n} 行）");
        let m: i64 = conn.query_row("SELECT COUNT(1) FROM stock_movement WHERE transfer_id IS NOT NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(m, 0, "{name} 被拒后不得落流水");
    }
}

// =========================================================== 审计与账同事务（audit_strict）

/// 审计写不上 = 整笔业务没发生：主单、两条流水、库存全部回到操作前（设计稿 §3.3 第 1 条）。
/// 生产走 `write_tx` 的事务；测试用 `unchecked_transaction` 复刻同一形状——服务函数回 Err
/// 时事务对象 drop 即回滚，与命令层行为一致。
#[test]
fn audit_write_failure_rolls_back_the_whole_transfer() {
    let mut conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000);

    // 摘掉审计表让 INSERT 必然失败：宽容口径的 audit() 只往 stderr 喊一声，
    // 调拨走 audit_strict，必须把整笔业务一起拖回滚
    conn.execute("DROP TABLE audit_log", []).unwrap();

    let outcome = {
        let tx = conn.unchecked_transaction().unwrap();
        let r = create(&tx, &actor(), &input("req-audit", a, b, xm, 200_000));
        if r.is_ok() {
            tx.commit().unwrap();
        }
        r
    };
    let e = outcome.unwrap_err();
    assert!(e.contains("审计写入失败"), "实际：{e}");
    let n: i64 = conn.query_row("SELECT COUNT(1) FROM stock_transfer", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0, "审计失败时主单必须回滚");
    let m: i64 = conn
        .query_row("SELECT COUNT(1) FROM stock_movement WHERE transfer_id IS NOT NULL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(m, 0, "审计失败时两条流水必须回滚");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 1_000_000, "库存不得变化");
}

// =========================================================== 红冲完整核对原始流水

/// 原始流水的重量/品种/仓房端别与主单不符时，红冲必须拒绝（账坏了宁可报错让人查）。
#[test]
fn reverse_verifies_original_legs_fully() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000);
    let created = create(&conn, &actor(), &input("req-v", a, b, xm, 200_000)).unwrap();

    // 篡改 1：调出流水重量被改成别的数（历史上有人手工动过账）
    conn.execute(
        "UPDATE stock_movement SET weight_01kg = 100_000 WHERE kind = 'out' AND transfer_id = ?1",
        params![created.transfer.id],
    )
    .unwrap();
    let e = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-v1", "重量不符也要拦")).unwrap_err();
    assert!(e.contains("与主单不符"), "实际：{e}");
    let cur = load_row(&conn, created.transfer.id).unwrap().unwrap();
    assert_eq!(cur.status, "done", "被拒的红冲不得改动单据状态");
    assert_eq!(move_count(&conn, created.transfer.id), 2, "被拒的红冲不得追加流水");

    // 篡改 2：调入流水的 to 端被指到第三个仓（端别错乱）
    conn.execute(
        "UPDATE stock_movement SET weight_01kg = 200_000 WHERE kind = 'out' AND transfer_id = ?1",
        params![created.transfer.id],
    )
    .unwrap();
    let c = seed_warehouse(&conn, "CW-C", 1);
    conn.execute(
        "UPDATE stock_movement SET to_warehouse_id = ?2 WHERE kind = 'in' AND transfer_id = ?1",
        params![created.transfer.id, c],
    )
    .unwrap();
    let e = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-v2", "端别错乱也要拦")).unwrap_err();
    assert!(e.contains("与主单不符"), "实际：{e}");
    assert_eq!(move_count(&conn, created.transfer.id), 2);

    // 篡改 3：原始 in 行缺一条（只剩 out），行数不足直接拦
    conn.execute(
        "UPDATE stock_movement SET to_warehouse_id = ?2 WHERE kind = 'in' AND transfer_id = ?1",
        params![created.transfer.id, b],
    )
    .unwrap();
    conn.execute(
        "UPDATE stock_movement SET variety_id = NULL WHERE kind = 'in' AND transfer_id = ?1",
        params![created.transfer.id],
    )
    .unwrap();
    let e = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-v3", "品种不符也要拦")).unwrap_err();
    assert!(e.contains("与主单不符"), "品种不一致同样要拦：{e}");
}

/// 红冲幂等重试的原因一致性：同请求同原因取回原结果；换原因拒绝。
#[test]
fn reverse_retry_requires_same_reason() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000);
    opening(&conn, b, xm, 300_000);
    let created = create(&conn, &actor(), &input("req-rr", a, b, xm, 200_000)).unwrap();

    let reversed = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-rv", "重量录错需红冲")).unwrap();
    assert_eq!(reversed.transfer.status, "reversed");

    // 同请求同原因：幂等取回，不新增流水
    let retry = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-rv", "重量录错需红冲")).unwrap();
    assert_eq!(retry.transfer.status, "reversed");
    assert_eq!(move_count(&conn, created.transfer.id), 4);

    // 同请求换原因：拒绝（原因属于业务内容）
    let e = reverse(&conn, &actor(), &reverse_input(created.transfer.id, "req-rv", "换了个说法")).unwrap_err();
    assert!(e.contains("原因与已落账的不一致"), "实际：{e}");
    assert_eq!(move_count(&conn, created.transfer.id), 4);
}

// =========================================================== 日期真实日历校验

/// 2025-02-30 这类不存在的日期必须拒（此前只查了形状，日历对不上也放行）。
#[test]
fn create_rejects_impossible_calendar_dates() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 1_000_000);

    for bad in ["2025-02-30", "2026-13-01", "2026-00-10", "2026-1-1", "20260101"] {
        let i = TransferCreateInput { business_date: bad.into(), ..input("d", a, b, xm, 100_000) };
        let e = create(&conn, &actor(), &i).unwrap_err();
        assert!(e.contains("调拨日期无效"), "{bad} 必须拒绝，实际：{e}");
    }
    // 真实存在的过去日期照常通过
    let ok = TransferCreateInput { business_date: "2024-02-29".into(), ..input("d-ok", a, b, xm, 100_000) };
    assert!(create(&conn, &actor(), &ok).is_ok(), "闰年 2 月 29 日是真实日期");
}

// =========================================================== 不变式 7：RBAC 目录与默认授权

#[test]
fn rbac_catalog_and_defaults_cover_transfer_permissions() {
    let conn = db();
    for key in ["stock.transfer.create", "stock.transfer.reverse"] {
        assert!(rbac::is_known_permission(key), "{key} 必须进权限目录");
    }
    let master_create: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM role_permission WHERE role='station_master' AND permission='stock.transfer.create' AND granted=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let master_reverse: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM role_permission WHERE role='station_master' AND permission='stock.transfer.reverse' AND granted=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let keeper_create: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM role_permission WHERE role='keeper' AND permission='stock.transfer.create' AND granted=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let keeper_reverse: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM role_permission WHERE role='keeper' AND permission='stock.transfer.reverse' AND granted=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!((master_create, master_reverse), (1, 1), "站长默认双全");
    assert_eq!((keeper_create, keeper_reverse), (1, 0), "保管员默认只可调拨、不可红冲");
}
