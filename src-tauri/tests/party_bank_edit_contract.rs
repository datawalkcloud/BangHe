//! party_banks::save_with_banks 编辑契约集成测试（新建/编辑/默认切换/停用/回滚/权限）。

use banghe_lib::auth::AuthProfile;
use banghe_lib::db::{in_memory_migrated, MIGRATIONS};
use banghe_lib::party_banks::{self, Account};
use rusqlite::Connection;
use serde_json::{json, Value};

fn conn() -> Connection {
    in_memory_migrated("test", MIGRATIONS).expect("内存库迁移应成功")
}

fn station_master() -> AuthProfile {
    AuthProfile {
        id: 1,
        username: "admin".into(),
        display_name: "站长".into(),
        role: "station_master".into(),
        must_change_pwd: false,
    }
}

fn viewer() -> AuthProfile {
    AuthProfile {
        role: "registrar".into(),
        ..station_master()
    }
}

fn tail_of(account_no: &str) -> String {
    account_no
        .chars()
        .skip(account_no.chars().count().saturating_sub(4))
        .collect()
}

fn row(bank: &str, holder: &str, account_no: &str, is_default: bool) -> Value {
    json!({ "id": null, "account_no": account_no, "bank_name": bank, "holder": holder, "is_default": is_default, "tail": tail_of(account_no) })
}

/// save_with_banks 是强类型签名，两个调用点必须经 serde_json::from_value 转换。
fn save_ok(
    conn: &Connection,
    actor: &AuthProfile,
    input: Value,
    edit: Value,
) -> banghe_lib::orders::Party {
    let tx = conn.unchecked_transaction().expect("开启事务应成功");
    let party = party_banks::save_with_banks(
        &tx,
        actor,
        serde_json::from_value(input).unwrap(),
        serde_json::from_value(edit).unwrap(),
    )
    .expect("保存应成功");
    tx.commit().expect("提交应成功");
    party
}

fn save_err(conn: &Connection, actor: &AuthProfile, input: Value, edit: Value) -> String {
    let tx = conn.unchecked_transaction().expect("开启事务应成功");
    let err = party_banks::save_with_banks(
        &tx,
        actor,
        serde_json::from_value(input).unwrap(),
        serde_json::from_value(edit).unwrap(),
    )
    .expect_err("该调用应被拒绝");
    drop(tx); // 不 commit 即回滚
    err
}

fn enabled_accounts(conn: &Connection, party_id: i64) -> Vec<Account> {
    party_banks::list(conn, party_id).expect("读取银行卡列表应成功")
}

/// 按本次虚构手机号限定的统计（表名 party，手机号列 phone_enc 需 CAST 成 TEXT 才能比对明文）。
fn party_count_by_phone(conn: &Connection, phone: &str) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM party WHERE CAST(phone_enc AS TEXT) = ?1",
        [phone],
        |r| r.get(0),
    )
    .expect("party 表应按迁移存在")
}

/// 按尾号反查其归属主体（校验编辑行是否被挂到别的 party_id 上）。
fn party_id_owning_tail(conn: &Connection, tail: &str) -> Option<i64> {
    conn.query_row(
        "SELECT party_id FROM party_bank_account WHERE tail = ?1",
        [tail],
        |r| r.get(0),
    )
    .ok()
}

#[test]
fn create_party_with_multiple_banks() {
    let conn = conn();
    let actor = station_master();
    let party = save_ok(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户甲", "phone": "13900005555", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行", "虚构农户甲", "6217000000000000001", true),
            row("虚构村镇银行", "虚构农户甲", "6217000000000000002", false),
        ] }),
    );
    assert!(!party.name.is_empty());

    let accounts = enabled_accounts(&conn, party.id);
    assert_eq!(accounts.len(), 2, "新建时应落两条启用行");
    assert_eq!(
        party_count_by_phone(&conn, "13900005555"),
        1,
        "按手机号限定应仅一条主体"
    );
    let defaults: Vec<_> = accounts.iter().filter(|a| a.is_default).collect();
    assert_eq!(defaults.len(), 1, "有且仅有一条默认行");
    assert!(
        party.bank_account.as_deref().is_some_and(|a| !a.is_empty()),
        "Party.bank_account 应回填默认账号"
    );
}

