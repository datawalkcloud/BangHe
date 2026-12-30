//! 企业资金账户（payer account，§9.39 `fund_account`，迁移 0056）。
//!
//! 解决「付款时钱从哪个账户出去」：银行转账/现金/微信/支付宝等企业自有账户在这里维护，
//! 付款登记（单笔、批量、按组织、工作台当场结算）由后端在同一事务里按 `payer_account_id`
//! 校验账户（存在、启用、支付方式一致），把账户简称/开户行/户名/尾号四个快照写进
//! `payment_record`；完整账号只以 AES-256-GCM 密文存在 `fund_account.account_no_enc`，
//! 任何列表/详情接口都不回传，只有站长显式「查看完整账号」时按 id 解密并留审计。
//!
//! 业务规则：
//!  - 每种支付方式至多一个启用中的默认账户（DB 部分唯一索引 + 本模块写入前置零）；
//!  - 挂账核销不是实际资金支付，不设资金账户，也不能传付款账户；
//!  - 银行转账必须能解析到一个可用银行账户（显式选择 / 默认 / 唯一可用），否则拒绝；
//!  - 现金/微信/支付宝等：有默认或唯一可用账户自动带出，否则允许未登记；
//!  - 已发生付款的账户只能停用、不能删除、不能更换账号或支付方式（停旧建新）；
//!  - 停用账户即时清零默认标记并禁止新增付款，历史流水按快照照常展示。
//!
//! 密钥：`AppDataDir/fund_account.key`（32 字节，首次启动自动生成，不进备份包）。
//! 恢复旧库到另一台机器时历史尾号/户名快照仍可读，只是完整账号无法解密——因此不把它
//! 作为任何读路径的依赖。

use std::path::Path;
use std::sync::OnceLock;

use aes_gcm::aead::consts::U12;
use aes_gcm::aead::{Aead, Generate};
use aes_gcm::{Aes256Gcm, Key, KeyInit, Nonce};
use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::auth::AuthProfile;
use crate::db::migrate::now_iso;
use crate::orders::{read_only, write_tx};

// 资金账户维护走 `pay.record`（与前端 FundAccountsPage 的 can("pay.record") 同源），
// 查看完整账号走 `setting.write`（前端 can("setting.write")）；每次查看完整账号都进审计。

pub const KEY_FILE: &str = "fund_account.key";
const NONCE_LEN: usize = 12;

static KEY: OnceLock<[u8; 32]> = OnceLock::new();

fn db(e: rusqlite::Error) -> String {
    format!("资金账户读写失败：{e}")
}

// ------------------------------------------------------------------ 账号加密

