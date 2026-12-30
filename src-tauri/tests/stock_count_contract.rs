//! 库存盘点的行为守卫（docs/design/briefs/库存调拨-开发设计与验收 §6/§8/§9 P/R）
//!
//! 只测接上 SQLite 才会犯、纸面 review 看不出来的业务不变式：
//!  1. 只记差额：盘盈 in、盘亏 out、账平零条流水但留单留审计（§6.2）。
//!  2. 版本闸口：旧弹窗（旧 revision）拿旧账面提交必拒，先调走再调回也拦得住（P06）；
//!     账平确认也更新版本，堵住两张同时打开的盘点单先后过账（P07）。
//!  3. 待入账闸门：有待入账未勾选排除时拒（P05）；排除后按账面口径核对。
//!  4. 校验：实盘负数拒、空请求拒、有差异不填原因拒、零与空分开（P03）。
//!  5. 负账面＝异常账：保管员拦下、站长带核查说明放行（P04）。
//!  6. 幂等：同 request_id 同内容取回原单，改内容拒（R03）。
//!  7. 红冲：盘盈冲回扣本仓（缺口报数）、盘亏冲回入仓、账平只翻状态；
//!     后续有效盘点挡红冲并报单号（R02）；重复红冲拒（R01）。
//!  8. 流水混挂防线：count_id 行不得再挂磅单/出库/调拨/期初来源（§8.2）。
//!  9. RBAC：权限点进目录、出厂默认站长双全、保管员仅建。
//!
//! 夹具与 stock_transfer_contract 同一套：内存库 + 真实迁移，AuthProfile 手工构造，
//! 直接调用 pub 服务函数（权限闸门在命令层 write_tx，由 §9 断言另行钉住）。

use chrono::Local;
use rusqlite::{params, Connection};

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::rbac;
use banghe_lib::stock;
use banghe_lib::stock_count::{
    create, list, load_row, reverse, CountCreateInput, CountFilters, CountReverseInput,
};
use banghe_lib::stock_transfer::{create as transfer_create, TransferCreateInput};

// --------------------------------------------------------------------- 夹具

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