#[test]
fn switch_default_keeps_old_card_enabled() {
    let conn = conn();
    let actor = station_master();
    let party = save_ok(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户乙", "phone": "13900005556", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行A", "虚构农户乙", "6217000000000000101", true),
            row("虚构农商行B", "虚构农户乙", "6217000000000000102", false),
        ] }),
    );
    let before = enabled_accounts(&conn, party.id);
    // 触发器契约：换默认会让两行都换新 ID，故只按尾号 + 归属 + 是否默认校验。
    let (tail_a, tail_b) = {
        let a = before.iter().find(|x| x.is_default).expect("应有默认行");
        let b = before.iter().find(|x| !x.is_default).expect("应有非默认行");
        (a.tail.clone(), b.tail.clone())
    };
    assert!(!tail_a.is_empty() && !tail_b.is_empty() && tail_a != tail_b);

    let expected_ids: Vec<i64> = before.iter().map(|a| a.id).collect();
    let party2 = save_ok(
        &conn,
        &actor,
        json!({ "id": party.id, "name": "虚构农户乙", "phone": "13900005556", "party_type": "farmer" }),
        json!({ "expected_ids": expected_ids, "rows": [
            { "id": before[0].id, "bank_name": "虚构农商行A", "holder": "虚构农户乙", "is_default": false, "tail": tail_a },
            { "id": before[1].id, "bank_name": "虚构农商行B", "holder": "虚构农户乙", "is_default": true, "tail": tail_b },
        ] }),
    );

    let after = enabled_accounts(&conn, party2.id);
    assert_eq!(after.len(), 2, "切换默认不得丢弃旧卡");
    let a_after = after
        .iter()
        .find(|x| x.tail == tail_a)
        .expect("A 卡应按尾号仍在启用集");
    let b_after = after
        .iter()
        .find(|x| x.tail == tail_b)
        .expect("B 卡应按尾号仍在启用集");
    assert!(!a_after.is_default && b_after.is_default, "默认应切到 B 卡");
    assert!(
        after.iter().all(|x| x.holder == "虚构农户乙"),
        "两卡归属应仍为本人"
    );
    let defaults: Vec<_> = after.iter().filter(|x| x.is_default).collect();
    assert_eq!(defaults.len(), 1, "切换后仍应有且仅有一条默认");

    // 旧行是软删留痕，不是物理删除：按手机号限定总行数应含 2 旧 + 2 新。
    let total: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM party_bank_account pba \
             JOIN party p ON p.id = pba.party_id WHERE CAST(p.phone_enc AS TEXT) = ?1",
            ["13900005556"],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(total, 4, "换默认产生的旧行应保留为停用留痕");
}

#[test]
fn edit_replacing_row_gets_new_id() {
    let conn = conn();
    let actor = station_master();
    let party = save_ok(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户丙", "phone": "13900005557", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行", "虚构农户丙", "6217000000000000201", true),
        ] }),
    );
    let old = enabled_accounts(&conn, party.id);
    let old_id = old[0].id;

    let expected_ids: Vec<i64> = old.iter().map(|a| a.id).collect();
    save_ok(
        &conn,
        &actor,
        json!({ "id": party.id, "name": "虚构农户丙", "phone": "13900005557", "party_type": "farmer" }),
        json!({ "expected_ids": expected_ids, "rows": [
            row("虚构农商行", "虚构农户丙", "6217000000000000202", true),
        ] }),
    );

    let after = enabled_accounts(&conn, party.id);
    assert_eq!(after.len(), 1);
    assert_ne!(after[0].id, old_id, "换账号的行应是新记录（新 ID）");
    assert_eq!(after[0].tail, "0202");
    assert_ne!(after[0].tail, old[0].tail, "换账号后尾号应随之改变");
    assert_eq!(after[0].holder, "虚构农户丙", "新行归属应随主体");
}

#[test]
fn remove_row_deactivates() {
    let conn = conn();
    let actor = station_master();
    let party = save_ok(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户丁", "phone": "13900005558", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行A", "虚构农户丁", "6217000000000000301", true),
            row("虚构农商行B", "虚构农户丁", "6217000000000000302", false),
        ] }),
    );
    let before = enabled_accounts(&conn, party.id);
    let keep = before.iter().find(|a| a.is_default).unwrap();
    let (keep_id, keep_tail) = (keep.id, keep.tail.clone());

    let expected_ids: Vec<i64> = before.iter().map(|a| a.id).collect();
    save_ok(
        &conn,
        &actor,
        json!({ "id": party.id, "name": "虚构农户丁", "phone": "13900005558", "party_type": "farmer" }),
        json!({ "expected_ids": expected_ids, "rows": [
            { "id": keep_id, "bank_name": "虚构农商行A", "holder": "虚构农户丁", "is_default": true, "tail": keep_tail.clone() },
        ] }),
    );

    let after = enabled_accounts(&conn, party.id);
    assert_eq!(after.len(), 1, "移除的行应被停用而非启用态残留");
    // 本次未换默认，触发器不改 ID；仍以尾号做归属校验兜底。
    assert_eq!(after[0].id, keep_id);
    assert_eq!(after[0].tail, keep_tail);
}