/// 启动时调用（`db::open_and_migrate`）：读 `fund_account.key`，不存在则生成 32 字节随机密钥。
pub fn init_crypto(app_dir: &Path) -> Result<(), String> {
    if KEY.get().is_some() {
        return Ok(());
    }
    let path = app_dir.join(KEY_FILE);
    let bytes = if path.exists() {
        std::fs::read(&path).map_err(|e| format!("读取资金账户密钥失败：{e}"))?
    } else {
        std::fs::create_dir_all(app_dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
        let generated = Key::<Aes256Gcm>::generate();
        let raw = generated.as_slice().to_vec();
        std::fs::write(&path, &raw).map_err(|e| format!("写入资金账户密钥失败：{e}"))?;
        raw
    };
    if bytes.len() != 32 {
        return Err(format!("资金账户密钥文件损坏（应为 32 字节，实际 {}）", bytes.len()));
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&bytes);
    let _ = KEY.set(key);
    Ok(())
}

/// 测试与极端兜底：进程内若尚未走 `init_crypto`（例如纯库单测），给一把临时内存密钥。
/// 正常桌面启动一定先经 `init_crypto` 从 AppDataDir 载入持久密钥，不会走到这里。
fn current_key() -> [u8; 32] {
    *KEY.get_or_init(|| {
        let k = Key::<Aes256Gcm>::generate();
        let mut out = [0u8; 32];
        out.copy_from_slice(k.as_slice());
        out
    })
}

pub fn encrypt_account_no(plain: &str) -> Result<Vec<u8>, String> {
    let key_bytes = current_key();
    let key = Key::<Aes256Gcm>::from_slice(&key_bytes);
    let cipher = Aes256Gcm::new(key);
    let nonce = Nonce::<U12>::generate();
    let ciphertext = cipher
        .encrypt(&nonce, plain.as_bytes())
        .map_err(|_| "账号加密失败".to_string())?;
    let mut out = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    out.extend_from_slice(nonce.as_slice());
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

pub fn decrypt_account_no(blob: &[u8]) -> Result<String, String> {
    if blob.len() <= NONCE_LEN {
        return Err("账号密文长度异常".into());
    }
    let key_bytes = current_key();
    let key = Key::<Aes256Gcm>::from_slice(&key_bytes);
    let cipher = Aes256Gcm::new(key);
    let nonce = Nonce::<U12>::from_slice(&blob[..NONCE_LEN]);
    let plain = cipher
        .decrypt(nonce, &blob[NONCE_LEN..])
        .map_err(|_| "账号解密失败（密钥与当前库不匹配）".to_string())?;
    String::from_utf8(plain).map_err(|_| "账号密文不是合法 UTF-8".into())
}

// ------------------------------------------------------------------ DTO

#[derive(Debug, Clone, Serialize)]
pub struct FundAccount {
    pub id: i64,
    pub code: String,
    pub name: String,
    pub method_code: String,
    pub method_name: String,
    pub bank_account_type: Option<String>,
    pub bank_name: Option<String>,
    pub account_name: Option<String>,
    /// 只回尾号，完整账号永不进 DTO。
    pub account_tail: Option<String>,
    pub is_default: i64,
    pub enabled: i64,
    pub sort_order: i64,
    pub remark: Option<String>,
    pub created_at: String,
    pub updated_at: Option<String>,
    /// 今日有效付款支出（分）＝该账户下 `reversed=0` 且付款日期为今天的流水合计
    pub today_out_fen: i64,
    /// 本月有效付款支出（分）
    pub month_out_fen: i64,
}

/// 付款时从账户档案读出的快照（写进 `payment_record` 的 4 个 payer_* 列）。
#[derive(Debug, Clone)]
pub struct PayerSnapshot {
    pub id: i64,
    pub name: String,
    pub bank_name: Option<String>,
    pub holder_name: Option<String>,
    pub account_tail: Option<String>,
}

fn map_account_row(r: &Row<'_>) -> rusqlite::Result<FundAccount> {
    Ok(FundAccount {
        id: r.get(0)?,
        code: r.get(1)?,
        name: r.get(2)?,
        method_code: r.get(3)?,
        method_name: r.get(4)?,
        bank_account_type: r.get(5)?,
        bank_name: r.get(6)?,
        account_name: r.get(7)?,
        account_tail: r.get(8)?,
        is_default: r.get(9)?,
        enabled: r.get(10)?,
        sort_order: r.get(11)?,
        remark: r.get(12)?,
        created_at: r.get(13)?,
        updated_at: r.get(14)?,
        today_out_fen: r.get(15)?,
        month_out_fen: r.get(16)?,
    })
}

const SELECT_ACCOUNT: &str = "SELECT fa.id, fa.code, fa.name, fa.method_code, COALESCE(pm.name, fa.method_code),
       fa.bank_account_type, fa.bank_name, fa.account_name, fa.account_tail,
       fa.is_default, fa.enabled, fa.sort_order, fa.remark, fa.created_at, fa.updated_at,
       (SELECT COALESCE(SUM(pr.amount_fen), 0) FROM payment_record pr
         WHERE pr.payer_account_id = fa.id AND pr.reversed = 0 AND substr(pr.paid_at, 1, 10) = ?1)
        + (SELECT COALESCE(SUM(up.amount_fen), 0) FROM fee_payment up
          WHERE up.payer_account_id = fa.id AND up.status = 'normal' AND substr(up.paid_at, 1, 10) = ?1),
       (SELECT COALESCE(SUM(pr.amount_fen), 0) FROM payment_record pr
         WHERE pr.payer_account_id = fa.id AND pr.reversed = 0 AND substr(pr.paid_at, 1, 7) = ?2)
        + (SELECT COALESCE(SUM(up.amount_fen), 0) FROM fee_payment up
          WHERE up.payer_account_id = fa.id AND up.status = 'normal' AND substr(up.paid_at, 1, 7) = ?2)
FROM fund_account fa LEFT JOIN payment_method_def pm ON pm.code = fa.method_code";

fn get_one(c: &Connection, id: i64) -> Result<FundAccount, String> {
    let today = Local::now().format("%Y-%m-%d").to_string();
    let month = Local::now().format("%Y-%m").to_string();
    c.query_row(
        &format!("{SELECT_ACCOUNT} WHERE fa.id = ?3"),
        params![today, month, id],
        map_account_row,
    )
    .optional()
    .map_err(db)?
    .ok_or_else(|| "资金账户不存在或已删除".to_string())
}

pub fn list_accounts(c: &Connection) -> Result<Vec<FundAccount>, String> {
    let today = Local::now().format("%Y-%m-%d").to_string();
    let month = Local::now().format("%Y-%m").to_string();
    let mut stmt = c
        .prepare(&format!(
            "{SELECT_ACCOUNT} ORDER BY COALESCE(pm.sort, 999999), fa.sort_order, fa.enabled DESC, fa.id"
        ))
        .map_err(db)?;
    let rows = stmt
        .query_map(params![today, month], map_account_row)
        .map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

// ------------------------------------------------------------------ 保存校验

#[derive(Debug, Deserialize)]
pub struct FundAccountSaveInput {
    #[serde(default)]
    pub id: Option<i64>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub method_code: String,
    #[serde(default)]
    pub bank_account_type: Option<String>,
    #[serde(default)]
    pub bank_name: Option<String>,
    #[serde(default)]
    pub account_name: Option<String>,
    /// 新增时银行账户必填；修改时留空＝不改账号（已发生付款的账户不允许改号）。
    #[serde(default)]
    pub account_no: Option<String>,
    #[serde(default)]
    pub is_default: Option<bool>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub sort_order: Option<i64>,
    #[serde(default)]
    pub remark: Option<String>,
}

fn clean(s: Option<&str>) -> Option<String> {
    s.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn normalize_account_no(raw: &str) -> String {
    raw.chars().filter(|c| !c.is_whitespace()).collect()
}

fn tail_of(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 4 {
        s.to_string()
    } else {
        chars[chars.len() - 4..].iter().collect()
    }
}

fn referenced(c: &Connection, id: i64) -> Result<bool, String> {
    // 粮款付款与费用付款（原卸货工费）都算「已发生付款」；付款即便已撤销，账户仍不可删或改关键账号信息
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM payment_record WHERE payer_account_id = ?1)
            OR EXISTS(SELECT 1 FROM fee_payment WHERE payer_account_id = ?1)",
        params![id],
        |r| r.get::<_, bool>(0),
    )
    .map_err(db)
}

pub fn save_account(c: &Connection, actor: &AuthProfile, input: FundAccountSaveInput) -> Result<FundAccount, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("请填写账户名称".into());
    }
    let method_code = input.method_code.trim().to_string();
    if method_code.is_empty() {
        return Err("请选择支付方式".into());
    }
    if method_code == "credit_writeoff" {
        return Err("挂账核销不涉及实际资金支付，不能设置资金账户".into());
    }
    let method: Option<(String, String, i64)> = c
        .query_row(
            "SELECT name, kind, is_active FROM payment_method_def WHERE code = ?1",
            params![method_code],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(db)?;
    let Some((_method_name, kind, active)) = method else {
        return Err(format!("支付方式「{method_code}」不存在"));
    };
    if kind != "direct" {
        return Err("资金账户只能绑定实际支付渠道（直付方式）".into());
    }
    // 已存在行：若该账户已发生付款且本次要换支付方式，先拦（停旧建新）。
    let cur = match input.id {
        Some(id) => Some(get_one(c, id)?),
        None => None,
    };
    if let Some(ref cur) = cur {
        if cur.method_code != method_code && referenced(c, cur.id)? {
            return Err("该资金账户已发生付款，不能修改支付方式；请停用旧账户后新建".into());
        }
        if cur.method_code == method_code && active != 1 {
            return Err(format!("支付方式「{}」已停用，不能继续维护该方式的资金账户", cur.method_name));
        }
    } else if active != 1 {
        return Err(format!("支付方式「{}」已停用，不能新增该方式的资金账户", _method_name));
    }

    // 同名（不区分大小写）不允许：付款下拉与按账户统计会分不清。
    let dup_name: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM fund_account WHERE name = ?1 COLLATE NOCASE AND id <> COALESCE(?2, -1))",
            params![name, input.id],
            |r| r.get::<_, bool>(0),
        )
        .map_err(db)?;
    if dup_name {
        return Err("已有同名资金账户，请换一个名称".into());
    }

    let is_bank = method_code == "bank";
    let existing_type = cur.as_ref().and_then(|r| r.bank_account_type.clone());
    let existing_bank = cur.as_ref().and_then(|r| r.bank_name.clone());
    let existing_holder = cur.as_ref().and_then(|r| r.account_name.clone());
    let existing_tail = cur.as_ref().and_then(|r| r.account_tail.clone());
    let existing_method = cur.as_ref().map(|r| r.method_code.clone());

    let (bank_account_type, bank_name, account_name, account_tail) = if is_bank {
        let btype = clean(input.bank_account_type.as_deref()).or_else(|| {
            // 仅在「账户本来就是银行的且本次没传账户性质」时沿用；切换成银行必须显式传。
            if existing_method.as_deref() == Some("bank") { existing_type.clone() } else { None }
        });
        let Some(btype) = btype else {
            return Err("银行账户请选择账户性质（基本户/一般户/专用户/临时户/其他）".into());
        };
        if !crate::domain::enums::FundAccountType::VALUES.contains(&btype.as_str()) {
            return Err("账户性质不在值域内（基本户/一般户/专用户/临时户/其他）".into());
        }
        let bank = clean(input.bank_name.as_deref()).or(existing_bank);
        let Some(bank) = bank else {
            return Err("银行账户请填写开户银行及支行全称".into());
        };
        let holder = clean(input.account_name.as_deref()).or(existing_holder);
        let Some(holder) = holder else {
            return Err("银行账户请填写开户户名".into());
        };
        let tail = (Some(btype), Some(bank), Some(holder), existing_tail);
        tail
    } else {
        if clean(input.bank_account_type.as_deref()).is_some() {
            return Err("只有银行账户需要选择账户性质".into());
        }
        (
            None,
            clean(input.bank_name.as_deref()),
            clean(input.account_name.as_deref()),
            existing_tail,
        )
    };

    // 账号：新增银行账户必填；修改时有输入则比对/重写，无输入沿用现值。
    // `enc_op`: None=沿用，Some(None)=清空（换到非银行方式），Some(Some(bytes))=写入新密文。
    let method_changed = existing_method.as_deref().map(|m| m != method_code).unwrap_or(false);
    let account_no_in = clean(input.account_no.as_deref()).map(|s| normalize_account_no(&s));
    let mut account_tail = account_tail;
    let mut enc_op: Option<Option<Vec<u8>>> = None;
    match (&cur, &account_no_in) {
        (None, Some(no)) => {
            if is_bank {
                if no.len() < 4 || no.len() > 32 || !no.chars().all(|c| c.is_ascii_digit()) {
                    return Err("银行账号应为 4~32 位数字".into());
                }
                account_tail = Some(tail_of(&no));
                enc_op = Some(Some(encrypt_account_no(&no)?));
            } else if no.chars().count() >= 4 {
                account_tail = Some(tail_of(&no));
                enc_op = Some(Some(encrypt_account_no(&no)?));
            } else {
                return Err("账号（尾号）至少填写 4 位".into());
            }
        }
        (None, None) => {
            if is_bank {
                return Err("银行账户请填写完整账号".into());
            }
        }
        (Some(cur_row), Some(no)) => {
            if referenced(c, cur_row.id)? {
                // 已发生付款：只能沿用原账号；解出原号逐字比对，尾号相同但换了卡也不行。
                let blob: Option<Vec<u8>> = c
                    .query_row("SELECT account_no_enc FROM fund_account WHERE id = ?1", params![cur_row.id], |r| r.get(0))
                    .optional()
                    .map_err(db)?
                    .flatten();
                let same = blob
                    .as_deref()
                    .and_then(|b| decrypt_account_no(b).ok())
                    .map(|old| normalize_account_no(&old) == *no)
                    .unwrap_or(false);
                if !same {
                    return Err("该资金账户已发生付款，不能直接更换账号；请停用旧账户后新建".into());
                }
            } else {
                if is_bank {
                    if no.len() < 4 || no.len() > 32 || !no.chars().all(|c| c.is_ascii_digit()) {
                        return Err("银行账号应为 4~32 位数字".into());
                    }
                    account_tail = Some(tail_of(&no));
                    enc_op = Some(Some(encrypt_account_no(&no)?));
                } else if no.chars().count() >= 4 {
                    account_tail = Some(tail_of(&no));
                    enc_op = Some(Some(encrypt_account_no(&no)?));
                } else {
                    return Err("账号（尾号）至少填写 4 位".into());
                }
            }
        }
        (Some(cur_row), None) => {
            if method_changed {
                if is_bank {
                    return Err("更换支付方式为银行转账后请重新填写完整账号".into());
                }
                // 从银行/其它方式换到非银行方式且没填账号：旧账号密文与尾号不再适用，一并清空。
                account_tail = None;
                enc_op = Some(None);
            } else if is_bank {
                // 银行账户已有密文直接沿用；没有（历史/异常行）必须补填。
                let has_enc: bool = c
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM fund_account WHERE id = ?1 AND account_no_enc IS NOT NULL AND length(account_no_enc) > 0)",
                        params![cur_row.id],
                        |r| r.get::<_, bool>(0),
                    )
                    .map_err(db)?;
                if !has_enc {
                    return Err("银行账户请填写完整账号".into());
                }
                if cur_row.account_tail.is_none() || cur_row.account_tail.as_deref().map(|t| t.len() != 4).unwrap_or(true) {
                    return Err("银行账户缺少四位尾号，请重新填写完整账号".into());
                }
            }
        }
    }

    // 修改时缺省字段＝保持原值（部分更新语义）；新建时默认启用、非默认。
    let enabled = match (input.enabled, &cur) {
        (Some(b), _) => b,
        (None, Some(c)) => c.enabled == 1,
        (None, None) => true,
    };
    let mut want_default = match (input.is_default, &cur) {
        (Some(b), _) => b,
        (None, Some(c)) => c.is_default == 1,
        (None, None) => false,
    };
    if want_default && !enabled {
        if input.is_default == Some(true) {
            return Err("停用中的账户不能设为默认账户".into());
        }
        // 停用默认账户：默认标记随之清零（CHECK is_default = 0 OR enabled = 1）
        want_default = false;
    }

    let now = now_iso();
    let remark = clean(input.remark.as_deref());
    match cur {
        Some(cur) => {
            // 默认标记：显式 true 先清同方式其它默认；停用时必须清零。
            let is_default = if !enabled { 0 } else { want_default as i64 };
            if is_default == 1 {
                c.execute(
                    "UPDATE fund_account SET is_default = 0 WHERE method_code = ?1 AND id <> ?2 AND is_default = 1",
                    params![method_code, cur.id],
                )
                .map_err(db)?;
            }
            let (enc_flag, enc_val): (i64, Option<Vec<u8>>) = match &enc_op {
                None => (0, None),
                Some(None) => (1, None),
                Some(Some(v)) => (1, Some(v.clone())),
            };
            let sort = input.sort_order.unwrap_or(cur.sort_order);
            c.execute(
                "UPDATE fund_account SET code = COALESCE(?2, code), name = ?3, method_code = ?4,
                        bank_account_type = ?5, bank_name = ?6, account_name = ?7,
                        account_no_enc = CASE WHEN ?16 = 1 THEN ?8 ELSE account_no_enc END,
                        account_tail = ?9,
                        is_default = ?10, enabled = ?11, sort_order = ?12, remark = ?13,
                        updated_at = ?14, updated_by = ?15
                 WHERE id = ?1",
                params![
                    cur.id,
                    clean(input.code.as_deref()),
                    name,
                    method_code,
                    bank_account_type,
                    bank_name,
                    account_name,
                    enc_val,
                    account_tail,
                    is_default,
                    enabled as i64,
                    sort,
                    remark,
                    now,
                    actor.id,
                    enc_flag,
                ],
            )
            .map_err(db)?;
            let updated = get_one(c, cur.id)?;
            crate::system::try_audit(c, actor, "fund_account.update", "fund_account", &updated.code, "修改资金账户")?;
            Ok(updated)
        }
        None => {
            let code = match clean(input.code.as_deref()) {
                Some(code) => {
                    if code.chars().any(char::is_whitespace) {
                        return Err("账户编码不能包含空白字符".into());
                    }
                    let dup: bool = c
                        .query_row("SELECT EXISTS(SELECT 1 FROM fund_account WHERE code = ?1)", params![code], |r| r.get::<_, bool>(0))
                        .map_err(db)?;
                    if dup {
                        return Err(format!("账户编码「{code}」已存在"));
                    }
                    code
                }
                None => {
                    let mut n: i64 = c
                        .query_row(
                            "SELECT COALESCE(MAX(CAST(substr(code, 3) AS INTEGER)), 0) FROM fund_account WHERE code GLOB 'ZJ[0-9]*'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or(0);
                    loop {
                        n += 1;
                        let candidate = format!("ZJ{n:03}");
                        let exists: bool = c
                            .query_row("SELECT EXISTS(SELECT 1 FROM fund_account WHERE code = ?1)", params![candidate], |r| r.get::<_, bool>(0))
                            .map_err(db)?;
                        if !exists {
                            break candidate;
                        }
                    }
                }
            };
            if want_default {
                c.execute(
                    "UPDATE fund_account SET is_default = 0 WHERE method_code = ?1 AND is_default = 1",
                    params![method_code],
                )
                .map_err(db)?;
            }
            let sort = input.sort_order.unwrap_or_else(|| {
                c.query_row(
                    "SELECT COALESCE(MAX(sort_order), 0) + 10 FROM fund_account WHERE method_code = ?1",
                    params![method_code],
                    |r| r.get(0),
                )
                .unwrap_or(0)
            });
            c.execute(
                "INSERT INTO fund_account (code, name, method_code, bank_account_type, bank_name, account_name,
                    account_no_enc, account_tail, is_default, enabled, sort_order, remark,
                    created_at, created_by, updated_at, updated_by)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?13, ?14)",
                params![
                    code,
                    name,
                    method_code,
                    bank_account_type,
                    bank_name,
                    account_name,
                    enc_op.and_then(|o| o),
                    account_tail,
                    want_default as i64,
                    enabled as i64,
                    sort,
                    remark,
                    now,
                    actor.id,
                ],
            )
            .map_err(db)?;
            let id = c.last_insert_rowid();
            let created = get_one(c, id)?;
            crate::system::try_audit(c, actor, "fund_account.create", "fund_account", &created.code, "新增资金账户")?;
            Ok(created)
        }
    }
}