fn keeper(conn: &Connection) -> AuthProfile {
    // operator_id 是外键，测试里真落一个保管员账号
    conn.execute(
        "INSERT OR IGNORE INTO user_account (id, username, display_name, password_hash, role, created_at)
         VALUES (2, 'keeper01', '保管员', 'hash', 'keeper', '2026-01-01T00:00:00.000+08:00')",
        [],
    )
    .unwrap();
    AuthProfile {
        id: 2,
        username: "keeper01".into(),
        display_name: "保管员".into(),
        role: "keeper".into(),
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

fn opening(conn: &Connection, wh: i64, var: i64, weight: i64) {
    stock::set_opening(conn, &master(), wh, Some(var), Some(weight)).unwrap();
}

/// 100 吨 = 1_000_000 个 0.1kg 单位。
const T: i64 = 10_000;

/// 取当前库存版本——弹窗打开时的 `stock_snapshot` 等价物。
fn revision(conn: &Connection, wh: i64, var: i64) -> String {
    stock::snapshot(conn, wh, var).unwrap().revision
}

fn count_input(request_id: &str, wh: i64, var: i64, rev: &str, counted: i64, reason: Option<&str>) -> CountCreateInput {
    CountCreateInput {
        request_id: request_id.into(),
        warehouse_id: wh,
        variety_id: var,
        revision: rev.into(),
        counted_01kg: counted,
        diff_reason: reason.map(str::to_string),
        remark: None,
        pending_excluded: false,
    }
}

fn count_moves(conn: &Connection, count_id: i64) -> Vec<(i64, String, i64, Option<i64>)> {
    let mut st = conn
        .prepare("SELECT id, kind, weight_01kg, reversal_of_id FROM stock_movement WHERE count_id = ?1 ORDER BY id")
        .unwrap();
    st.query_map(params![count_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

fn audit_count(conn: &Connection, action: &str, entity_no: &str) -> i64 {
    conn.query_row(
        "SELECT COUNT(1) FROM audit_log WHERE action = ?1 AND entity = 'stock_count' AND entity_no = ?2",
        params![action, entity_no],
        |r| r.get(0),
    )
    .unwrap()
}

// =========================================================== 不变式 1：只记差额

#[test]
fn gain_and_loss_post_only_the_difference_and_flat_leaves_no_movement() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    // 盘盈 2 吨 → 一条 in 流水（§6.2 表第一行）
    let gain = create(&conn, &master(), &count_input("g1", a, xm, &revision(&conn, a, xm), 102 * T, Some("复秤确认")))
        .expect("盘盈应成功");
    assert_eq!(gain.count.status, "done");
    assert_eq!(gain.count.diff_01kg, 2 * T);
    assert_eq!(gain.count.book_01kg, 100 * T, "账面快照必须落在单上");
    assert_eq!(count_moves(&conn, gain.count.id), vec![(gain.movements[0].id, "in".into(), 2 * T, None)]);
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 102 * T);
    assert_eq!(audit_count(&conn, "stock.count.create", &gain.count.count_no), 1);
    assert!(gain.count.count_no.len() > 10, "单号应为纯数字号面：{}", gain.count.count_no);

    // 盘亏 4 吨 → 一条 out 流水
    let loss = create(&conn, &master(), &count_input("l1", a, xm, &revision(&conn, a, xm), 98 * T, Some("先按实盘调账损耗另单")))
        .expect("盘亏应成功");
    assert_eq!(loss.count.diff_01kg, -4 * T);
    let legs = count_moves(&conn, loss.count.id);
    assert_eq!(legs.len(), 1);
    assert_eq!((legs[0].1.as_str(), legs[0].2), ("out", 4 * T));
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 98 * T);

    // 账平 → 零条流水，但盘点单与审计照常留下（P02）
    let flat = create(&conn, &master(), &count_input("f1", a, xm, &revision(&conn, a, xm), 98 * T, None))
        .expect("账平盘点应成功");
    assert_eq!(flat.count.diff_01kg, 0);
    assert!(flat.movements.is_empty(), "账平不得产生流水");
    assert_eq!(audit_count(&conn, "stock.count.create", &flat.count.count_no), 1);

    // 盘点不改别的品种（P02 尾）
    let dd = variety(&conn, "DD");
    assert_eq!(stock::available_01kg(&conn, a, Some(dd)).unwrap(), 0);
}

#[test]
fn empty_cell_counts_as_gain_and_list_summaries_exclude_reversed() {
    let conn = db();
    let fresh = seed_warehouse(&conn, "CW-F", 1);
    let xm = variety(&conn, "XM");
    // P04 前半：启用仓房没有结存行也允许盘点（查询成功且无记录＝账面为零）
    let snap = stock::snapshot(&conn, fresh, xm).unwrap();
    assert_eq!(snap.balance_01kg, 0, "取数成功但无流水就是真零，不是查询失败");
    let gain = create(&conn, &master(), &count_input("n1", fresh, xm, &snap.revision, 3 * T, Some("账外粮入册")))
        .unwrap();
    assert_eq!(stock::available_01kg(&conn, fresh, Some(xm)).unwrap(), 3 * T);

    // P02 后再红冲这张盘盈：列表保留但有效汇总排除（§6.2）
    reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: gain.count.id, request_id: "n1r".into(), reason: "复核后重算".into() },
    )
    .expect("红冲应成功");
    let page = list(&conn, &CountFilters::default()).unwrap();
    assert_eq!(page.total, 1, "红冲单保留在列表里");
    assert_eq!(page.rows[0].status, "reversed");
    assert_eq!((page.gain_01kg, page.loss_01kg), (0, 0), "已红冲不计入有效汇总");
    let p2 = list(&conn, &CountFilters { status: Some("reversed".into()), ..Default::default() }).unwrap();
    assert_eq!(p2.total, 1, "状态筛选可单独查红冲单");
    let p3 = list(&conn, &CountFilters { result: Some("gain".into()), ..Default::default() }).unwrap();
    assert_eq!(p3.total, 1, "结果筛选按差异符号命中");
}

// =========================================================== 不变式 2：版本闸口

#[test]
fn stale_revision_is_rejected_even_when_numbers_come_back() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    let stale = revision(&conn, a, xm);
    // P06 后半「先调走再调回」：账面数字原样回来，旧版本也过不了闸（靠流水条数与 id 递增）
    let back = TransferCreateInput {
        request_id: "mv1".into(),
        business_date: "2026-12-29".into(),
        from_warehouse_id: a,
        to_warehouse_id: b,
        variety_id: xm,
        weight_01kg: 10 * T,
        remark: None,
    };
    transfer_create(&conn, &master(), &back).unwrap();
    let back2 = TransferCreateInput { request_id: "mv2".into(), to_warehouse_id: a, from_warehouse_id: b, ..back };
    transfer_create(&conn, &master(), &back2).unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 100 * T, "账面数字没变");

    let e = create(&conn, &master(), &count_input("st1", a, xm, &stale, 100 * T, None)).unwrap_err();
    assert!(e.contains("库存自取数后已变化"), "实际：{e}");
    assert_eq!(conn.query_row("SELECT COUNT(1) FROM stock_count", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
}

#[test]
fn flat_confirmation_bumps_revision_so_two_open_dialogs_cannot_both_post() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    // P07：两张账平盘点同时打开——第一张确认后，第二张的旧版本被拒
    let rev = revision(&conn, a, xm);
    let first = create(&conn, &master(), &count_input("p7a", a, xm, &rev, 100 * T, None)).unwrap();
    assert_eq!(first.count.diff_01kg, 0);
    let e = create(&conn, &master(), &count_input("p7b", a, xm, &rev, 100 * T, None)).unwrap_err();
    assert!(e.contains("已变化"), "账平确认也要更新版本堵住第二张：{e}");
    // 原请求重试只返回原单（幂等先于版本核验，§8.2）
    let again = create(&conn, &master(), &count_input("p7a", a, xm, &rev, 100 * T, None)).unwrap();
    assert_eq!(again.count.id, first.count.id);
    assert_eq!(count_moves(&conn, first.count.id).len(), 0);
}