#[test]
fn duplicate_account_no_rejected_and_rolls_back() {
    let conn = conn();
    let actor = station_master();
    let party = save_ok(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户戊", "phone": "13900005559", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行", "虚构农户戊", "6217000000000000401", true),
        ] }),
    );
    let before = enabled_accounts(&conn, party.id);
    let old_id = before[0].id;
    let expected_ids: Vec<i64> = before.iter().map(|a| a.id).collect();

    let err = save_err(
        &conn,
        &actor,
        json!({ "id": party.id, "name": "虚构农户戊改名", "phone": "13900005559", "party_type": "farmer" }),
        json!({ "expected_ids": expected_ids, "rows": [
            { "id": old_id, "bank_name": "虚构农商行", "holder": "虚构农户戊", "is_default": true, "tail": before[0].tail.clone() },
            row("虚构农商行", "虚构农户戊", "6217000000000000401", false),
        ] }),
    );
    assert!(!err.is_empty(), "重复账号应返回错误说明");

    // 编辑失败同样整体回滚：行集与 Party 不应被改动。
    let after = enabled_accounts(&conn, party.id);
    assert_eq!(after.len(), 1, "回滚后启用行数不变");
    assert_eq!(after[0].id, old_id, "回滚后不应产生新行");
    assert_eq!(
        party_count_by_phone(&conn, "13900005559"),
        1,
        "回滚后按手机号限定仍仅一条主体"
    );
}

#[test]
fn create_rolls_back_when_bank_invalid() {
    let conn = conn();
    let actor = station_master();
    save_err(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户己", "phone": "13900005560", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行", "虚构农户己", "6217000000000000501", true),
            row("虚构农商行", "虚构农户己", "6217000000000000501", false),
        ] }),
    );
    // 失败调用整体回滚：不应留下孤儿 Party 或银行卡行（按本次手机号限定）。
    assert_eq!(
        party_count_by_phone(&conn, "13900005560"),
        0,
        "事务回滚后不应残留新建主体"
    );
}

#[test]
fn stale_expected_ids_rejected() {
    let conn = conn();
    let actor = station_master();
    let party = save_ok(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户庚", "phone": "13900005561", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行A", "虚构农户庚", "6217000000000000601", true),
            row("虚构农商行B", "虚构农户庚", "6217000000000000602", false),
        ] }),
    );
    let first = enabled_accounts(&conn, party.id);
    let all_ids: Vec<i64> = first.iter().map(|a| a.id).collect();

    // 正常一次编辑：移除 B 行，使 all_ids 中的一部分过期。
    let keep = first.iter().find(|a| a.is_default).unwrap();
    let (keep_id, keep_tail) = (keep.id, keep.tail.clone());
    save_ok(
        &conn,
        &actor,
        json!({ "id": party.id, "name": "虚构农户庚", "phone": "13900005561", "party_type": "farmer" }),
        json!({ "expected_ids": all_ids.clone(), "rows": [
            { "id": keep_id, "bank_name": "虚构农商行A", "holder": "虚构农户庚", "is_default": true, "tail": keep_tail.clone() },
        ] }),
    );

    // 携带已过期 ids 的二次编辑应被拒绝（并发/陈旧表单保护）。
    let err = save_err(
        &conn,
        &actor,
        json!({ "id": party.id, "name": "虚构农户庚", "phone": "13900005561", "party_type": "farmer" }),
        json!({ "expected_ids": all_ids, "rows": [
            { "id": keep_id, "bank_name": "虚构农商行A", "holder": "虚构农户庚", "is_default": true, "tail": keep_tail },
        ] }),
    );
    assert!(!err.is_empty(), "过期 expected_ids 应被拒绝");
}

#[test]
fn non_station_master_rejected() {
    let conn = conn();
    let err = save_err(
        &conn,
        &viewer(),
        json!({ "id": null, "name": "虚构农户辛", "phone": "13900005562", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行", "虚构农户辛", "6217000000000000701", true),
        ] }),
    );
    assert!(!err.is_empty(), "非站长角色应被拒绝");

    assert_eq!(
        party_count_by_phone(&conn, "13900005562"),
        0,
        "越权调用不应留下任何主体"
    );
}