// ------------------------------------------------------------------ 启停 / 默认 / 删除 / 查看

pub fn set_active(c: &Connection, actor: &AuthProfile, id: i64, active: bool) -> Result<FundAccount, String> {
    let cur = get_one(c, id)?;
    if active && cur.method_code != "credit_writeoff" {
        // 重新启用前支付方式必须仍可用。
        let method_active: bool = c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM payment_method_def WHERE code = ?1 AND is_active = 1 AND kind = 'direct')",
                params![cur.method_code],
                |r| r.get::<_, bool>(0),
            )
            .map_err(db)?;
        if !method_active {
            return Err(format!("支付方式「{}」已停用，不能启用该账户", cur.method_name));
        }
    }
    if active {
        c.execute(
            "UPDATE fund_account SET enabled = 1, updated_at = ?2, updated_by = ?3 WHERE id = ?1",
            params![id, now_iso(), actor.id],
        )
        .map_err(db)?;
    } else {
        // 停用必须同时清默认标记：满足 CHECK (is_default = 0 OR enabled = 1)，也防止默认账户缺席引用。
        c.execute(
            "UPDATE fund_account SET enabled = 0, is_default = 0, updated_at = ?2, updated_by = ?3 WHERE id = ?1",
            params![id, now_iso(), actor.id],
        )
        .map_err(db)?;
    }
    let updated = get_one(c, id)?;
    crate::system::try_audit(
        c,
        actor,
        if active { "fund_account.enable" } else { "fund_account.disable" },
        "fund_account",
        &cur.code,
        if active { "启用资金账户" } else { "停用资金账户" },
    )?;
    Ok(updated)
}

