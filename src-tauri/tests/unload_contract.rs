//! 通用人工费用（fee_*）迁移与核心表约束冒烟测试。

use banghe_lib::db::{in_memory_migrated, MIGRATIONS};

#[test]
fn fee_tables_and_seed_item_migrated() {
    let conn = in_memory_migrated("0.1.0", MIGRATIONS).expect("内存库应能跑完全部迁移脚本");
    for t in ["fee_item", "fee_provider", "fee_rate", "fee_record", "fee_payment", "fee_payment_detail"] {
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1", [t], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "应有表 {t}");
    }
    let old: i64 = conn
        .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name LIKE 'unload_%'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(old, 0, "旧卸货表应已退场");
    let seeded: i64 = conn.query_row("SELECT COUNT(*) FROM fee_item WHERE code='unload'", [], |r| r.get(0)).unwrap();
    assert!(seeded >= 1, "应预置卸货费费用项目");
    let cols: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_table_info('weigh_order') WHERE name='fee_deduction_fen'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(cols, 1, "磅单扣款列应泛化为 fee_deduction_fen");
}