// =========================================================== 不变式 3：待入账闸门

#[test]
fn pending_in_requires_explicit_exclusion_ack() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    let farmer = seed_party(&conn, "待入账农户");
    opening(&conn, a, xm, 100 * T);
    conn.execute(
        "INSERT INTO weigh_order (order_no, station_id, business_date, status, party_id, variety_id,
                warehouse_id, net_weight_01kg, registered_by, registered_at, created_at, created_by)
         VALUES ('BD-PENDING', (SELECT id FROM station WHERE is_active = 1 ORDER BY id LIMIT 1),
            '2026-12-29', 'to_settle', ?3, ?1, ?2, 100000, 1,
            '2026-12-29T08:00:00.000+08:00', '2026-12-29T08:00:00.000+08:00', 1)",
        params![xm, a, farmer],
    )
    .unwrap();

    let snap = stock::snapshot(&conn, a, xm).unwrap();
    assert_eq!(snap.pending_in_01kg, 10 * T, "快照要单列待入账（P05）");

    // 未勾选排除 → 拒
    let e = create(&conn, &master(), &count_input("pd1", a, xm, &snap.revision, 100 * T, None)).unwrap_err();
    assert!(e.contains("待入账"), "实际：{e}");
    assert_eq!(conn.query_row("SELECT COUNT(1) FROM stock_count", [], |r| r.get::<_, i64>(0)).unwrap(), 0);

    // 勾选排除后填 100 → 账平（待入账不在账面里，转正前不该被盘进来）
    let ok = CountCreateInput { pending_excluded: true, ..count_input("pd2", a, xm, &snap.revision, 100 * T, None) };
    let flat = create(&conn, &master(), &ok).unwrap();
    assert_eq!(flat.count.diff_01kg, 0);
    assert_eq!(flat.count.pending_in_01kg, 10 * T, "待入账量按确认时刻留档");
    assert_eq!(flat.count.pending_excluded, 1);
}

// =========================================================== 不变式 4：校验闸门

#[test]
fn create_validation_rejects_without_writing() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let rev = revision(&conn, a, xm);

    let cases: Vec<(&str, CountCreateInput)> = vec![
        ("实盘负数", count_input("v1", a, xm, &rev, -1, Some("负数当然不行"))),
        ("空请求标识", count_input("  ", a, xm, &rev, 98 * T, Some("有差异"))),
        ("差异未填原因", count_input("v2", a, xm, &rev, 98 * T, None)),
        ("空白版本", count_input("v3", a, xm, "", 98 * T, Some("有差异"))),
    ];
    for (name, i) in cases {
        let e = create(&conn, &master(), &i).unwrap_err();
        assert!(!e.is_empty(), "{name} 必须拒绝");
    }
    assert_eq!(conn.query_row("SELECT COUNT(1) FROM stock_count", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    // 实盘 0（区别于空值）：账上有粮就是一条全额盘亏，但要过差异原因闸门（P03 末）
    let zero = create(&conn, &master(), &count_input("v4", a, xm, &rev, 0, Some("空仓核实无误")))
        .expect("实盘 0 是合法输入");
    assert_eq!(zero.count.diff_01kg, -100 * T);
    assert_eq!(count_moves(&conn, zero.count.id).len(), 1);
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 0);
}

// =========================================================== 不变式 5：负账面闸口

#[test]
fn negative_book_requires_reverse_grant_and_explanation() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    // 直接压出一条超额出库把账面打成 -10 吨
    conn.execute(
        "INSERT INTO stock_movement (kind, from_warehouse_id, variety_id, weight_01kg,
                business_date, operated_at, operator_id, remark)
         VALUES ('out', ?1, ?2, 100000, '2026-12-28', '2026-12-28T09:00:00.000+08:00', 1, '超库存出库')",
        params![a, xm],
    )
    .unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), -10 * T);

    let rev = revision(&conn, a, xm);
    // 保管员（默认有 create 无 reverse）：P04「普通保管员不能直接调平」
    let e = create(&conn, &keeper(&conn), &count_input("n-keep", a, xm, &rev, 0, Some("核实是超卖"))).unwrap_err();
    assert!(e.contains("站长"), "负账面要提示找站长：{e}");
    // 站长但没写核查说明 → 拒
    let e = create(&conn, &master(), &count_input("n-why", a, xm, &rev, 0, None)).unwrap_err();
    assert!(e.contains("核查说明") || e.contains("差异原因"), "实际：{e}");
    // 站长 + 核查说明 → 放行，账面按差额调回 0
    let ok = create(&conn, &master(), &count_input("n-ok", a, xm, &rev, 0, Some("核实为超库存出库未补单，已查明细")))
        .expect("站长应能确认负账面");
    assert_eq!(ok.count.book_01kg, -10 * T, "负账面快照照记");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 0);
}