#[test]
fn cross_party_row_id_rejected() {
    let conn = conn();
    let actor = station_master();
    let party1 = save_ok(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户壬", "phone": "13900005563", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行A", "虚构农户壬", "6217000000000000801", true),
        ] }),
    );
    let party2 = save_ok(
        &conn,
        &actor,
        json!({ "id": null, "name": "虚构农户癸", "phone": "13900005564", "party_type": "farmer" }),
        json!({ "expected_ids": [], "rows": [
            row("虚构农商行B", "虚构农户癸", "6217000000000000901", true),
        ] }),
    );
    let party2_accounts = enabled_accounts(&conn, party2.id);
    let foreign = party2_accounts[0].id;
    let foreign_tail = party2_accounts[0].tail.clone();

    // 编辑 party1 时携带属于 party2 的行 id，应视为越权并被拒绝。
    let err = save_err(
        &conn,
        &actor,
        json!({ "id": party1.id, "name": "虚构农户壬", "phone": "13900005563", "party_type": "farmer" }),
        json!({ "expected_ids": [foreign], "rows": [
            { "id": foreign, "bank_name": "虚构农商行B", "holder": "虚构农户壬", "is_default": true, "tail": foreign_tail.clone() },
        ] }),
    );
    assert!(!err.is_empty(), "携带他人行 id 的编辑应被拒绝");

    // party2 的卡不应因越权编辑改变归属或尾号。
    assert_eq!(
        party_id_owning_tail(&conn, &foreign_tail),
        Some(party2.id),
        "越权编辑不得把他人银行卡挪到别的主体"
    );
    let after2 = enabled_accounts(&conn, party2.id);
    assert_eq!(after2.len(), 1, "越权回滚后 party2 启用行不变");
}

#[test]
fn additional_account_write_failure_rolls_back_new_party_and_default() {
    let c = conn();
    c.execute_batch(
        "CREATE TEMP TRIGGER fail_extra BEFORE INSERT ON party_bank_account
        WHEN NEW.is_default=0 BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;",
    )
    .unwrap();
    let err = save_err(
        &c,
        &station_master(),
        json!({"name":"回滚测试","phone":"13900007771","party_type":"farmer"}),
        json!({"expected_ids":[],"rows":[row("甲行","回滚测试","00997771",true), row("乙行","回滚测试","00997772",false)]}),
    );
    assert!(err.contains("simulated write failure"));
    assert_eq!(party_count_by_phone(&c, "13900007771"), 0);
    assert_eq!(party_id_owning_tail(&c, "7771"), None);
}

#[test]
fn party_save_accepts_legacy_and_multi_account_payloads() {
    use banghe_lib::orders::PartySaveRequest;
    let mut request = json!({"name":"测试","party_type":"farmer","phone":"13900007772"});
    serde_json::from_value::<PartySaveRequest>(request.clone()).unwrap();
    request["bank_edit"] = json!({"expected_ids":[],"rows":[row("银行","测试","00997772",true)]});
    serde_json::from_value::<PartySaveRequest>(request).unwrap();
}

#[test]
fn editing_extra_preserves_other_ids_and_can_disable_last_account() {
    let c = conn();
    let actor = station_master();
    let mut input = json!({"name":"测试","phone":"13900007773","party_type":"farmer"});
    let p = save_ok(
        &c,
        &actor,
        input.clone(),
        json!({"expected_ids":[],"rows":[
        row("甲行","","00997773",true),row("乙行","测试","00997774",false),row("丙行","测试","00997775",false)]}),
    );
    input["id"] = json!(p.id);
    let old = enabled_accounts(&c, p.id);
    let ids = |rows: &[Account]| rows.iter().map(|a| a.id).collect::<Vec<_>>();
    let mut rows: Vec<_> = old
        .iter()
        .map(|a| serde_json::to_value(a).unwrap())
        .collect();
    rows[0]["holder"] = json!("");
    rows[1]["account_no"] = json!("00117774");
    save_ok(
        &c,
        &actor,
        input.clone(),
        json!({"expected_ids":ids(&old),"rows":rows}),
    );
    let next = enabled_accounts(&c, p.id);
    assert_eq!(next[0].id, old[0].id);
    assert!(next.iter().any(|a| a.id == old[2].id));
    assert!(!next.iter().any(|a| a.id == old[1].id));
    let cleared = save_ok(
        &c,
        &actor,
        input,
        json!({"expected_ids":ids(&next),"rows":[]}),
    );
    assert!(cleared.bank_account.is_none());
    assert!(enabled_accounts(&c, p.id).is_empty());
}