pub fn set_default(c: &Connection, actor: &AuthProfile, id: i64) -> Result<FundAccount, String> {
    let cur = get_one(c, id)?;
    if cur.enabled != 1 {
        return Err("停用中的账户不能设为默认账户，请先启用".into());
    }
    c.execute(
        "UPDATE fund_account SET is_default = 0 WHERE method_code = ?1 AND id <> ?2 AND is_default = 1",
        params![cur.method_code, id],
    )
    .map_err(db)?;
    c.execute(
        "UPDATE fund_account SET is_default = 1, updated_at = ?2, updated_by = ?3 WHERE id = ?1",
        params![id, now_iso(), actor.id],
    )
    .map_err(db)?;
    let updated = get_one(c, id)?;
    crate::system::try_audit(c, actor, "fund_account.default", "fund_account", &cur.code, "设为该支付方式默认账户")?;
    Ok(updated)
}

pub fn remove_account(c: &Connection, actor: &AuthProfile, id: i64) -> Result<String, String> {
    let cur = get_one(c, id)?;
    if referenced(c, id)? {
        return Err("该资金账户已发生付款，只能停用，不能删除".into());
    }
    c.execute("DELETE FROM fund_account WHERE id = ?1", params![id]).map_err(db)?;
    crate::system::try_audit(c, actor, "fund_account.delete", "fund_account", &cur.code, "删除资金账户")?;
    Ok(cur.code)
}