// =========================================================== 不变式 6：幂等

#[test]
fn request_id_is_idempotent_and_content_sensitive() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let rev = revision(&conn, a, xm);

    let first = create(&conn, &master(), &count_input("dup", a, xm, &rev, 102 * T, Some("盘盈待查"))).unwrap();
    let again = create(&conn, &master(), &count_input("dup", a, xm, &rev, 102 * T, Some("盘盈待查"))).unwrap();
    assert_eq!(again.count.id, first.count.id, "同标识同内容取回原单");
    assert_eq!(count_moves(&conn, first.count.id).len(), 1, "重试不得再加流水");

    let e = create(&conn, &master(), &count_input("dup", a, xm, &rev, 103 * T, Some("改了实盘"))).unwrap_err();
    assert!(e.contains("请求标识已用于盘点单"), "实际：{e}");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 102 * T, "被拒不动账");

    // 幂等口径的第三维：同标识**他人**重放直接拒绝（复查 §2「换经办人应拒绝」）
    let e = create(
        &conn,
        &keeper(&conn),
        &count_input("dup", a, xm, &rev, 102 * T, Some("盘盈待查")),
    )
    .unwrap_err();
    assert!(e.contains("已由他人"), "冒用他人请求号必须拒绝：{e}");
    assert_eq!(conn.query_row("SELECT COUNT(1) FROM stock_count", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
}

// =========================================================== 不变式 7：红冲

#[test]
fn reverse_gain_adds_out_leg_and_blocks_when_stock_was_moved_off() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    let gain = create(&conn, &master(), &count_input("rg", a, xm, &revision(&conn, a, xm), 110 * T, Some("账外粮")))
        .unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 110 * T);

    // R02：把 105 吨调走，本仓只剩 5 吨，再红冲 10 吨盘盈 → 缺口 5 吨拦下、原单不动
    transfer_create(
        &conn,
        &master(),
        &TransferCreateInput {
            request_id: "rgmv".into(),
            business_date: "2026-12-29".into(),
            from_warehouse_id: a,
            to_warehouse_id: b,
            variety_id: xm,
            weight_01kg: 105 * T,
            remark: None,
        },
    )
    .unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 5 * T);

    let e = reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: gain.count.id, request_id: "rv-block".into(), reason: "要冲回".into() },
    )
    .unwrap_err();
    assert!(e.contains("无法冲回盘盈"), "实际：{e}");
    assert!(e.contains("缺口 5.000 吨"), "要报缺口：{e}");
    assert_eq!(load_row(&conn, gain.count.id).unwrap().unwrap().status, "done");

    // 把粮拉回来再冲（回补一条 in 等价于「卖出的又拉回来」）：够量后红冲成功
    conn.execute(
        "INSERT INTO stock_movement (kind, to_warehouse_id, variety_id, weight_01kg,
                business_date, operated_at, operator_id, remark)
         VALUES ('in', ?1, ?2, 100000, '2026-12-29', '2026-12-29T10:00:00.000+08:00', 1, '回补测试')",
        params![a, xm],
    )
    .unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 15 * T);
    let reversed = reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: gain.count.id, request_id: "rv1".into(), reason: "账外粮实为邻仓混入".into() },
    )
    .expect("红冲应成功");
    assert_eq!(reversed.count.status, "reversed");
    let legs = count_moves(&conn, gain.count.id);
    assert_eq!(legs.len(), 2);
    assert_eq!((legs[1].1.as_str(), legs[1].2), ("out", 10 * T), "盘盈冲回＝出仓");
    assert_eq!(legs[1].3, Some(legs[0].0), "红冲行指回原行");
    assert_eq!(audit_count(&conn, "stock.count.reverse", &gain.count.count_no), 1);

    // 再次红冲拒；同标识幂等取回
    let e = reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: gain.count.id, request_id: "rv2".into(), reason: "再冲".into() },
    )
    .unwrap_err();
    assert!(e.contains("已红冲"), "实际：{e}");
    let retry = reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: gain.count.id, request_id: "rv1".into(), reason: "账外粮实为邻仓混入".into() },
    )
    .unwrap();
    assert_eq!(retry.count.status, "reversed");
    assert_eq!(count_moves(&conn, gain.count.id).len(), 2, "重复与重试都不新增流水");
}

