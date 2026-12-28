use crate::auth::AuthProfile;
use crate::fund_accounts::{decrypt_account_no, encrypt_account_no};
use crate::orders::{audit, read_only, write_tx};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tauri::AppHandle;

#[derive(Debug, Serialize)]
pub struct Account {
    pub id: i64,
    pub bank_name: String,
    pub holder: String,
    pub tail: String,
    pub is_default: bool,
}

#[derive(Deserialize)]
pub struct Input {
    pub party_id: i64,
    pub bank_name: String,
    pub holder: String,
    pub account_no: String,
}

fn db(e: rusqlite::Error) -> String {
    format!("收款账户操作失败：{e}")
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Account> {
    Ok(Account {
        id: r.get(0)?,
        bank_name: r.get(1)?,
        holder: r.get(2)?,
        tail: r.get(3)?,
        is_default: r.get(4)?,
    })
}

pub fn list(c: &Connection, party: i64) -> Result<Vec<Account>, String> {
    let mut st = c
        .prepare(
            "SELECT id,bank_name,holder,tail,is_default FROM party_bank_account
        WHERE party_id=?1 AND enabled=1 ORDER BY is_default DESC,id",
        )
        .map_err(db)?;
    let rows = st.query_map([party], row).map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

pub fn add(c: &Connection, actor: &AuthProfile, input: Input) -> Result<(), String> {
    if !crate::rbac::has_permission(c, &actor.role, "party.bank") {
        return Err("需要「维护收款账户」权限（默认仅站长）才能维护附加收款账户".into());
    }
    let party = input.party_id;
    let no = input.account_no.trim();
    let bank = input.bank_name.trim();
    let holder = input.holder.trim();
    if !(4..=40).contains(&no.len())
        || !no.bytes().all(|b| b.is_ascii_digit())
        || bank.is_empty()
        || holder.is_empty()
    {
        return Err("请填写开户银行、户名和 4 至 40 位数字账号".into());
    }
    let primary: Option<String> = c.query_row(
        "SELECT CAST(bank_account_enc AS TEXT) FROM party WHERE id=?1 AND status='active' AND deleted_at IS NULL",
        [party], |r|r.get(0),
    ).optional().map_err(db)?.ok_or("农户单位不存在或已停用")?;
    let mut st = c
        .prepare(
            "SELECT account_no_enc FROM party_bank_account
         WHERE party_id=?1 AND enabled=1 AND is_default=0 AND tail=?2",
        )
        .map_err(db)?;
    let tail = &no[no.len() - 4..];
    if primary.as_deref().map(str::trim) == Some(no) {
        return Err("该账号已是默认收款账户".into());
    }
    for blob in st
        .query_map(params![party, tail], |r| r.get::<_, Vec<u8>>(0))
        .map_err(db)?
    {
        if decrypt_account_no(&blob.map_err(db)?)? == no {
            return Err("该收款账号已存在".into());
        }
    }
    c.execute(
        "INSERT INTO party_bank_account(party_id,bank_name,holder,tail,account_no_enc,is_default)
         VALUES(?1,?2,?3,?4,?5,0)",
        params![party, bank, holder, tail, encrypt_account_no(no)?],
    )
    .map_err(db)?;
    audit(
        c,
        actor,
        "party.account.add",
        "party",
        &party.to_string(),
        Some(&format!("新增收款账户 #{}", c.last_insert_rowid())),
        None,
    );
    Ok(())
}

pub fn disable(c: &Connection, actor: &AuthProfile, party: i64, id: i64) -> Result<(), String> {
    if !crate::rbac::has_permission(c, &actor.role, "party.bank") {
        return Err("需要「维护收款账户」权限（默认仅站长）才能维护附加收款账户".into());
    }
    if c.execute(
        "UPDATE party_bank_account SET enabled=0 WHERE party_id=?1 AND id=?2 AND is_default=0 AND enabled=1",
        params![party,id],
    ).map_err(db)? != 1 {
        return Err("账户不可停用，请刷新档案".into())
    }
    audit(
        c,
        actor,
        "party.account.disable",
        "party",
        &party.to_string(),
        Some(&format!("停用收款账户 #{id}")),
        None,
    );
    Ok(())
}

pub struct Snapshot {
    pub account: Account,
    pub encrypted: Vec<u8>,
}

// 只信结算单最终确定的收款主体。旧客户端未指定账户时保留原来的付款路径。
pub fn resolve(
    c: &Connection,
    party: Option<i64>,
    method: &str,
    id: Option<i64>,
) -> Result<Option<Snapshot>, String> {
    let Some(id) = id else { return Ok(None) };
    if method != "bank" {
        return Err("只有银行转账可选择收款账户".into());
    }
    let (account, blob, primary): (Account, Option<Vec<u8>>, Option<String>) = c.query_row(
        "SELECT a.id,a.bank_name,a.holder,a.tail,a.is_default,a.account_no_enc,CAST(p.bank_account_enc AS TEXT)
         FROM party_bank_account a JOIN party p ON p.id=a.party_id WHERE a.id=?1 AND a.party_id=?2
         AND a.enabled=1 AND p.deleted_at IS NULL AND p.status='active'",params![id,party],
         |r|Ok((row(r)?,r.get(5)?,r.get(6)?))).optional().map_err(db)?
         .ok_or("收款账户已变更、停用或不属于实际收款方，请刷新后重选")?;
    let no = match blob {
        Some(b) => decrypt_account_no(&b)?,
        None => primary.unwrap_or_default().trim().to_string(),
    };
    if no.is_empty() || !no.ends_with(&account.tail) {
        return Err("收款账户已变更，请重新核对".into());
    }
    Ok(Some(Snapshot {
        account,
        encrypted: encrypt_account_no(&no)?,
    }))
}

#[derive(Debug, Deserialize)]
pub struct BankRow {
    #[serde(default)]
    pub id: Option<i64>,
    #[serde(default)]
    pub bank_name: String,
    #[serde(default)]
    pub holder: String,
    #[serde(default)]
    pub account_no: String,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Deserialize)]
pub struct BankEdit {
    pub expected_ids: Vec<i64>,
    pub rows: Vec<BankRow>,
}

struct OldRow {
    bank: String,
    holder: String,
    no: String,
    is_default: bool,
}

struct ResolvedRow {
    old_id: Option<i64>,
    bank: String,
    holder: String,
    no: String,
    is_default: bool,
    changed: bool,
}

fn enabled_full(c: &Connection, party: i64) -> Result<Vec<(Account, Option<Vec<u8>>)>, String> {
    let mut st = c
        .prepare(
            "SELECT id,bank_name,holder,tail,is_default,account_no_enc FROM party_bank_account
             WHERE party_id=?1 AND enabled=1 ORDER BY is_default DESC,id",
        )
        .map_err(db)?;
    let rows = st
        .query_map([party], |r| Ok((row(r)?, r.get(5)?)))
        .map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

/// 调用方必须已在 write_tx 事务内，且具备 `party.bank` 权限（默认仅站长）。整表保存收款账户：
/// rows 为保存后的全部启用行，旧行 account_no 留空表示保留原号，默认行 holder 留空
/// 表示使用档案名称，新增行 id=null；
/// tail 仅展示，入库尾号一律按号码末四位重取。expected_ids 是加载时的全部启用行 ID，
/// 与当前库不一致即判旧屏拒绝。默认行经 input 三字段写回，由 save_party
/// 自动插入（新建）或 party_bank_changed 触发器自动换新行 ID（换卡）；
/// 附加行有变动或被移除时先停用旧记录再新增加密行，未变动的保留原 ID。
/// 附加账号明文只在本函数内部比对，不进入返回值与审计日志。
pub fn save_with_banks(
    c: &Connection,
    actor: &AuthProfile,
    mut input: crate::orders::PartySaveInput,
    edit: BankEdit,
) -> Result<crate::orders::Party, String> {
    if !crate::rbac::has_permission(c, &actor.role, "party.bank") {
        return Err("需要「维护收款账户」权限（默认仅站长）才能维护收款账户".into());
    }
    let mut expected = std::collections::BTreeSet::new();
    for id in &edit.expected_ids {
        if *id < 1 || !expected.insert(*id) {
            return Err("收款账户快照非法，请刷新档案".into());
        }
    }
    let is_new = input.id.is_none();
    if is_new && !expected.is_empty() {
        return Err("新建档案不应携带收款账户快照，请刷新后重填".into());
    }

    let mut old: HashMap<i64, OldRow> = HashMap::new();
    let mut party_name = String::new();
    if let Some(pid) = input.id {
        let (name, primary) = c
            .query_row(
                "SELECT name,CAST(bank_account_enc AS TEXT) FROM party
                 WHERE id=?1 AND status='active' AND deleted_at IS NULL",
                [pid],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .map_err(db)?
            .ok_or("农户单位不存在或已停用")?;
        party_name = name;
        let primary = primary.unwrap_or_default().trim().to_string();
        let current = enabled_full(c, pid)?;
        if current.len() != expected.len() || current.iter().any(|(a, _)| !expected.contains(&a.id))
        {
            return Err("收款账户已变更，请刷新档案后重新提交".into());
        }
        for (a, blob) in current {
            let no = if a.is_default {
                primary.clone()
            } else if let Some(b) = blob {
                decrypt_account_no(&b)?
            } else {
                String::new()
            };
            old.insert(
                a.id,
                OldRow {
                    bank: a.bank_name,
                    holder: a.holder,
                    no,
                    is_default: a.is_default,
                },
            );
        }
    }
    if let Some(n) = input.name.as_deref().map(str::trim) {
        if !n.is_empty() {
            party_name = n.to_string();
        }
    }

    if !edit.rows.is_empty() && edit.rows.iter().filter(|r| r.is_default).count() != 1 {
        return Err("需恰好保留一个默认收款账户".into());
    }
    let mut claimed: Vec<i64> = Vec::new();
    for r in &edit.rows {
        if let Some(id) = r.id {
            if !old.contains_key(&id) {
                return Err("账户不属于当前农户单位或已停用，请刷新档案".into());
            }
            if claimed.contains(&id) {
                return Err("收款账户提交重复，请刷新档案".into());
            }
            claimed.push(id);
        }
    }

    let mut resolved: Vec<ResolvedRow> = Vec::new();
    let mut numbers: Vec<String> = Vec::new();
    for r in &edit.rows {
        let prev = r.id.and_then(|i| old.get(&i));
        let no = {
            let n = r.account_no.trim();
            if n.is_empty() {
                match prev.map(|p| p.no.as_str()).filter(|s| !s.is_empty()) {
                    Some(s) => s.to_string(),
                    None => return Err("请填写 4 至 40 位数字收款账号".into()),
                }
            } else {
                if !(4..=40).contains(&n.chars().count()) || !n.bytes().all(|b| b.is_ascii_digit())
                {
                    return Err("收款账号需为 4 至 40 位数字".into());
                }
                n.to_string()
            }
        };
        if numbers.contains(&no) {
            return Err("存在重复的收款账号".into());
        }
        numbers.push(no.clone());
        let bank = {
            let b = r.bank_name.trim();
            if b.is_empty() {
                match prev {
                    // 旧行开户行本来就空着，允许继续留空；把已有开户行改空必须显式报错
                    Some(p) if p.bank.trim().is_empty() => String::new(),
                    _ => return Err("请填写开户银行".into()),
                }
            } else {
                b.to_string()
            }
        };
        // 默认户名留空时沿用档案名称，避免附加账户编辑导致默认卡换 ID。
        let holder = if !r.is_default && r.holder.trim().is_empty() {
            party_name.clone()
        } else {
            r.holder.trim().to_string()
        };
        if !r.is_default && holder.is_empty() {
            return Err("请填写收款户名".into());
        }
        // 默认行转为附加必须重建；旧不完整行留空不变时沿用旧记录放行。
        let changed = match prev {
            None => true,
            Some(p) => p.is_default || p.no != no || p.bank != bank || p.holder != holder,
        };
        resolved.push(ResolvedRow {
            old_id: r.id,
            bank,
            holder,
            no,
            is_default: r.is_default,
            changed,
        });
    }

    match resolved.iter().find(|x| x.is_default) {
        Some(d) => {
            input.bank_name = Some(d.bank.clone());
            input.bank_account = Some(d.no.clone());
            input.bank_account_name = Some(d.holder.clone());
        }
        None => {
            input.bank_name = Some(String::new());
            input.bank_account = Some(String::new());
            input.bank_account_name = Some(String::new());
        }
    }

    let saved = crate::orders::save_party(c, actor, input)?;
    let pid = saved.id;
    let old_default_id = old.iter().find(|(_, o)| o.is_default).map(|(i, _)| *i);

    let kept: Vec<i64> = resolved
        .iter()
        .filter(|x| !x.is_default && !x.changed)
        .filter_map(|x| x.old_id)
        .collect();
    let mut post_default_id: Option<i64> = None;
    for (a, _) in enabled_full(c, pid)? {
        if a.is_default {
            post_default_id = Some(a.id);
        } else if !kept.contains(&a.id) {
            disable(c, actor, pid, a.id)?;
        }
    }

    for x in resolved.iter().filter(|x| !x.is_default && x.changed) {
        let digits: Vec<char> = x.no.chars().collect();
        if digits.len() < 4 {
            return Err("原收款账号格式异常，请填写新账号".into());
        }
        let tail: String = digits[digits.len() - 4..].iter().collect();
        c.execute(
            "INSERT INTO party_bank_account(party_id,bank_name,holder,tail,account_no_enc,is_default)
             VALUES(?1,?2,?3,?4,?5,0)",
            params![
                pid,
                x.bank,
                x.holder,
                tail,
                encrypt_account_no(&x.no)?
            ],
        )
        .map_err(db)?;
        audit(
            c,
            actor,
            "party.account.add",
            "party",
            &pid.to_string(),
            Some(&format!("新增收款账户 #{}", c.last_insert_rowid())),
            None,
        );
    }

    if !is_new && post_default_id != old_default_id {
        audit(
            c,
            actor,
            "party.account.default_change",
            "party",
            &pid.to_string(),
            Some(if post_default_id.is_some() {
                "变更默认收款账户"
            } else {
                "停用默认收款账户"
            }),
            None,
        );
    }
    Ok(saved)
}

#[tauri::command]
pub async fn party_bank_list(app: AppHandle, party_id: i64) -> Result<Vec<Account>, String> {
    read_only(&app, move |c| list(c, party_id), "查询收款账户").await
}
#[tauri::command]
pub async fn party_bank_add(app: AppHandle, input: Input) -> Result<(), String> {
    write_tx(
        &app,
        move |c, a| add(c, a, input),
        "party.bank",
        "新增收款账户",
    )
    .await
}
#[tauri::command]
pub async fn party_bank_disable(app: AppHandle, party_id: i64, id: i64) -> Result<(), String> {
    write_tx(
        &app,
        move |c, a| disable(c, a, party_id, id),
        "party.bank",
        "停用收款账户",
    )
    .await
}