/// 站长显式查看完整账号：按 id 解密并留审计（列表接口永不回传完整账号）。
pub fn reveal_account(c: &Connection, actor: &AuthProfile, id: i64) -> Result<String, String> {
    let cur = get_one(c, id)?;
    let blob: Option<Vec<u8>> = c
        .query_row("SELECT account_no_enc FROM fund_account WHERE id = ?1", params![id], |r| r.get(0))
        .optional()
        .map_err(db)?
        .flatten();
    let Some(blob) = blob else {
        return Err(format!("资金账户「{}」没有登记完整账号", cur.name));
    };
    let plain = decrypt_account_no(&blob)?;
    crate::system::try_audit(c, actor, "fund_account.reveal", "fund_account", &cur.code, "查看完整账号")?;
    Ok(plain)
}

// ------------------------------------------------------------------ 付款时解析（后端权威）

fn load_enabled_candidates(c: &Connection, method: &str) -> Result<Vec<(i64, i64)>, String> {
    let mut stmt = c
        .prepare(
            "SELECT id, is_default FROM fund_account
              WHERE method_code = ?1 AND enabled = 1
              ORDER BY is_default DESC, sort_order, id",
        )
        .map_err(db)?;
    let rows = stmt
        .query_map(params![method], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(db)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(db)
}

/// 解析本次付款使用的我方账户：校验 + 读快照。所有付款入口（单笔/批量/按组织/当场结算）
/// 都必须在同一写事务里调用它，禁止信任前端传的名称或尾号。
///
/// 规则：
///  - `credit_writeoff`（挂账核销）不是实际资金支付：不得传账户，一律 `None`；
///  - 传了 `requested`：账户必须存在、启用、且 `method_code` 与付款方式一致；
///  - 未传：有启用中的默认账户则带出默认；没有默认但只有唯一可用账户则自动选中；
///    银行转账仍没有可解析账户 → 拒绝；其它方式允许 `None`（历史未登记账户口径）。
pub fn resolve_payer(c: &Connection, method: &str, requested: Option<i64>) -> Result<Option<PayerSnapshot>, String> {
    if method == "credit_writeoff" {
        if requested.is_some() {
            return Err("挂账核销不涉及实际资金支付，不能选择付款账户".into());
        }
        return Ok(None);
    }
    let chosen_id = match requested {
        Some(id) => Some(id),
        None => {
            let candidates = load_enabled_candidates(c, method)?;
            if let Some((id, _)) = candidates.iter().find(|(_, is_def)| *is_def == 1) {
                Some(*id)
            } else if candidates.len() == 1 {
                Some(candidates[0].0)
            } else if method == "bank" {
                if candidates.is_empty() {
                    return Err("银行转账必须选择付款账户，请先到「资金账户」维护银行账户".into());
                }
                return Err("银行转账必须明确选择付款账户".into());
            } else {
                None
            }
        }
    };
    let Some(id) = chosen_id else {
        return Ok(None);
    };
    type RowT = (i64, String, String, Option<String>, Option<String>, Option<String>, i64);
    let row: Option<RowT> = c
        .query_row(
            "SELECT id, name, method_code, bank_name, account_name, account_tail, enabled
               FROM fund_account WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .optional()
        .map_err(db)?;
    let Some((id, name, method_code, bank_name, holder_name, account_tail, enabled)) = row else {
        return Err("付款账户不存在或已删除，请刷新后重新选择".into());
    };
    if enabled != 1 {
        return Err(format!("付款账户「{name}」已停用，不能用于新增付款"));
    }
    if method_code != method {
        let method_name: String = c
            .query_row(
                "SELECT COALESCE((SELECT name FROM payment_method_def WHERE code = ?1), ?1)",
                params![method_code],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| method_code.clone());
        return Err(format!(
            "付款账户「{name}」是「{method_name}」账户，与当前支付方式不匹配"
        ));
    }
    Ok(Some(PayerSnapshot {
        id,
        name,
        bank_name: bank_name.filter(|s| !s.trim().is_empty()),
        holder_name: holder_name.filter(|s| !s.trim().is_empty()),
        account_tail: account_tail.filter(|s| !s.trim().is_empty()),
    }))
}

// ------------------------------------------------------------------ Tauri 命令

#[tauri::command]
pub async fn fund_account_list(app: AppHandle) -> Result<Vec<FundAccount>, String> {
    read_only(&app, |c| list_accounts(c), "资金账户读取").await
}

#[tauri::command]
pub async fn fund_account_save(app: AppHandle, input: FundAccountSaveInput) -> Result<FundAccount, String> {
    write_tx(&app, move |c, a| save_account(c, a, input), "pay.record", "保存资金账户").await
}

#[tauri::command]
pub async fn fund_account_set_active(app: AppHandle, id: i64, active: bool) -> Result<FundAccount, String> {
    write_tx(&app, move |c, a| set_active(c, a, id, active), "pay.record", "启停资金账户").await
}

#[tauri::command]
pub async fn fund_account_set_default(app: AppHandle, id: i64) -> Result<FundAccount, String> {
    write_tx(&app, move |c, a| set_default(c, a, id), "pay.record", "设置默认资金账户").await
}

#[tauri::command]
pub async fn fund_account_delete(app: AppHandle, id: i64) -> Result<String, String> {
    write_tx(&app, move |c, a| remove_account(c, a, id), "pay.record", "删除资金账户").await
}

#[tauri::command]
pub async fn fund_account_reveal(app: AppHandle, id: i64) -> Result<String, String> {
    write_tx(&app, move |c, a| reveal_account(c, a, id), "setting.write", "查看完整账号").await
}