#[test]
fn flat_reverse_touches_no_movement_and_later_count_blocks_reverse() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    // 账平盘点红冲：只翻状态与审计（R01 末段）
    let flat = create(&conn, &master(), &count_input("fr", a, xm, &revision(&conn, a, xm), 100 * T, None)).unwrap();
    let rev = reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: flat.count.id, request_id: "frr".into(), reason: "流程演练单".into() },
    )
    .unwrap();
    assert_eq!(rev.count.status, "reversed");
    assert!(rev.movements.is_empty(), "账平红冲也不许造流水");

    // R02：先一张有效盘点在前，后面又盘了一次——红冲第一张要被后续盘点挡住并报单号
    let c1 = create(&conn, &master(), &count_input("b1", a, xm, &revision(&conn, a, xm), 96 * T, Some("少 4 吨"))).unwrap();
    let c2 = create(&conn, &master(), &count_input("b2", a, xm, &revision(&conn, a, xm), 96 * T, None)).unwrap();
    let e = reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: c1.count.id, request_id: "b1r".into(), reason: "想冲第一张".into() },
    )
    .unwrap_err();
    assert!(e.contains("更新的盘点单"), "实际：{e}");
    assert!(e.contains(&c2.count.count_no), "要报出后续单号：{e}");
    // 倒着撤是允许的：先冲最近一张，再冲更早的
    reverse(&conn, &master(), &CountReverseInput { count_id: c2.count.id, request_id: "b2r".into(), reason: "先撤最近".into() }).unwrap();
    reverse(&conn, &master(), &CountReverseInput { count_id: c1.count.id, request_id: "b1r2".into(), reason: "再撤更早".into() }).unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 100 * T, "连撤两张盘亏后账面复原");
}

// =========================================================== 不变式 8：流水混挂防线

#[test]
fn movement_source_mixing_is_blocked_by_check() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    let count = create(&conn, &master(), &count_input("mx", a, xm, &revision(&conn, a, xm), 100 * T, Some("账外粮入册"))).unwrap();
    let cid = count.count.id;

    // §8.2「禁止与磅单、销售、调拨、期初来源混挂」由 CHECK 逼住
    let e = conn.execute(
        "INSERT INTO stock_movement (kind, to_warehouse_id, variety_id, weight_01kg, business_date,
                operated_at, operator_id, count_id, order_id)
         VALUES ('in', ?1, ?2, 1, '2026-12-29', '2026-12-29T09:00:00.000+08:00', 1, ?3, 999)",
        params![a, xm, cid],
    )
    .unwrap_err();
    assert!(e.to_string().contains("CHECK"), "混挂应被 CHECK 拦住：{e}");
    // 一单至多一条原行
    let e = conn.execute(
        "INSERT INTO stock_movement (kind, to_warehouse_id, variety_id, weight_01kg, business_date,
                operated_at, operator_id, count_id)
         VALUES ('in', ?1, ?2, 1, '2026-12-29', '2026-12-29T09:00:00.000+08:00', 1, ?3)",
        params![a, xm, cid],
    )
    .unwrap_err();
    // 单列唯一索引的报错按「表.列」给，不带索引名——能拦住就是赢
    assert!(e.to_string().contains("UNIQUE constraint failed: stock_movement.count_id"), "原行唯一索引要拦第二条：{e}");
}

// =========================================================== 流水读口径带单号

#[test]
fn movement_query_carries_count_doc() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let c = create(&conn, &master(), &count_input("mq", a, xm, &revision(&conn, a, xm), 97 * T, Some("少 3 吨")))
        .unwrap();

    let page = stock::movements(&conn, &stock::MovementFilters { warehouse_id: Some(a), ..Default::default() })
        .unwrap();
    let rows: Vec<_> = page.rows.iter().filter(|m| m.count_id.is_some()).collect();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].count_no.as_deref(), Some(c.count.count_no.as_str()));
    assert_eq!(rows[0].kind, "out");
    assert_eq!(rows[0].business_date, Local::now().format("%Y-%m-%d").to_string(), "盘点日期恒为当天");
    assert!(rows[0].transfer_no.is_none() && rows[0].loss_no.is_none(), "一个单据只关联一种业务来源");
}

// =========================================================== §9 R04：组合链路

#[test]
fn r04_transfer_then_loss_then_count_composes_on_one_cell() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T); // 1 号仓玉米 100 吨
    opening(&conn, b, xm, 30 * T); // 目标仓初始 30 吨

    // 先调出 20 吨：两仓 80/50，全站 130 不变（调拨净变化零）
    transfer_create(
        &conn,
        &master(),
        &TransferCreateInput {
            request_id: "r4t".into(),
            business_date: "2026-12-29".into(),
            from_warehouse_id: a,
            to_warehouse_id: b,
            variety_id: xm,
            weight_01kg: 20 * T,
            remark: None,
        },
    )
    .unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 80 * T);
    assert_eq!(stock::available_01kg(&conn, b, Some(xm)).unwrap(), 50 * T);
    assert_eq!(stock::balance(&conn).unwrap().iter().map(|r| r.balance_01kg).sum::<i64>(), 130 * T);

    // 再烘干损耗 2 吨（40→38 只作业仓内一部分）：来源变 78
    let loss = transfer_loss(&conn, a, xm);
    assert_eq!(loss.loss.loss_01kg, 2 * T);
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 78 * T);

    // 最后实盘 77.5 吨 → 只盘亏 0.5（§7.2「已登记损耗再实盘」：不重复扣）
    let c = create(
        &conn,
        &master(),
        &count_input("r4c", a, xm, &revision(&conn, a, xm), 775 * T / 10, Some("复秤少 0.5 吨")),
    )
    .unwrap();
    assert_eq!(c.count.diff_01kg, -T / 2);
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 775 * T / 10);
    // 终局：来源 77.5、目标 50、全站 127.5；销售额不变
    assert_eq!(stock::available_01kg(&conn, b, Some(xm)).unwrap(), 50 * T);
    let total: i64 = stock::balance(&conn).unwrap().iter().map(|r| r.balance_01kg).sum();
    assert_eq!(total, 1275 * T / 10);
    let sales: i64 = conn.query_row("SELECT COUNT(1) FROM settlement", [], |r| r.get(0)).unwrap();
    assert_eq!(sales, 0, "调拨/损耗/盘点都不产生结算与销售额");
    // 三条业务流水各自挂各自单据、互不串号
    let legs: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM stock_movement WHERE transfer_id IS NOT NULL AND count_id IS NOT NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(legs, 0, "一行流水只关联一种业务来源");
}

/// R04 用的损耗前置（损耗夹具短写，规则细节由 stock_loss_contract 钉）。
fn transfer_loss(conn: &Connection, wh: i64, var: i64) -> banghe_lib::stock_loss::StockLossDetail {
    banghe_lib::stock_loss::create(
        conn,
        &master(),
        &banghe_lib::stock_loss::LossCreateInput {
            request_id: "r4l".into(),
            business_date: "2026-12-29".into(),
            warehouse_id: wh,
            variety_id: var,
            revision: revision(conn, wh, var),
            loss_type: "drying".into(),
            calc_mode: "before_after".into(),
            before_weight_01kg: Some(40 * T),
            after_weight_01kg: Some(38 * T),
            loss_01kg: None,
            moisture_before: None,
            moisture_after: None,
            remark: None,
            confirm_full: false,
        },
    )
    .unwrap()
}

// =========================================================== 复查 §4：审计与账同事务

/// 审计写不上 = 整笔盘点没发生（复查 P1）：主单、差额流水、库存全部回滚。
#[test]
fn audit_write_failure_rolls_back_count_creation() {
    let mut conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let rev = revision(&conn, a, xm);

    conn.execute("DROP TABLE audit_log", []).unwrap();
    let outcome = {
        let tx = conn.unchecked_transaction().unwrap();
        let r = create(&tx, &master(), &count_input("aud-c", a, xm, &rev, 102 * T, Some("盘盈待查")));
        if r.is_ok() {
            tx.commit().unwrap();
        }
        r
    };
    let e = outcome.unwrap_err();
    assert!(e.contains("审计写入失败"), "实际：{e}");
    let n: i64 = conn.query_row("SELECT COUNT(1) FROM stock_count", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0, "审计失败时盘点单必须回滚");
    let m: i64 = conn
        .query_row("SELECT COUNT(1) FROM stock_movement WHERE count_id IS NOT NULL", [], |r| r.get(0))
        .unwrap();
    assert_eq!(m, 0, "审计失败时差额流水必须回滚");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 100 * T, "库存不得变化");
}

#[test]
fn audit_write_failure_rolls_back_count_reversal() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let c = create(&conn, &master(), &count_input("aud-r", a, xm, &revision(&conn, a, xm), 97 * T, Some("少 3 吨"))).unwrap();
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 97 * T);

    let mut conn = conn;
    conn.execute("DROP TABLE audit_log", []).unwrap();
    let outcome = {
        let tx = conn.unchecked_transaction().unwrap();
        let r = reverse(&tx, &master(), &CountReverseInput { count_id: c.count.id, request_id: "aud-rr".into(), reason: "要撤".into() });
        if r.is_ok() {
            tx.commit().unwrap();
        }
        r
    };
    let e = outcome.unwrap_err();
    assert!(e.contains("审计写入失败"), "实际：{e}");
    assert_eq!(load_row(&conn, c.count.id).unwrap().unwrap().status, "done", "红冲状态必须回滚");
    assert_eq!(count_moves(&conn, c.count.id).len(), 1, "红冲流水必须回滚");
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 97 * T);
}

// =========================================================== 复查 §5：红冲完整核对原始流水

/// 原始流水被篡改（重量、仓房端别）或账平单却有流水时，红冲一律拒绝且不动账。
#[test]
fn reverse_verifies_original_leg_fully() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let b = seed_warehouse(&conn, "CW-B", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let c = create(&conn, &master(), &count_input("tv", a, xm, &revision(&conn, a, xm), 96 * T, Some("少 4 吨"))).unwrap();

    // 篡改 1：盘亏流水的重量与主单对不上
    conn.execute("UPDATE stock_movement SET weight_01kg = 20000 WHERE count_id = ?1", params![c.count.id]).unwrap();
    let e = reverse(&conn, &master(), &CountReverseInput { count_id: c.count.id, request_id: "tv1".into(), reason: "改过量也要拦".into() }).unwrap_err();
    assert!(e.contains("与主单不符"), "实际：{e}");
    assert_eq!(load_row(&conn, c.count.id).unwrap().unwrap().status, "done");
    assert_eq!(count_moves(&conn, c.count.id).len(), 1, "被拒不得追加流水");
    conn.execute("UPDATE stock_movement SET weight_01kg = 40000 WHERE count_id = ?1", params![c.count.id]).unwrap();

    // 篡改 2：out 行的仓房指到别处（端别错乱）
    conn.execute("UPDATE stock_movement SET from_warehouse_id = ?2 WHERE count_id = ?1", params![c.count.id, b]).unwrap();
    let e = reverse(&conn, &master(), &CountReverseInput { count_id: c.count.id, request_id: "tv2".into(), reason: "仓房错乱也要拦".into() }).unwrap_err();
    assert!(e.contains("与主单不符"), "实际：{e}");
    conn.execute("UPDATE stock_movement SET from_warehouse_id = ?2 WHERE count_id = ?1", params![c.count.id, a]).unwrap();

    // 篡改 3：账平单却凭空多出一条流水（此时账面 96，实盘填 96 才是账平）
    let flat = create(&conn, &master(), &count_input("tv-f", a, xm, &revision(&conn, a, xm), 96 * T, None)).unwrap();
    conn.execute(
        "INSERT INTO stock_movement (kind, to_warehouse_id, count_id, variety_id, weight_01kg,
                business_date, operated_at, operator_id, remark)
         VALUES ('in', ?1, ?2, ?3, 1, '2026-12-29', '2026-12-29T09:00:00.000+08:00', 1, '伪造')",
        params![a, flat.count.id, xm],
    )
    .unwrap();
    let e = reverse(&conn, &master(), &CountReverseInput { count_id: flat.count.id, request_id: "tv3".into(), reason: "账平却有流水".into() }).unwrap_err();
    assert!(e.contains("账平盘点却存在库存流水"), "实际：{e}");
}

/// 红冲幂等重试的原因一致性：同请求同原因取回原结果；换原因拒绝（复查 §2）。
#[test]
fn reverse_retry_requires_same_reason() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    let c = create(&conn, &master(), &count_input("rs", a, xm, &revision(&conn, a, xm), 98 * T, Some("少 2 吨"))).unwrap();

    reverse(&conn, &master(), &CountReverseInput { count_id: c.count.id, request_id: "rsr".into(), reason: "复秤推翻".into() }).unwrap();
    let retry = reverse(&conn, &master(), &CountReverseInput { count_id: c.count.id, request_id: "rsr".into(), reason: "复秤推翻".into() }).unwrap();
    assert_eq!(retry.count.status, "reversed");
    assert_eq!(count_moves(&conn, c.count.id).len(), 2, "同因重试不新增流水");
    let e = reverse(&conn, &master(), &CountReverseInput { count_id: c.count.id, request_id: "rsr".into(), reason: "换了个说法".into() }).unwrap_err();
    assert!(e.contains("原因与已落账的不一致"), "实际：{e}");
}

/// 服务端按 |差异| 过滤（损耗弹窗「同日同量」查重的口径，复查 §6）。
#[test]
fn list_filters_by_exact_abs_difference() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);
    create(&conn, &master(), &count_input("d2", a, xm, &revision(&conn, a, xm), 98 * T, Some("少 2 吨"))).unwrap();
    // 第一次盘点后账面是 98：实盘 88 → 差异 -10 吨
    create(&conn, &master(), &count_input("d5", a, xm, &revision(&conn, a, xm), 88 * T, Some("再少 10 吨"))).unwrap();
    let page = list(&conn, &CountFilters { diff_abs_01kg: Some(2 * T), ..Default::default() }).unwrap();
    assert_eq!((page.total, page.rows.len()), (1, 1));
    assert_eq!(page.rows[0].diff_01kg, -2 * T);
    let page = list(&conn, &CountFilters { diff_abs_01kg: Some(10 * T), ..Default::default() }).unwrap();
    assert_eq!(page.total, 1);
}

// =========================================================== 复查 §6.3：账平红冲也要掀动库存版本

/// 账平盘点红冲**不产生流水、也不动制单时间**：rv2 指纹若不纳入红冲分量，
/// 红冲前打开的旧盘点弹窗就能按旧版本过账，绕过「重新核实」要求（复查 §6.3）。
#[test]
fn flat_reverse_bumps_revision_so_open_dialogs_must_recheck() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-A", 1);
    let xm = variety(&conn, "XM");
    opening(&conn, a, xm, 100 * T);

    // 第一张账平盘点完成，第二个弹窗此时取数（拿到红冲前的版本）
    let first = create(&conn, &master(), &count_input("v63a", a, xm, &revision(&conn, a, xm), 100 * T, None)).unwrap();
    let open_rev = revision(&conn, a, xm);
    // 红冲这张账平单：零流水变化、账面数字不动
    reverse(
        &conn,
        &master(),
        &CountReverseInput { count_id: first.count.id, request_id: "v63r".into(), reason: "流程演练单撤销".into() },
    )
    .unwrap();
    assert!(count_moves(&conn, first.count.id).is_empty());
    assert_eq!(stock::available_01kg(&conn, a, Some(xm)).unwrap(), 100 * T, "账面量确实没变");
    // 但库存版本必须动——红冲分量进指纹
    assert_ne!(revision(&conn, a, xm), open_rev, "账平盘点红冲也必须掀动库存版本");
    // 旧弹窗拿着红冲前的版本过账 → 拒，要求重新核对
    let e = create(&conn, &master(), &count_input("v63b", a, xm, &open_rev, 100 * T, None)).unwrap_err();
    assert!(e.contains("已变化"), "实际：{e}");
    // 重新取数后可以正常再盘
    let ok = create(&conn, &master(), &count_input("v63c", a, xm, &revision(&conn, a, xm), 100 * T, None)).unwrap();
    assert_eq!(ok.count.diff_01kg, 0);
}

// =========================================================== 复查 §6.2：净变动是全量口径

/// 流水超过一页时，`MovementPage.net_01kg` 必须是**筛选范围全量**的带符号合计，
/// 不是当前页求和（页头「当前筛选净变动」读它；复查 §6.2 实测 2001 条差 1 吨）。
#[test]
fn movement_page_net_covers_every_filtered_row_beyond_first_page() {
    let conn = db();
    let a = seed_warehouse(&conn, "CW-N", 1);
    let xm = variety(&conn, "XM");
    for _ in 0..2001 {
        conn.execute(
            "INSERT INTO stock_movement (kind, to_warehouse_id, variety_id, weight_01kg,
                    business_date, operated_at, operator_id, remark)
             VALUES ('in', ?1, ?2, 10000, '2026-12-29', '2026-12-29T08:00:00.000+08:00', 1, '批量入仓')",
            params![a, xm],
        )
        .unwrap();
    }
    let page = stock::movements(
        &conn,
        &stock::MovementFilters { warehouse_id: Some(a), page_size: Some(2000), ..Default::default() },
    )
    .unwrap();
    assert_eq!((page.total, page.rows.len()), (2001, 2000), "首页装不下全部流水");
    assert_eq!(page.net_01kg, 2001 * T, "净变动必须是 2001 吨全量，不是首页 2000 吨");

    // 翻页不改全量口径
    let p2 = stock::movements(
        &conn,
        &stock::MovementFilters { warehouse_id: Some(a), page: Some(2), page_size: Some(2000), ..Default::default() },
    )
    .unwrap();
    assert_eq!((p2.rows.len(), p2.net_01kg), (1, 2001 * T), "第二页仍报全量合计");

    // 换筛选走同一条 WHERE：只问 out 就是 0
    let out = stock::movements(
        &conn,
        &stock::MovementFilters { warehouse_id: Some(a), kind: Some("out".into()), ..Default::default() },
    )
    .unwrap();
    assert_eq!((out.total, out.net_01kg), (0, 0));
}

// =========================================================== 不变式 9：RBAC

#[test]
fn rbac_catalog_and_defaults_cover_count_permissions() {
    let conn = db();
    for key in ["stock.count.create", "stock.count.reverse"] {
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
    assert_eq!((q("station_master", "stock.count.create"), q("station_master", "stock.count.reverse")), (1, 1));
    assert_eq!((q("keeper", "stock.count.create"), q("keeper", "stock.count.reverse")), (1, 0), "保管员默认只可盘点、不可红冲");
}
