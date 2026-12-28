//! 农户签约与粮款代发（03 §9.37/§9.38；briefs/农户签约与粮款代发-产品规划.md 首期）
//!
//! 一句话：把「这笔粮款最终交给谁」从「这笔钱走哪个支付方式」里拆出来。
//! 旧口径（§9.34）把一个村集体建成 `payment_method_def` 的一行代收叶子，
//! 于是「主体」「渠道」「关系」三件事挤在同一列上：一个县几十个村集体就得建几十种
//! 支付方式，而「这户到底和谁签了约、签的哪一期」在库里**一个字都没有**。
//! 本模块补的是那一份缺失的事实：
//!  - [`disbursement_org`]（§9.37）＝一个档案的**代发资格**，账户三件套仍留在 `party`，不复制；
//!  - [`party_disbursement_contract`]（§9.38）＝一次**签约**（生效/到期日、协议编号、终止与经办）；
//!  - 单据侧的归属写在 `settlement.payee_choice/payee_party_id/contract_id`（§9.16），
//!    钱的实际去向写在 `payment_record.payee_party_id/payee_purpose`（§9.18），
//!    登记付款那条路在 [`crate::settlements::pay_org_batch`]，本模块只管资格、签约与读。
//!
//! 沿用仓库规矩：DTO 与 `src/mock/types.ts` 逐字一致、snake_case 直传、
//! 业务校验回中文短句、写入走事务并落审计、岗位闸门以会话为准。
//!
//! 三条**刻意不做**的事（别顺手补，规划文档 §交付顺序 把它排在首期之外）：
//!  1. 不建发放回执表——首期只有粮站登记付款，「组织有没有把钱发到户」在库里就是**无记录**，
//!     不能拿空表或状态列把它伪装成「未核实」以外的任何东西（§业务规则 6：未收到回执时，
//!     不能推断农户已收到或尚未收到）。
//!  2. 不自动生成签约——0052 把旧代收主体启用成组织，但「旧默认值、同名文本、历史收款记录」
//!     都不能证明签过约（§存量升级），所以只出现在待核对名单里等人确认。
//!  3. 不让签约成为录单闸——未签约的农户照常售粮、当场结清（§页面与操作：未签约时不增加录单步骤）。

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::auth::AuthProfile;
use crate::orders::{audit, load_settlement_by_id, read_only, write_tx, Settlement};

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

/// 「今天」的对外口径（付款登记那侧按实际付款日核对协议，必须与本模块同一个"今天"）。
pub fn today_str() -> String {
    today()
}

/// 岗位闸门（§业务规则 7 的分工）：
///  - 代发资格、组织收款账户、异常复核＝站长；
///  - 维护签约＝站长 + 登记员（现场建档案的就是那一位）；
///  - 登记付款走 `pay.record`，指定收款方走 `disburse.designate`（RBAC 权限点，出厂默认同旧岗位集）。
// 代发资格 `disburse.org`、代发签约 `disburse.contract` 均为 RBAC 权限点，可在岗位权限矩阵里自定义。

/// 日期串必须是 `YYYY-MM-DD`（粮站本地日期，与 `weigh_order.business_date` 同形制）。
/// 不接 `2026-1-5` 这种手打形状：区间比较全靠字典序，一位之差就能把「已生效」读成「未生效」。
fn valid_date(tag: &str, raw: &str) -> Result<(), String> {
    let bytes = raw.as_bytes();
    let shaped = raw.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && raw
            .chars()
            .enumerate()
            .all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() });
    if !shaped {
        return Err(format!("{tag}请按 2026-01-05 这种年月日格式填写"));
    }
    // 还要是**真实日历日**：2027-02-30 这种格式对但不存在的日期必须拒（P1-17，否则有效期永远匹配不上）。
    chrono::NaiveDate::parse_from_str(raw, "%Y-%m-%d").map_err(|_| format!("{tag}不是一个真实存在的日期"))?;
    Ok(())
}

/// 账号尾号：末四位（去掉空格与 `-`）。**只出尾号，完整账号不经任何读路径出门**
/// ——分户清单与付款页要的只是「打给哪一个账户」（§页面与操作 登记付款行），
/// 全号在档案页本来就看得见，不必在这里再造一条外流通道。
fn account_tail(raw: Option<&String>) -> Option<String> {
    let digits: String = raw?
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    if digits.is_empty() {
        return None;
    }
    let chars: Vec<char> = digits.chars().collect();
    let n = chars.len().min(4);
    Some(chars[chars.len() - n..].iter().collect())
}

/// 「有效」＝在册（`status='active'`）**且**按某一天落在生效区间内（两端含当日）。
/// 这一句在库里只此一份写法：农户端、组织端、结算与付款核对都必须同一个口径，
/// 否则会出现「档案页说签着、付款页说没签」——那是钱的事。
const CONTRACT_EFFECTIVE_ON: &str =
    "c.status = 'active' AND c.effective_date <= ? AND (c.expiry_date IS NULL OR c.expiry_date >= ?)";

// ------------------------------------------------------------------ 输出结构

/// 代发组织一行（列表 + 详情头）。`pending_fen` / `paid_fen` 是「两个用途分别统计」里
/// 的**受托**那一半，`own_unpaid_fen` 是它自己售粮那一半（§页面与操作 组织详情行）。
#[derive(Debug, Serialize)]
pub struct OrgRow {
    pub id: i64,
    pub party_id: i64,
    pub name: String,
    pub code: String,
    pub party_type: String,
    pub township: Option<String>,
    pub village: Option<String>,
    pub bank_name: Option<String>,
    pub bank_account_name: Option<String>,
    /// 收款账户尾号（掩码后），付款页展示用
    pub account_tail: Option<String>,
    pub status: String,
    pub remark: Option<String>,
    pub created_at: String,
    /// 今天有效签约的户数
    pub contract_count: i64,
    /// 其中「缺依据」的户数：在册但档案里还挂着旧默认代收码，等着核对
    pub pending_review_count: i64,
    /// 受托代付的未清合计（已指定本组织的单，§业务规则 6）
    pub pending_fen: i64,
    /// 受托代付的未清单据张数
    pub pending_count: i64,
    /// 期间已付给本组织（按实际收款方与付款时间汇总，不含农户之间的流转）
    pub paid_fen: i64,
    /// 期间已付笔数
    pub paid_count: i64,
    /// 本组织自己售粮挂着的未清额（与代发无关，两个用途分别统计）
    pub own_unpaid_fen: i64,
}

/// 一份签约（组织端与农户端读的是同一行，字段完全一致）。
#[derive(Debug, Serialize)]
pub struct ContractRow {
    pub id: i64,
    pub farmer_party_id: i64,
    pub farmer_name: String,
    pub farmer_code: String,
    pub org_party_id: i64,
    pub org_name: String,
    pub effective_date: String,
    pub expiry_date: Option<String>,
    pub agreement_no: Option<String>,
    /// 在册状态（`active`/`terminated`）：到期不翻这一列
    pub status: String,
    /// 按今天现算的档：`pending`（还没生效）/`active`/`expired`/`terminated`
    pub state: String,
    pub terminated_at: Option<String>,
    pub terminate_reason: Option<String>,
    pub remark: Option<String>,
    pub created_at: String,
    pub created_by_name: String,
    /// 该农户挂在**这一家组织**名下的代发未清合计（组织页签里给；农户履历里为 0）。
    /// 只统计已指定该组织的单——待确认那批不算任何组织的待付（§业务规则 6）。
    pub pending_fen: i64,
}

/// 待付清单的一行（一张结算单）。`contract_state` 把 §业务规则 4 的「协议失效要暂停并提示复核」
/// 直接带在行上，界面不必再问一次。
#[derive(Debug, Serialize)]
pub struct OrgPendingRow {
    pub settlement_id: i64,
    pub settle_no: String,
    pub party_id: i64,
    pub party_name: String,
    pub party_code: String,
    pub business_date: String,
    pub settled_at: String,
    pub order_count: i64,
    pub payable_fen: i64,
    pub paid_fen: i64,
    pub unpaid_fen: i64,
    /// 已指定本组织＝`true`；推荐但未指定＝`false`（进 `suggest` 那一堆，不计入组织待付）
    pub designated: bool,
    /// 依据：`designated`（单上已指定）/`active`（今天有约）/`expired`（约已过期）/`none`（无约）
    pub basis: String,
    /// 旧口径的代收票（只有 agency_method_code）：只读兼容，不在这里付
    pub legacy: bool,
}

#[derive(Debug, Serialize)]
pub struct OrgPendingResult {
    pub org: OrgRow,
    /// 已指定该组织的未清单据——组织待付只计这些
    pub designated: Vec<OrgPendingRow>,
    /// 该组织与农户之间有有效约、但单据还没指定收款方的：待确认，不计入任何组织待付
    pub suggest: Vec<OrgPendingRow>,
}

/// 一次组织汇款（按 `batch_no` 归组）在「付款记录」页签里的一行。
#[derive(Debug, Serialize)]
pub struct OrgBatchRow {
    pub batch_no: Option<String>,
    pub paid_at: String,
    pub method: String,
    pub method_name: String,
    pub trade_no: Option<String>,
    pub pay_no_first: String,
    pub total_fen: i64,
    pub party_count: i64,
    pub settle_count: i64,
    pub account_tail: Option<String>,
    pub reversed: i64,
}

/// 分户清单的一行（§页面与操作 末段：按组织和汇总单号出具）。
/// **不含身份证号、手机号与完整账号**——这一份是要印出来给村里签收的。
#[derive(Debug, Serialize)]
pub struct BreakdownRow {
    pub pay_no: String,
    pub batch_no: Option<String>,
    pub paid_at: String,
    pub party_id: i64,
    pub party_name: String,
    pub party_code: String,
    pub settle_no: String,
    pub order_no_first: Option<String>,
    pub amount_fen: i64,
    pub remaining_fen: i64,
    pub method: String,
    pub method_name: String,
    pub trade_no: Option<String>,
    /// 实际收款方（＝组织全称）。凭证上「售粮人 / 实际收款方 / 支付渠道」分三列印，
    /// 靠的就是这一列与 `party_name` 各说各话——不许把「农户本人已收款」印在付给组织的单上。
    pub payee_name: String,
}

/// 存量待核对的一行：农户挂着旧「默认代收方式」，但库里查不到一份签约。
#[derive(Debug, Serialize)]
pub struct ReconcileRow {
    pub party_id: i64,
    pub name: String,
    pub code: String,
    pub org_party_id: i64,
    pub org_name: String,
    pub method_code: String,
    pub method_name: String,
    pub unpaid_fen: i64,
    pub unpaid_count: i64,
}

#[derive(Debug, Deserialize)]
pub struct ReconcileConfirmItem {
    pub farmer_party_id: i64,
    pub org_party_id: i64,
    /// 批量确认生效日（现场通常填「今年收粮第一天」或协议首页那个日期）
    pub effective_date: String,
}

#[derive(Debug, Serialize)]
pub struct ReconcileSkip {
    pub farmer_party_id: i64,
    pub farmer_name: String,
    pub reason: String,
}

#[derive(Debug, Serialize)]
pub struct ReconcileResult {
    pub created: i64,
    pub skipped: Vec<ReconcileSkip>,
    /// 确认后仍待核对的户数（供界面收尾提示）
    pub remaining: i64,
}

#[derive(Debug, Serialize)]
pub struct OrgOption {
    pub party_id: i64,
    pub name: String,
    pub township: Option<String>,
    pub village: Option<String>,
    pub account_tail: Option<String>,
    pub bank_name: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct RegionRow {
    pub township: Option<String>,
    pub village: Option<String>,
    pub org_count: i64,
}

// ---------------------------------------------------------------------- 读：组织

const ORG_SELECT: &str = "SELECT d.id, d.party_id, p.name, COALESCE(p.code, ''), p.party_type,
        d.township, d.village, p.bank_name, p.bank_account_name, CAST(p.bank_account_enc AS TEXT),
        d.status, d.remark, d.created_at
    FROM disbursement_org d JOIN party p ON p.id = d.party_id";

fn map_org_head(r: &rusqlite::Row<'_>) -> rusqlite::Result<(i64, i64, String, String, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, String, Option<String>, String)> {
    Ok((
        r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?,
        r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?,
        r.get(10)?, r.get(11)?, r.get(12)?,
    ))
}

/// 一家组织的统计口径。`paid_from`/`paid_to` 只管「期间已付」那一栏（含端点，日期前缀比对），
/// 待付那一栏**不按期间**——欠多少钱是余额，不是流量。
fn org_row(conn: &Connection, head: (i64, i64, String, String, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, String, Option<String>, String), paid_from: Option<&str>, paid_to: Option<&str>) -> Result<OrgRow, String> {
    let (id, party_id, name, code, party_type, township, village, bank_name, bank_account_name, account, status, remark, created_at) = head;
    let contract_count: i64 = conn
        .query_row(
            &format!("SELECT COUNT(DISTINCT c.farmer_party_id) FROM party_disbursement_contract c WHERE c.org_party_id = ?1 AND {CONTRACT_EFFECTIVE_ON}"),
            params![party_id, today(), today()],
            |r| r.get(0),
        )
        .map_err(|e| format!("统计签约户数失败：{e}"))?;
    let pending_review_count: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT c.farmer_party_id)
               FROM party_disbursement_contract c
               JOIN party p ON p.id = c.farmer_party_id
              WHERE c.org_party_id = ?1 AND c.status = 'active' AND p.default_agency_method_code IS NOT NULL",
            params![party_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("统计待核对户数失败：{e}"))?;
    let (pending_fen, pending_count): (i64, i64) = conn
        .query_row(
            "SELECT COALESCE(SUM(s.payable_fen - s.paid_fen), 0), COUNT(*)
               FROM settlement s
              WHERE s.payee_choice = 'org' AND s.payee_party_id = ?1
                AND s.status = 'normal' AND s.payment_status <> 'paid'",
            params![party_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| format!("统计代发待付失败：{e}"))?;
    let (paid_fen, paid_count) = paid_range(conn, party_id, paid_from, paid_to)?;
    let own_unpaid_fen: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(s.payable_fen - s.paid_fen), 0)
               FROM settlement s
              WHERE s.party_id = ?1 AND s.status = 'normal' AND s.payment_status <> 'paid'
                AND COALESCE(s.payee_choice, 'unset') <> 'org'",
            params![party_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("统计本组织自售未清失败：{e}"))?;
    Ok(OrgRow {
        id,
        party_id,
        name,
        code,
        party_type,
        township,
        village,
        bank_name,
        bank_account_name,
        account_tail: account_tail(account.as_ref()),
        status,
        remark,
        created_at,
        contract_count,
        pending_review_count,
        pending_fen,
        pending_count,
        paid_fen,
        paid_count,
        own_unpaid_fen,
    })
}

fn paid_range(conn: &Connection, org_party_id: i64, from: Option<&str>, to: Option<&str>) -> Result<(i64, i64), String> {
    let (fen, cnt) = conn
        .query_row(
            "SELECT COALESCE(SUM(r.amount_fen), 0), COUNT(*)
               FROM payment_record r
              WHERE r.payee_party_id = ?1 AND r.reversed = 0 AND r.payee_purpose = 'agency'
                AND (?2 IS NULL OR substr(r.paid_at, 1, 10) >= ?2)
                AND (?3 IS NULL OR substr(r.paid_at, 1, 10) <= ?3)",
            params![org_party_id, blank_to_none(from).as_deref(), blank_to_none(to).as_deref()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| format!("统计期间已付失败：{e}"))?;
    Ok((fen, cnt))
}

/// 空白串与 `all` 都是「不限」——与 `list_parties` 的口径一致，界面下拉常拿这两个值兜底。
fn blank_to_none(v: Option<&str>) -> Option<String> {
    v.map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
        .map(str::to_string)
}

/// 组织列表。默认只列启用中的（规划文档：默认展示村集体经济组织），
/// 带 `status='disabled'` 或 `'all'` 才把停用的翻出来。
/// 关键字命中全称/档案号/乡镇/村——站长手上往往只有「三桥村那个组织」这一句。
pub fn list_orgs(
    conn: &Connection,
    keyword: &str,
    township: Option<&str>,
    village: Option<&str>,
    status: Option<&str>,
    paid_from: Option<&str>,
    paid_to: Option<&str>,
) -> Result<Vec<OrgRow>, String> {
    let kw = keyword.trim().to_lowercase();
    let status = match status {
        Some("disabled") => Some("disabled"),
        Some("all") => None,
        _ => Some("active"),
    };
    let sql = format!(
        "{ORG_SELECT} WHERE p.deleted_at IS NULL AND (?1 IS NULL OR d.status = ?1) \
           AND (?2 IS NULL OR d.township = ?2) AND (?3 IS NULL OR d.village = ?3) \
           ORDER BY d.township, d.village, p.name"
    );
    let heads: Vec<_> = conn
        .prepare_cached(&sql)
        .and_then(|mut st| {
            st.query_map(params![status, blank_to_none(township).as_deref(), blank_to_none(village).as_deref()], map_org_head)
                .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("读取代发组织失败：{e}"))?;
    let mut out = Vec::with_capacity(heads.len());
    for h in heads {
        if !kw.is_empty() {
            let hay = format!("{} {} {} {}", h.2, h.3, h.5.clone().unwrap_or_default(), h.6.clone().unwrap_or_default()).to_lowercase();
            if !hay.contains(&kw) {
                continue;
            }
        }
        out.push(org_row(conn, h, paid_from, paid_to)?);
    }
    Ok(out)
}

/// 乡镇/村两级简表（列表页的分组筛选下拉）。
pub fn list_regions(conn: &Connection) -> Result<Vec<RegionRow>, String> {
    let rows = conn
        .prepare_cached(
            "SELECT township, village, COUNT(*) FROM disbursement_org
              WHERE COALESCE(township, '') <> '' GROUP BY township, village ORDER BY township, village",
        )
        .and_then(|mut st| {
            st.query_map([], |r| {
                Ok(RegionRow { township: r.get(0)?, village: r.get(1)?, org_count: r.get(2)? })
            })
            .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("读取组织地区失败：{e}"))?;
    Ok(rows)
}

/// 组织简表：付款页/建档页的「选一个代发组织」下拉只要这几列。
pub fn list_active_orgs(conn: &Connection) -> Result<Vec<OrgOption>, String> {
    let rows = conn
        .prepare_cached(
            "SELECT d.party_id, p.name, d.township, d.village, CAST(p.bank_account_enc AS TEXT), p.bank_name
               FROM disbursement_org d JOIN party p ON p.id = d.party_id
              WHERE d.status = 'active' AND p.status = 'active' AND p.deleted_at IS NULL
              ORDER BY d.township, d.village, p.name",
        )
        .and_then(|mut st| {
            st.query_map([], |r| {
                Ok(OrgOption {
                    party_id: r.get(0)?,
                    name: r.get(1)?,
                    township: r.get(2)?,
                    village: r.get(3)?,
                    account_tail: account_tail(r.get::<_, Option<String>>(4)?.as_ref()),
                    bank_name: r.get(5)?,
                })
            })
            .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("读取代发组织简表失败：{e}"))?;
    Ok(rows)
}

pub fn org_of_party(conn: &Connection, org_party_id: i64) -> Result<Option<i64>, String> {
    Ok(conn
        .query_row("SELECT id FROM disbursement_org WHERE party_id = ?1", params![org_party_id], |r| r.get(0))
        .optional()
        .map_err(|e| format!("读取代发组织失败：{e}"))?)
}

pub fn org_head(conn: &Connection, org_party_id: i64) -> Result<Option<(i64, i64, String, String, String, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, String, Option<String>, String)>, String> {
    Ok(conn
        .query_row(&format!("{ORG_SELECT} WHERE d.party_id = ?1"), params![org_party_id], map_org_head)
        .optional()
        .map_err(|e| format!("读取代发组织失败：{e}"))?)
}

// -------------------------------------------------------------------- 读：签约

const CONTRACT_SELECT: &str = "SELECT c.id, c.farmer_party_id, fp.name, COALESCE(fp.code, ''), c.org_party_id, op.name,
        c.effective_date, c.expiry_date, c.agreement_no, c.status, c.terminated_at, c.terminate_reason,
        c.remark, c.created_at, COALESCE(u.display_name, ''), fp.status
    FROM party_disbursement_contract c
    JOIN party fp ON fp.id = c.farmer_party_id
    JOIN party op ON op.id = c.org_party_id
    LEFT JOIN user_account u ON u.id = c.created_by";

type ContractHead = (i64, i64, String, String, i64, String, String, Option<String>, Option<String>, String, Option<String>, Option<String>, Option<String>, String, String);

fn map_contract_head(r: &rusqlite::Row<'_>) -> rusqlite::Result<ContractHead> {
    Ok((
        r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?,
        r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?,
        r.get(12)?, r.get(13)?, r.get(14)?,
    ))
}

/// 把「在册 + 两个日期」折算成界面上那一档。到期**不改库**，只改这一档：
/// 「到期的旧约」与「解约的旧约」在履历里是两件事——前者该续签，后者别再提。
fn contract_state(status: &str, effective: &str, expiry: Option<&str>, day: &str) -> &'static str {
    if status == "terminated" {
        return "terminated";
    }
    if effective > day {
        return "pending";
    }
    match expiry {
        Some(x) if x < day => "expired",
        _ => "active",
    }
}

fn build_contract(conn: &Connection, h: ContractHead, day: &str, with_pending: Option<i64>) -> Result<ContractRow, String> {
    let (id, farmer_id, farmer_name, farmer_code, org_id, org_name, effective, expiry, agreement_no, status, terminated_at, terminate_reason, remark, created_at, created_by) = h;
    // P1 复审（audit_32）：待付额必须按**单据引用的那份协议**（s.contract_id）归属到对应合同行，
    // 否则一户对同一组织有「终止旧约 + 重签约」两行时，同一张未清单会被两行各计一遍（3,000 报成 6,000）。
    // 缺依据（旧默认代收自动归集、contract_id 为空）的单，只挂到**今天生效**的那一行，保证各行合计 == org_pending。
    let pending_fen = match with_pending {
        Some(org_party_id) => {
            let is_effective = status == "active"
                && effective.as_str() <= day
                && expiry.as_deref().map(|e| e >= day).unwrap_or(true);
            conn.query_row(
                "SELECT COALESCE(SUM(s.payable_fen - s.paid_fen), 0)
                   FROM settlement s
                  WHERE s.party_id = ?1 AND s.payee_choice = 'org' AND s.payee_party_id = ?2
                    AND s.status = 'normal' AND s.payment_status <> 'paid'
                    AND (s.contract_id = ?3 OR (s.contract_id IS NULL AND ?4 = 1))",
                params![farmer_id, org_party_id, id, is_effective as i64],
                |r| r.get::<_, i64>(0),
            )
            .map_err(|e| format!("统计该户代发未清失败：{e}"))?
        }
        None => 0,
    };
    Ok(ContractRow {
        id,
        farmer_party_id: farmer_id,
        farmer_name,
        farmer_code,
        org_party_id: org_id,
        org_name,
        effective_date: effective.clone(),
        expiry_date: expiry.clone(),
        agreement_no,
        state: contract_state(&status, &effective, expiry.as_deref(), day).to_string(),
        status,
        terminated_at,
        terminate_reason,
        remark,
        created_at,
        created_by_name: created_by,
        pending_fen,
    })
}

/// 一家组织的签约（默认只看在册的，含已过期——过期那批要续签，不是删掉就完事）。
/// `include_terminated=true` 时把解约/换签的历史一并翻出来（§页面与操作「查看历史」）。
pub fn org_contracts(conn: &Connection, org_party_id: i64, include_terminated: bool) -> Result<Vec<ContractRow>, String> {
    let day = today();
    let sql = format!(
        "{CONTRACT_SELECT} WHERE c.org_party_id = ?1 {} ORDER BY c.status DESC, c.effective_date DESC, c.id DESC",
        if include_terminated { "" } else { "AND c.status = 'active'" }
    );
    let heads = conn
        .prepare_cached(&sql)
        .and_then(|mut st| st.query_map(params![org_party_id], map_contract_head).and_then(|m| m.collect::<Result<Vec<_>, _>>()))
        .map_err(|e| format!("读取代发签约失败：{e}"))?;
    heads.into_iter().map(|h| build_contract(conn, h, &day, Some(org_party_id))).collect()
}

/// 一个农户的签约历史（农户端与组织端读的是同一行，§对现有实现的调整 首行）。
pub fn party_contracts(conn: &Connection, farmer_party_id: i64) -> Result<Vec<ContractRow>, String> {
    let day = today();
    let heads = conn
        .prepare_cached(&format!("{CONTRACT_SELECT} WHERE c.farmer_party_id = ?1 ORDER BY c.effective_date DESC, c.id DESC"))
        .and_then(|mut st| st.query_map(params![farmer_party_id], map_contract_head).and_then(|m| m.collect::<Result<Vec<_>, _>>()))
        .map_err(|e| format!("读取代发签约失败：{e}"))?;
    heads.into_iter().map(|h| build_contract(conn, h, &day, None)).collect()
}

/// 某一天这户的粮款由谁代发。结算推荐、付款核对、凭证复核共用这一条 SQL——
/// 「按业务日有效」与「按实际付款日有效」是同一条查询换个日期参数（§业务规则 4）。
pub fn effective_contract(conn: &Connection, farmer_party_id: i64, day: &str) -> Result<Option<ContractRow>, String> {
    let sql = format!("{CONTRACT_SELECT} WHERE c.farmer_party_id = ?1 AND {CONTRACT_EFFECTIVE_ON} ORDER BY c.effective_date DESC, c.id DESC LIMIT 1");
    let head = conn
        .prepare_cached(&sql)
        .and_then(|mut st| st.query_row(params![farmer_party_id, day, day], map_contract_head).optional())
        .map_err(|e| format!("读取代发签约失败：{e}"))?;
    match head {
        Some(h) => build_contract(conn, h, day, None).map(Some),
        None => Ok(None),
    }
}

// ------------------------------------------------------------------ 读：待付清单

const PENDING_SELECT: &str = "SELECT s.id, s.settle_no, s.party_id, p.name, COALESCE(p.code, ''),
        s.business_date, s.settled_at, s.order_count, s.payable_fen, s.paid_fen,
        s.payable_fen - s.paid_fen, s.agency_method_code, s.contract_id, s.payee_choice, s.payee_party_id
    FROM settlement s JOIN party p ON p.id = s.party_id";

type PendingHead = (i64, String, i64, String, String, String, String, i64, i64, i64, i64, Option<String>, Option<i64>, String, Option<i64>);

fn map_pending_head(r: &rusqlite::Row<'_>) -> rusqlite::Result<PendingHead> {
    Ok((
        r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?,
        r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?, r.get(12)?, r.get(13)?, r.get(14)?,
    ))
}

fn build_pending(conn: &Connection, h: PendingHead, org_party_id: i64, designated: bool) -> Result<OrgPendingRow, String> {
    let (id, settle_no, party_id, party_name, party_code, business_date, settled_at, order_count, payable, paid, unpaid, agency, contract_id, payee_choice, payee_party_id) = h;
    let org = payee_party_id.unwrap_or(org_party_id);
    let day = today();
    // 依据这一档是给复核用的：单据指定了组织 ≠ 今天还有约。约失效时**暂停该单并提示复核**，
    // 而不是照旧打钱（§业务规则 4）。已付出一半的单本来就锁了主体，这里只如实标出来。
    let basis = if !designated {
        "active".to_string()
    } else if payee_choice != "org" {
        "legacy".to_string()
    } else {
        match contract_id {
            Some(cid) => {
                let row: Option<(String, String, Option<String>)> = conn
                    .query_row(
                        "SELECT status, effective_date, expiry_date FROM party_disbursement_contract WHERE id = ?1",
                        params![cid],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(|e| format!("读取签约依据失败：{e}"))?;
                match row {
                    Some((st, eff, exp)) => match contract_state(&st, &eff, exp.as_deref(), &day) {
                        // `designated`＝依据齐、今天有效；其余原样透出，界面据此拦付款
                        "active" => "designated".to_string(),
                        "pending" => "notstarted".to_string(),
                        other => other.to_string(),
                    },
                    None => "none".to_string(),
                }
            }
            // 0053 回填出来的旧单：没有签约依据，按今天有没有约判定
            None => {
                let ok: bool = conn
                    .query_row(
                        &format!("SELECT EXISTS(SELECT 1 FROM party_disbursement_contract c WHERE c.org_party_id = ?1 AND c.farmer_party_id = ?2 AND {CONTRACT_EFFECTIVE_ON})"),
                        params![org, party_id, day.clone(), day.clone()],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("读取签约依据失败：{e}"))?;
                if ok { "active".to_string() } else { "none".to_string() }
            }
        }
    };
    Ok(OrgPendingRow {
        settlement_id: id,
        settle_no,
        party_id,
        party_name,
        party_code,
        business_date,
        settled_at,
        order_count,
        payable_fen: payable,
        paid_fen: paid,
        unpaid_fen: unpaid,
        designated,
        basis,
        legacy: agency.is_some() && payee_choice != "org",
    })
}

/// 一家组织的待付清单：`designated`（已指定，计入组织待付）+ `suggest`（有约未指定，待确认）。
pub fn org_pending(conn: &Connection, org_party_id: i64) -> Result<OrgPendingResult, String> {
    let head = org_head(conn, org_party_id)?.ok_or_else(|| "该档案未启用代发资格，请刷新后重试".to_string())?;
    let day = today();

    let designated_sql = format!(
        "{PENDING_SELECT} WHERE s.payee_choice = 'org' AND s.payee_party_id = ?1 \
           AND s.status = 'normal' AND s.payment_status <> 'paid' \
         ORDER BY s.business_date ASC, s.id ASC"
    );
    let designated: Vec<OrgPendingRow> = conn
        .prepare_cached(&designated_sql)
        .and_then(|mut st| st.query_map(params![org_party_id], map_pending_head).and_then(|m| m.collect::<Result<Vec<_>, _>>()))
        .map_err(|e| format!("读取代发待付清单失败：{e}"))?
        .into_iter()
        .map(|h| build_pending(conn, h, org_party_id, true))
        .collect::<Result<Vec<_>, _>>()?;

    // 待确认：有有效约、单上还没定收款方。这一堆**不计入任何组织的待付**（§业务规则 6），
    // 所以它是另一条查询、另一个数，绝不与上面那批合计成一个「组织待付」。
    let suggest_sql = format!(
        "{PENDING_SELECT} WHERE s.payee_choice = 'unset' AND s.status = 'normal' AND s.payment_status <> 'paid' \
           AND EXISTS(SELECT 1 FROM party_disbursement_contract c \
                       WHERE c.org_party_id = ?1 AND c.farmer_party_id = s.party_id AND {CONTRACT_EFFECTIVE_ON}) \
         ORDER BY s.business_date ASC, s.id ASC"
    );
    let suggest: Vec<OrgPendingRow> = conn
        .prepare_cached(&suggest_sql)
        .and_then(|mut st| {
            st.query_map(params![org_party_id, day.clone(), day.clone()], map_pending_head)
                .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("读取代发待确认清单失败：{e}"))?
        .into_iter()
        .map(|h| build_pending(conn, h, org_party_id, false))
        .collect::<Result<Vec<_>, _>>()?;

    Ok(OrgPendingResult {
        org: org_row(conn, head, None, None)?,
        designated,
        suggest,
    })
}

// ---------------------------------------------------------- 读：付款记录与分户清单

/// 「付款记录」页签：一次汇款一行（同 `batch_no` 的多票合并），汇总金额与户数在这里，
/// 逐户明细走 [`batch_breakdown`]。金额只计未冲销的（`reversed=0`）——冲销掉的那笔
/// 仍在清单里看得见，但不进合计（§业务规则 6：撤销和冲销同步反映在统计与清单中）。
pub fn org_batches(conn: &Connection, org_party_id: i64, from: Option<&str>, to: Option<&str>) -> Result<Vec<OrgBatchRow>, String> {
    // FK 流水号与 HZ 汇总号来自**两个独立计数器**、格式同为「站码+年月+流水」，同一月里首号必然字面相同。
    // 所以既不能按 `COALESCE(batch_no, pay_no)` 直接分组（会把无关单票与某个汇并成一批），也不能只按号查。
    // 用类型前缀 B/S 生成组键彻底分开；`batch_no` 出真值（单票为 NULL，前端显示「（单票）」）。
    // 只计**代发用途**（payee_purpose='agency'）：组织自己售粮收的钱虽也 payee_party_id=本组织，但不是代发。
    let sql = "SELECT MAX(g.batch_no), MIN(g.paid_at), g.method, COALESCE(m.name, g.method), MIN(g.pay_no),
                      SUM(CASE WHEN g.reversed = 0 THEN g.amount_fen ELSE 0 END),
                      COUNT(DISTINCT g.seller), COUNT(*), MAX(g.reversed),
                      MAX(COALESCE(g.trade_no, '')), MAX(g.account)
                 FROM (SELECT r.batch_no AS batch_no,
                              COALESCE('B' || r.batch_no, 'S' || r.pay_no) AS grp,
                              r.paid_at, r.method, r.pay_no, r.amount_fen, r.reversed, r.trade_no,
                              CASE WHEN r.method <> 'cash' THEN COALESCE(r.payee_account_tail,
                                   CASE WHEN r.payee_account_id IS NULL THEN CAST(r.account_enc AS TEXT) END)
                              END AS account,
                              s.party_id AS seller
                         FROM payment_record r
                         LEFT JOIN settlement s ON s.id = r.settlement_id
                        WHERE r.payee_party_id = ?1 AND r.payee_purpose = 'agency'
                          AND (?2 IS NULL OR substr(r.paid_at, 1, 10) >= ?2)
                          AND (?3 IS NULL OR substr(r.paid_at, 1, 10) <= ?3)) g
                 LEFT JOIN payment_method_def m ON m.code = g.method
                GROUP BY g.grp, g.method
                ORDER BY MIN(g.paid_at) DESC, g.grp DESC";
    let rows = conn
        .prepare_cached(sql)
        .and_then(|mut st| {
            st.query_map(params![org_party_id, blank_to_none(from).as_deref(), blank_to_none(to).as_deref()], |r| {
                let batch: Option<String> = r.get(0)?;
                let trade: String = r.get(9)?;
                Ok(OrgBatchRow {
                    batch_no: batch,
                    paid_at: r.get(1)?,
                    method: r.get(2)?,
                    method_name: r.get(3)?,
                    trade_no: (!trade.is_empty()).then_some(trade),
                    pay_no_first: r.get(4)?,
                    total_fen: r.get(5)?,
                    party_count: r.get(6)?,
                    settle_count: r.get(7)?,
                    account_tail: account_tail(r.get::<_, Option<String>>(10)?.as_ref()),
                    reversed: r.get(8)?,
                })
            })
            .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("读取代发付款记录失败：{e}"))?;
    Ok(rows)
}

/// 分户清单：按组织 + 汇总单号出具（§页面与操作 末段）。
/// **一列一列挑着给**：身份证号、手机号、完整账号都不在这份结果里——这张纸要印出来给村里签收。
///
/// `is_batch`＝按汇总额（HZ）查；false＝按单票付款流水号（FK）查。FK 与 HZ 编号格式相同、可能同号，
/// 必须按类型隔离，绝不能用 `batch_no = ? OR pay_no = ?` 混查——那会把无关农户的现金流水并进来（串户 + 金额虚高）。
/// 收款方取**流水上的名称快照**（不是组织现名），冲销行不计入有效清单。
pub fn batch_breakdown(conn: &Connection, no: &str, is_batch: bool) -> Result<Vec<BreakdownRow>, String> {
    let no = no.trim();
    if no.is_empty() {
        return Err("缺少汇总付款单号".into());
    }
    // P1 复审：
    //  - 只出**代发用途**的流水（payee_purpose='agency'）。按单票流水号查一张「付给本人」的现金票时，
    //    不能返回这张非代发分户清单（probe_43）。组织自己售粮收的钱也走 agency 之外的用途，一并排除。
    //  - 「尚欠」取**该笔付款当时**的历史余额，不随之后的付款漂移：重导旧月份清单必须逐字一致（audit_12）。
    let sql = "SELECT r.pay_no, r.batch_no, r.paid_at, s.party_id, p.name, COALESCE(p.code, ''), s.settle_no,
                      (SELECT o.order_no FROM settlement_order so JOIN weigh_order o ON o.id = so.order_id
                        WHERE so.settlement_id = s.id ORDER BY so.seq LIMIT 1),
                      r.amount_fen,
                      (s.payable_fen - (SELECT COALESCE(SUM(r2.amount_fen), 0) FROM payment_record r2
                         WHERE r2.settlement_id = r.settlement_id AND r2.reversed = 0
                           AND (r2.paid_at < r.paid_at OR (r2.paid_at = r.paid_at AND r2.id <= r.id)))),
                      r.method, COALESCE(m.name, r.method),
                      r.trade_no, COALESCE(NULLIF(r.payee_name, ''), '')
                 FROM payment_record r
                 JOIN settlement s ON s.id = r.settlement_id
                 JOIN party p ON p.id = s.party_id
                 LEFT JOIN payment_method_def m ON m.code = r.method
                 WHERE r.reversed = 0
                   AND r.payee_purpose = 'agency'
                   AND ((?2 = 1 AND r.batch_no = ?1) OR (?2 = 0 AND r.batch_no IS NULL AND r.pay_no = ?1))
                 ORDER BY r.id";
    let rows = conn
        .prepare_cached(sql)
        .and_then(|mut st| {
            st.query_map(params![no, is_batch as i64], |r| {
                Ok(BreakdownRow {
                    pay_no: r.get(0)?,
                    batch_no: r.get(1)?,
                    paid_at: r.get(2)?,
                    party_id: r.get(3)?,
                    party_name: r.get(4)?,
                    party_code: r.get(5)?,
                    settle_no: r.get(6)?,
                    order_no_first: r.get(7)?,
                    amount_fen: r.get(8)?,
                    remaining_fen: r.get(9)?,
                    method: r.get(10)?,
                    method_name: r.get(11)?,
                    trade_no: r.get(12)?,
                    payee_name: r.get(13)?,
                })
            })
            .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("读取分户清单失败：{e}"))?;
    Ok(rows)
}

// ------------------------------------------------------------------ 读：存量核对

/// 待核对名单：档案里还挂着旧「默认代收方式」、但库里查不到一份在册签约的农户。
/// 判据只取「旧码 → 方式行绑的主体」这一条链，**不拿同名文本、不拿历史收款记录**当依据
/// （§存量升级）。按单位去重由界面分组做，这里一行一户，方便逐户确认生效日。
pub fn reconcile_pending(conn: &Connection) -> Result<Vec<ReconcileRow>, String> {
    let sql = "SELECT p.id, p.name, COALESCE(p.code, ''), m.through_party_id, op.name, m.code, m.name,
                      COALESCE((SELECT SUM(s.payable_fen - s.paid_fen) FROM settlement s
                                 WHERE s.party_id = p.id AND s.status = 'normal' AND s.payment_status <> 'paid'), 0),
                      (SELECT COUNT(*) FROM settlement s
                                 WHERE s.party_id = p.id AND s.status = 'normal' AND s.payment_status <> 'paid')
                 FROM party p
                 JOIN payment_method_def m ON m.code = p.default_agency_method_code AND m.kind = 'agency'
                 JOIN party op ON op.id = m.through_party_id
                WHERE p.deleted_at IS NULL AND m.through_party_id IS NOT NULL
                  AND NOT EXISTS(SELECT 1 FROM party_disbursement_contract c
                                  WHERE c.farmer_party_id = p.id AND c.org_party_id = m.through_party_id)
                 ORDER BY op.name, p.name";
    let rows = conn
        .prepare_cached(sql)
        .and_then(|mut st| {
            st.query_map([], |r| {
                Ok(ReconcileRow {
                    party_id: r.get(0)?,
                    name: r.get(1)?,
                    code: r.get(2)?,
                    org_party_id: r.get(3)?,
                    org_name: r.get(4)?,
                    method_code: r.get(5)?,
                    method_name: r.get(6)?,
                    unpaid_fen: r.get(7)?,
                    unpaid_count: r.get(8)?,
                })
            })
            .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("读取待核对名单失败：{e}"))?;
    Ok(rows)
}

/// 已指定组织却缺签约依据的未清单据（0053 回填出来的那批 + 手工指定的旧数据）。
/// 这是"复核"而不是"待核对"：钱的路子已经定在单上了，缺的是凭证依据（§存量升级 第二条）。
pub fn review_unbacked(conn: &Connection) -> Result<Vec<OrgPendingRow>, String> {
    let sql = format!("{PENDING_SELECT} WHERE s.payee_choice = 'org' AND s.contract_id IS NULL \
         AND s.status = 'normal' AND s.payment_status <> 'paid' ORDER BY s.business_date ASC, s.id ASC");
    let rows = conn
        .prepare_cached(&sql)
        .and_then(|mut st| st.query_map([], map_pending_head).and_then(|m| m.collect::<Result<Vec<_>, _>>()))
        .map_err(|e| format!("读取缺依据单据失败：{e}"))?;
    let mut out = Vec::with_capacity(rows.len());
    for h in rows {
        // 归属的组织就是单据上的 payee_party_id（SELECT 第 15 列；第 3 列是售粮人，别拿错）
        let org = h.2;
        out.push(build_pending(conn, h, org, true)?);
    }
    Ok(out)
}

// ============================================================ 写：代发资格
// 一切写入都经命令层的 `write_tx`：同事务落库 + 落审计，任一步失败整笔回滚。

#[derive(Debug, Deserialize)]
pub struct OrgEnableInput {
    pub party_id: i64,
    #[serde(default)]
    pub township: Option<String>,
    #[serde(default)]
    pub village: Option<String>,
    #[serde(default)]
    pub remark: Option<String>,
}

/// 档案必须存在、在册、启用。组织账户三件套不在这张表里，所以这里**不碰** `party`，
/// 只挂资格——改账户请去农户单位档案页（同一份数据，两个入口不会漂移）。
fn active_party(conn: &Connection, id: i64, tag: &str) -> Result<(String, String), String> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT name, status FROM party WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("读取{tag}档案失败：{e}"))?;
    let (name, status) = row.ok_or_else(|| format!("{tag}档案不存在或已删除，请先刷新"))?;
    if status != "active" {
        return Err(format!("{tag}「{name}」已停用，请先在农户单位档案里启用"));
    }
    Ok((name, status))
}

fn enabled_org_party(conn: &Connection, id: i64) -> Result<String, String> {
    let (name, _) = active_party(conn, id, "代发组织")?;
    let ok: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM disbursement_org WHERE party_id = ?1 AND status = 'active')", params![id], |r| r.get(0))
        .map_err(|e| format!("读取代发资格失败：{e}"))?;
    if !ok {
        return Err(format!("「{name}」还没有启用代发资格，请先到「代发组织」启用"));
    }
    Ok(name)
}

fn trim_opt(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub fn enable_org(conn: &Connection, actor: &AuthProfile, input: OrgEnableInput) -> Result<OrgRow, String> {
    let (name, _) = active_party(conn, input.party_id, "代发组织")?;
    let exists: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM disbursement_org WHERE party_id = ?1)", params![input.party_id], |r| r.get(0))
        .map_err(|e| format!("读取代发资格失败：{e}"))?;
    if exists {
        return Err(format!("「{name}」已启用代发资格，请直接修改地区或备注"));
    }
    let now = now_iso();
    conn.execute(
        "INSERT INTO disbursement_org (party_id, township, village, status, remark, created_at, created_by)
         VALUES (?1, ?2, ?3, 'active', ?4, ?5, ?6)",
        params![input.party_id, trim_opt(input.township), trim_opt(input.village), trim_opt(input.remark), now, actor.id],
    )
    .map_err(|e| format!("启用代发资格失败：{e}"))?;
    audit(conn, actor, "org.enable", "disbursement_org", &name, Some("启用粮款代发资格"), None);
    let head = org_head(conn, input.party_id)?.ok_or_else(|| "启用后读取组织失败".to_string())?;
    org_row(conn, head, None, None)
}

#[derive(Debug, Deserialize)]
pub struct OrgUpdateInput {
    pub party_id: i64,
    #[serde(default)]
    pub township: Option<String>,
    #[serde(default)]
    pub village: Option<String>,
    #[serde(default)]
    pub remark: Option<String>,
}

/// 改的是资格行（地区/备注），不是档案。传 `None` 与传空串都按"清空那一格"处理——
/// 界面上没有"不动"这个语义，别让人以为留空能保住旧值。
pub fn update_org(conn: &Connection, actor: &AuthProfile, input: OrgUpdateInput) -> Result<OrgRow, String> {
    let (name, _) = active_party(conn, input.party_id, "代发组织")?;
    let now = now_iso();
    let changed = conn
        .execute(
            "UPDATE disbursement_org SET township = ?2, village = ?3, remark = ?4, updated_at = ?5, updated_by = ?6
              WHERE party_id = ?1",
            params![input.party_id, trim_opt(input.township), trim_opt(input.village), trim_opt(input.remark), now, actor.id],
        )
        .map_err(|e| format!("修改代发组织失败：{e}"))?;
    if changed == 0 {
        return Err(format!("「{name}」未启用代发资格，请先启用"));
    }
    audit(conn, actor, "org.update", "disbursement_org", &name, Some("修改代发组织地区/备注"), None);
    let head = org_head(conn, input.party_id)?.ok_or_else(|| "修改后读取组织失败".to_string())?;
    org_row(conn, head, None, None)
}

#[derive(Debug, Deserialize)]
pub struct OrgStatusInput {
    pub party_id: i64,
    /// `active` / `disabled`
    pub status: String,
    /// 停用未清款/在册签约时的二次确认（站长）
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

/// 停用闸（§业务规则 3）：先摆出「有效签约户数 + 未清单据」，不让人一键把未清款停成无处处理。
/// 真要停必须有理由——这条理由连同经办人一起进审计。
pub fn set_org_status(conn: &Connection, actor: &AuthProfile, input: OrgStatusInput) -> Result<OrgRow, String> {
    if input.status != "active" && input.status != "disabled" {
        return Err(format!("代发资格状态「{}」不在值域内", input.status));
    }
    let (name, _) = active_party(conn, input.party_id, "代发组织")?;
    let day = today();
    if input.status == "disabled" {
        // P1 复审（audit_28）：不仅算「今天已生效」的签约，也要算**未来生效但尚未到期**的在册协议——
        // 否则一张还没开始的约就能让组织被一键停用，而该约次日照常生效（钱又无处着落）。
        let (contracts, pending_fen, pending_count): (i64, i64, i64) = conn
            .query_row(
                "SELECT
                       (SELECT COUNT(DISTINCT c.farmer_party_id) FROM party_disbursement_contract c
                         WHERE c.org_party_id = ?1 AND c.status = 'active'
                           AND (c.expiry_date IS NULL OR c.expiry_date >= ?2)),
                       COALESCE((SELECT SUM(s.payable_fen - s.paid_fen) FROM settlement s
                         WHERE s.payee_party_id = ?1 AND s.payee_choice = 'org' AND s.status = 'normal' AND s.payment_status <> 'paid'), 0),
                        (SELECT COUNT(*) FROM settlement s
                          WHERE s.payee_party_id = ?1 AND s.payee_choice = 'org' AND s.status = 'normal' AND s.payment_status <> 'paid')",
                 params![input.party_id, day.clone()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|e| format!("检查代发未清失败：{e}"))?;
        if contracts + pending_count > 0 && !input.force {
            return Err(format!(
                "「{name}」还有 {contracts} 户有效签约、{pending_count} 张未清单据（{} 元）。先处理完或改签到其他组织再停用；确需停用请勾选强制停用并填写原因",
                format_amount(pending_fen)
            ));
        }
        if contracts + pending_count > 0 {
            let reason = trim_opt(input.reason.clone()).ok_or_else(|| "强制停用必须填写原因".to_string())?;
            audit(
                conn,
                actor,
                "org.disable_force",
                "disbursement_org",
                &name,
                Some(&format!("带 {contracts} 户有效签约、{pending_count} 张未清单据（{} 元）强制停用：{reason}", format_amount(pending_fen))),
                Some(actor.id),
            );
        }
    }
    let now = now_iso();
    let changed = conn
        .execute(
            "UPDATE disbursement_org SET status = ?2, updated_at = ?3, updated_by = ?4 WHERE party_id = ?1",
            params![input.party_id, input.status, now, actor.id],
        )
        .map_err(|e| format!("变更代发资格失败：{e}"))?;
    if changed == 0 {
        return Err(format!("「{name}」未启用代发资格"));
    }
    audit(
        conn,
        actor,
        if input.status == "disabled" { "org.disable" } else { "org.enable" },
        "disbursement_org",
        &name,
        Some(&format!("代发资格转为「{}」", if input.status == "disabled" { "停用" } else { "启用" })),
        None,
    );
    let head = org_head(conn, input.party_id)?.ok_or_else(|| "变更后读取组织失败".to_string())?;
    org_row(conn, head, None, None)
}

fn format_amount(fen: i64) -> String {
    format!("{:.2}", fen as f64 / 100.0)
}

// ============================================================ 写：签约

#[derive(Debug, Deserialize)]
pub struct ContractSaveInput {
    pub farmer_party_id: i64,
    pub org_party_id: i64,
    /// 生效日，含当日
    pub effective_date: String,
    /// 到期日，含当日；空＝长期
    #[serde(default)]
    pub expiry_date: Option<String>,
    #[serde(default)]
    pub agreement_no: Option<String>,
    #[serde(default)]
    pub remark: Option<String>,
    /// 换签：把区间重叠的在册旧约终止（保留旧行）再建新的。不带这个标记时
    /// 遇到重叠一律拒绝——静默覆盖等于把上一份协议的依据抹掉（§业务规则 3）。
    #[serde(default)]
    pub replace: bool,
}

/// 与给定区间重叠的在册签约。`end` 为空表示长期（顶到 9999-12-31）。
/// 返回 `(记录 id, 占用的组织名, 起, 止)`——报错话术要说的正是"被谁占了、占到哪天"。
fn overlapping(conn: &Connection, farmer_id: i64, start: &str, end: Option<&str>) -> Result<Vec<(i64, String, String, Option<String>)>, String> {
    let hi = end.unwrap_or("9999-12-31");
    let sql = "SELECT c.id, op.name, c.effective_date, c.expiry_date \
                 FROM party_disbursement_contract c \
                 JOIN party op ON op.id = c.org_party_id \
                WHERE c.farmer_party_id = ?1 AND c.status = 'active' \
                  AND c.effective_date <= ?2 AND (c.expiry_date IS NULL OR c.expiry_date >= ?3) \
                ORDER BY c.effective_date";
    let rows = conn
        .prepare_cached(sql)
        .and_then(|mut st| {
            st.query_map(params![farmer_id, hi, start], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?))
            })
            .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("检查签约有效期失败：{e}"))?;
    Ok(rows)
}

/// 终止一行签约（换签与解约共用）。写终止三件套 + 依据，**永不删行**。
fn terminate_row(conn: &Connection, actor: &AuthProfile, id: i64, reason: &str) -> Result<(), String> {
    let now = now_iso();
    conn.execute(
        "UPDATE party_disbursement_contract
            SET status = 'terminated', terminated_at = ?2, terminated_by = ?3, terminate_reason = ?4,
                updated_at = ?2, updated_by = ?3
          WHERE id = ?1",
        params![id, now, actor.id, reason],
    )
    .map_err(|e| format!("终止签约失败：{e}"))?;
    Ok(())
}

pub fn save_contract(conn: &Connection, actor: &AuthProfile, input: ContractSaveInput) -> Result<ContractRow, String> {
    if input.farmer_party_id == input.org_party_id {
        return Err("不能给同一个往来单位自己代发——农户与代发组织必须是两个档案".into());
    }
    let (farmer, _) = active_party(conn, input.farmer_party_id, "农户")?;
    let org = enabled_org_party(conn, input.org_party_id)?;
    let start = input.effective_date.trim().to_string();
    valid_date("生效日", &start)?;
    let end = trim_opt(input.expiry_date);
    if let Some(e) = &end {
        valid_date("到期日", e)?;
        if e < &start {
            return Err("到期日不能早于生效日".into());
        }
    }
    let clash = overlapping(conn, input.farmer_party_id, &start, end.as_deref())?;
    if !clash.is_empty() && !input.replace {
        let first = &clash[0];
        return Err(format!(
            "「{farmer}」在 {} 至 {} 期间已由「{}」代发（{} 份在册协议）。要换签请勾选「换签」，旧协议会保留并终止",
            first.2,
            first.3.clone().unwrap_or_else(|| "长期".to_string()),
            first.1,
            clash.len()
        ));
    }
    let day = today_str();
    let now = now_iso();
    // 未来生效的换签（约定下月改签到乙）不得立刻终止当前生效的旧约，否则旧约与新约生效日之间出现
    // 「无代发主体」空窗：把旧约截断到新约生效日前一天，新约建成待生效（到期日＝生效日当天即待生效），
    // 到新约生效当日自然接棒。今天或过去生效的换签仍走原来的立即终止逻辑。
    if input.replace && start.as_str() > day.as_str() {
        // 旧约截断到新约生效日**前一天**：到期日含当日，若截到生效当天就会与新约重叠（两家同日都算数），
        // 且新约本身要写成用户填的到期日（长期即 NULL）——不能误写成生效日，否则新约当天就到期、次日无人代发。
        let prev: String = conn
            .query_row("SELECT date(?1, '-1 day')", params![start], |r| r.get(0))
            .map_err(|e| format!("计算换签衔接日失败：{e}"))?;
        for (id, _f, eff, _e) in &clash {
            if prev.as_str() >= eff.as_str() {
                conn.execute("UPDATE party_disbursement_contract SET expiry_date = ?2, updated_at = ?3 WHERE id = ?1", params![id, prev, now])
                    .map_err(|e| format!("顺延旧约到期日失败：{e}"))?;
            } else {
                // 旧约生效日已不早于新约生效日（同日/更晚），无有效窗口可截断，直接终止该重叠旧约
                terminate_row(conn, actor, *id, &format!("换签给「{org}」"))?;
            }
            audit(conn, actor, "contract.replace", "party_disbursement_contract", &id.to_string(), Some(&format!("换签给「{org}」（{} 生效），旧约顺延至其前一日 {}", start, prev)), None);
        }
        conn.execute(
            "INSERT INTO party_disbursement_contract
                (farmer_party_id, org_party_id, effective_date, expiry_date, agreement_no, status, remark, created_at, created_by)
             VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?7, ?8)",
            params![
                input.farmer_party_id, input.org_party_id, start, end,
                trim_opt(input.agreement_no), trim_opt(input.remark), now, actor.id,
            ],
        )
        .map_err(|e| format!("保存代发签约失败：{e}"))?;
        let id = conn.last_insert_rowid();
        audit(conn, actor, "contract.create", "party_disbursement_contract", &format!("{farmer}→{org}"), Some(&format!("代发换签排期：{farmer} → {org}，{} 生效（旧约已顺延至其前一日）", start)), None);
        return party_current(conn, input.farmer_party_id, id);
    }
    if input.replace {
        for (id, _f, _s, _e) in &clash {
            terminate_row(conn, actor, *id, &format!("换签给「{org}」"))?;
            audit(conn, actor, "contract.replace", "party_disbursement_contract", &id.to_string(), Some(&format!("换签给「{org}」")), None);
        }
    }
    conn.execute(
        "INSERT INTO party_disbursement_contract
            (farmer_party_id, org_party_id, effective_date, expiry_date, agreement_no, status, remark, created_at, created_by)
         VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?7, ?8)",
        params![
            input.farmer_party_id, input.org_party_id, start, end,
            trim_opt(input.agreement_no), trim_opt(input.remark), now, actor.id,
        ],
    )
    .map_err(|e| format!("保存代发签约失败：{e}"))?;
    let id = conn.last_insert_rowid();
    audit(
        conn,
        actor,
        "contract.create",
        "party_disbursement_contract",
        &format!("{farmer}→{org}"),
        Some(&format!(
            "代发签约：{farmer} → {org}，{} 至 {}{}",
            start,
            end.clone().unwrap_or_else(|| "长期".to_string()),
            if clash.is_empty() { "" } else { "（换签，旧约已终止）" }
        )),
        None,
    );
    let _ = day;
    party_current(conn, input.farmer_party_id, id)
}

fn party_current(conn: &Connection, farmer_id: i64, contract_id: i64) -> Result<ContractRow, String> {
    let day = today();
    let head = conn
        .prepare_cached(&format!("{CONTRACT_SELECT} WHERE c.id = ?1 AND c.farmer_party_id = ?2"))
        .and_then(|mut st| st.query_row(params![contract_id, farmer_id], map_contract_head))
        .map_err(|e| format!("保存后读取签约失败：{e}"))?;
    build_contract(conn, head, &day, None)
}

#[derive(Debug, Deserialize)]
pub struct ContractTerminateInput {
    pub id: i64,
    pub reason: String,
}

/// 解约：只写终止三件套。已经指定了组织的未清单据**不随解约自动改付**（§业务规则 4），
/// 所以这里不动单据，界面把未清额提示出来让人自己处理。
pub fn terminate_contract(conn: &Connection, actor: &AuthProfile, input: ContractTerminateInput) -> Result<ContractRow, String> {
    let reason = trim_opt(Some(input.reason.clone())).ok_or_else(|| "解约必须填写原因，否则事后无从核对".to_string())?;
    let head: Option<(i64, i64, i64, String)> = conn
        .query_row(
            "SELECT id, farmer_party_id, org_party_id, status FROM party_disbursement_contract WHERE id = ?1",
            params![input.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("读取签约失败：{e}"))?;
    let (id, farmer_id, org_id, status) = head.ok_or_else(|| "该签约记录不存在，请刷新".to_string())?;
    if status != "active" {
        return Err("这份协议已经终止，不需要再次解约".into());
    }
    let unpaid: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(s.payable_fen - s.paid_fen), 0) FROM settlement s
              WHERE s.party_id = ?1 AND s.payee_choice = 'org' AND s.payee_party_id = ?2
                AND s.status = 'normal' AND s.payment_status <> 'paid'",
            params![farmer_id, org_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("统计未清额失败：{e}"))?;
    terminate_row(conn, actor, id, &reason)?;
    audit(
        conn,
        actor,
        "contract.terminate",
        "party_disbursement_contract",
        &id.to_string(),
        Some(&format!("解约：{reason}；该户挂在代收组织名下的未清 {} 元保持原收款方", format_amount(unpaid))),
        None,
    );
    party_current(conn, farmer_id, id)
}

#[derive(Debug, Deserialize)]
pub struct ReconcileConfirmInput {
    pub items: Vec<ReconcileConfirmItem>,
}

/// 批量确认存量：逐户建约，冲突与不可用的**跳过并回报原因**，不静默覆盖也不整批失败
/// （现场一次点几十户，为一户报错让整批白点是折磨）。
pub fn reconcile_confirm(conn: &Connection, actor: &AuthProfile, input: ReconcileConfirmInput) -> Result<ReconcileResult, String> {
    if input.items.is_empty() {
        return Err("请先勾选要确认签约的农户".into());
    }
    let mut created = 0i64;
    let mut skipped = Vec::new();
    for it in &input.items {
        let farmer = conn
            .query_row("SELECT name FROM party WHERE id = ?1 AND deleted_at IS NULL", params![it.farmer_party_id], |r| r.get::<_, String>(0))
            .optional()
            .map_err(|e| format!("读取农户档案失败：{e}"))?;
        let name = match farmer {
            Some(n) => n,
            None => {
                skipped.push(ReconcileSkip { farmer_party_id: it.farmer_party_id, farmer_name: "（档案不存在）".into(), reason: "档案不存在或已删除".into() });
                continue;
            }
        };
        let start = it.effective_date.trim().to_string();
        let save = ContractSaveInput {
            farmer_party_id: it.farmer_party_id,
            org_party_id: it.org_party_id,
            effective_date: start,
            expiry_date: None,
            agreement_no: None,
            remark: Some("存量核对确认".into()),
            replace: false,
        };
        match save_contract(conn, actor, save) {
            Ok(_) => created += 1,
            Err(e) => skipped.push(ReconcileSkip { farmer_party_id: it.farmer_party_id, farmer_name: name, reason: e }),
        }
    }
    audit(
        conn,
        actor,
        "contract.reconcile",
        "party_disbursement_contract",
        &format!("批量确认 {} 户", input.items.len()),
        Some(&format!("新建 {created} 份，跳过 {}", skipped.len())),
        None,
    );
    Ok(ReconcileResult { created, remaining: reconcile_pending(conn)?.len() as i64, skipped })
}

#[derive(Debug, Deserialize)]
pub struct DesignateInput {
    pub settle_no: String,
    /// `self`＝本单改付本人；`org`＝由该组织代发
    pub payee_choice: String,
    #[serde(default)]
    pub org_party_id: Option<i64>,
    /// 已经指定过一家组织时，改付必须说明依据（§业务规则 7 的留痕）
    #[serde(default)]
    pub reason: Option<String>,
}

/// 付款页上「未指定单直接选签约组织」（§页面与操作 登记付款行）与全额未付单的改付。
/// 部分付款之后**锁定收款主体**：那条路由受控冲销处理，不在这里开口子。
pub fn designate(conn: &Connection, actor: &AuthProfile, input: DesignateInput) -> Result<Settlement, String> {
    if !matches!(input.payee_choice.as_str(), "self" | "org") {
        return Err(format!("收款选择「{}」不在值域内", input.payee_choice));
    }
    let head: Option<(i64, i64, String, String, i64, i64, String, String)> = conn
        .query_row(
            "SELECT s.id, s.party_id, p.name, s.business_date, s.payable_fen, s.paid_fen, s.status, s.payee_choice
               FROM settlement s JOIN party p ON p.id = s.party_id WHERE s.settle_no = ?1",
            params![input.settle_no],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
        )
        .optional()
        .map_err(|e| format!("读取结算单失败：{e}"))?;
    let (id, farmer_id, farmer_name, business_date, payable, paid, status, current) = head
        .ok_or_else(|| format!("结算单 {} 查无此单，请刷新", input.settle_no))?;
    if status == "revoked" {
        return Err("结算单已撤销，不能变更收款方".into());
    }
    if paid > 0 || paid >= payable {
        return Err(format!(
            "结算单 {} 已付款 {} 元（{}），收款主体已锁定。付错主体请走受控冲销后重开单据",
            input.settle_no,
            format_amount(paid),
            if paid >= payable { "已付清" } else { "部分付款" }
        ));
    }
    let valid_flow: i64 = conn
        .query_row("SELECT COUNT(*) FROM payment_record WHERE settlement_id = ?1 AND reversed = 0", params![id], |r| r.get(0))
        .map_err(|e| format!("检查付款流水失败：{e}"))?;
    if valid_flow > 0 {
        return Err("本单已有有效付款流水，不能变更收款主体".into());
    }
    if current == "org" {
        // 改付依据改为选填：有就记进审计留痕，没有也放行（改付原因已并入统一的付款备注）。
        let reason = trim_opt(input.reason.clone());
        audit(conn, actor, "settlement.redesignate", "settlement", &input.settle_no, Some(&reason.unwrap_or_else(|| "（未填写依据）".to_string())), Some(actor.id));
    }
    let now = now_iso();
    if input.payee_choice == "self" {
        conn.execute(
            "UPDATE settlement SET payee_choice = 'self', payee_party_id = ?2, contract_id = NULL, payee_name = ?3, updated_at = ?4
              WHERE id = ?1",
            params![id, farmer_id, farmer_name, now],
        )
        .map_err(|e| format!("变更收款方失败：{e}"))?;
        audit(conn, actor, "settlement.designate", "settlement", &input.settle_no, Some(&format!("本单改为付给售粮人本人（{farmer_name}）")), None);
    } else {
        let org_id = input.org_party_id.ok_or_else(|| "请选择代发组织".to_string())?;
        let org_name = enabled_org_party(conn, org_id)?;
        // 按**实际付款日**（今天）有效的协议核对，不按业务日：补录场景下旧约可能已经到期（§业务规则 4）
        let c = effective_contract(conn, farmer_id, &today())?.filter(|c| c.org_party_id == org_id);
        let Some(c) = c else {
            return Err(format!("「{farmer_name}」今天没有生效中的「{org_name}」代发协议，不能指定由它收款"));
        };
        conn.execute(
            "UPDATE settlement SET payee_choice = 'org', payee_party_id = ?2, contract_id = ?3, payee_name = ?4, updated_at = ?5
              WHERE id = ?1",
            params![id, org_id, c.id, org_name, now],
        )
        .map_err(|e| format!("指定代发组织失败：{e}"))?;
        snapshot_org_payee(conn, id, org_id)?;
        audit(
            conn,
            actor,
            "settlement.designate",
            "settlement",
            &input.settle_no,
            Some(&format!("指定由「{org_name}」代发（协议 {} 生效，{} 至 {}）", c.id, c.effective_date, c.expiry_date.clone().unwrap_or_else(|| "长期".into()))),
            None,
        );
    }
    let _ = business_date;
    load_settlement_by_id(conn, id)?.ok_or_else(|| "变更后读取结算单失败".to_string())
}

/// 组织详情头（点进页签前先拿这一份）。`None`＝没启用代发资格或档案已删。
pub fn org_get(conn: &Connection, party_id: i64, paid_from: Option<&str>, paid_to: Option<&str>) -> Result<Option<OrgRow>, String> {
    match org_head(conn, party_id) {
        Ok(Some(h)) => org_row(conn, h, paid_from, paid_to).map(Some),
        Ok(None) => Ok(None),
        Err(e) => Err(e),
    }
}

// ============================================================ 结算时的收款归属

/// 结算那一刻「这单将来把钱付给谁」的方案。**这个判断只此一处实现**：
/// 工作台结算、付款挂账的推荐、存量核对都走它，否则会出现「结算说给村、付款说要重选」。
#[derive(Debug, Clone)]
pub struct PayeePlan {
    /// `self` / `org` / `unset`（写进 `settlement.payee_choice`）
    pub choice: &'static str,
    pub payee_party_id: Option<i64>,
    /// 依据的签约；旧代收路子下来为 `None`（缺依据，进复核名单）
    pub contract_id: Option<i64>,
    /// 落在 `settlement.payee_name` 上的名称快照
    pub payee_name: String,
    /// 非空＝这单仍挂在 §9.34 那条旧「代收方式」上（历史与未核对的站点的兼容通道）
    pub agency_method_code: Option<String>,
}

/// 该农户挂着的旧默认代收方式（方式码 + 绑定的主体）。
fn legacy_default_agency(conn: &Connection, farmer_id: i64) -> Result<Option<(String, i64, String)>, String> {
    Ok(conn
        .query_row(
            "SELECT m.code, m.through_party_id, p.name
               FROM party pp
               JOIN payment_method_def m ON m.code = pp.default_agency_method_code AND m.kind = 'agency'
               JOIN party p ON p.id = m.through_party_id
              WHERE pp.id = ?1 AND m.is_active = 1 AND p.deleted_at IS NULL",
            params![farmer_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取默认代收方式失败：{e}"))?)
}

/// 一家可用作代发的组织：注册了代发资格且启用，档案未删、状态 active。
/// 指定代发（无论界面还是旧代收码）都必须落在这样的组织上，否则停用/删除的组织仍能接新单。
/// 结算、单笔付款、汇总付款、存量核对**共用这一把尺子**（P0-05 复审：单笔侧不得只用 `disbursement_org.status`）。
pub(crate) fn org_usable(conn: &Connection, pid: i64) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM disbursement_org d
             JOIN party p ON p.id = d.party_id
            WHERE d.party_id = ?1 AND d.status = 'active' AND p.deleted_at IS NULL AND p.status = 'active')",
        params![pid],
        |r| r.get(0),
    )
    .map_err(|e| format!("检查代发资格失败：{e}"))
}

/// 该户是否**曾经**签过代发协议（含已终止/过期）。签过约的户不再被任何旧代收码自动决定去向
/// —— 解约/到期不能把「已授权过代发」的户又推回旧默认代收那条老路（业务规则 1/4）。
fn ever_contracted(conn: &Connection, farmer_id: i64) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM party_disbursement_contract WHERE farmer_party_id = ?1)",
        params![farmer_id],
        |r| r.get(0),
    )
    .map_err(|e| format!("检查签约历史失败：{e}"))
}

/// 归属到某代发组织时，把组织档案此刻的**收款账号 + 户名**快照到结算单上（0054）。
/// 付款时拿现值与之比对，即可识别「核对之后被改卡 / 改户名」的漂移（audit_24 / probe_36 / probe_44）。
/// 账号沿用既有 `payee_account_enc`，户名新增 `payee_account_name`。任一为空也照写（空＝档案没登记，
/// 与后续「非现金必须有账号」的闸配合）；快照写失败不应静默——但也不该因快照这条辅助链挡住主流程，
/// 故返回 `Result` 交调用方决定是否吞掉（现有调用点在事务内，失败即整笔回滚，安全）。
pub(crate) fn snapshot_org_payee(conn: &Connection, settlement_id: i64, org_party_id: i64) -> Result<(), String> {
    let (acct, holder): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT CAST(bank_account_enc AS TEXT), bank_account_name FROM party WHERE id = ?1",
            params![org_party_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("读取组织收款快照失败：{e}"))?
        .unwrap_or((None, None));
    let acct = acct.map(|a| a.trim().to_string()).filter(|a| !a.is_empty());
    let holder = holder.map(|h| h.trim().to_string()).filter(|h| !h.is_empty());
    conn.execute(
        "UPDATE settlement SET payee_account_enc = ?2, payee_account_name = ?3 WHERE id = ?1",
        params![settlement_id, acct, holder],
    )
    .map_err(|e| format!("写入收款账户快照失败：{e}"))?;
    Ok(())
}

/// `explicit`：界面上明确选的那一档（`None`＝没选，按签约/旧配置推荐）。
/// `chosen_method`：结算框传来的方式码（未当场付款时可能是某条旧代收方式码）。
#[allow(clippy::too_many_arguments)]
pub fn plan_settlement_payee(
    conn: &Connection,
    farmer_id: i64,
    farmer_name: &str,
    business_date: &str,
    pay_now: bool,
    chosen_method: Option<&str>,
    explicit: Option<&str>,
) -> Result<PayeePlan, String> {
    let self_plan = || PayeePlan {
        choice: "self",
        payee_party_id: Some(farmer_id),
        contract_id: None,
        payee_name: farmer_name.to_string(),
        agency_method_code: None,
    };
    if let Some(e) = explicit {
        if !matches!(e, "self" | "org" | "unset") {
            return Err(format!("收款选择「{e}」不在值域内"));
        }
    }
    let unset_plan = || PayeePlan {
        choice: "unset",
        payee_party_id: None,
        contract_id: None,
        payee_name: farmer_name.to_string(),
        agency_method_code: None,
    };
    // 1) 界面明确选了「付给本人」：只影响本单，不解除签约（§业务规则 2）
    if matches!(explicit, Some("self")) {
        if pay_now {
            return Ok(self_plan());
        }
        // 没当场付款却明确选了本人 → 本人直付挂账。旧默认代收码此时**不生效**：
        // 人已经在界面上说了"给本人"，再拿一条没核对过的旧配置盖掉他就是猜他的钱。
        return Ok(self_plan());
    }
    // P0-04 复审：界面把收款下拉停在「付款时再定」，但结算框又明确选中了某条**旧代收方式码**——
    // 这条码本身就是"钱归谁"的决定，不能因为下拉是 unset 就丢弃它（否则界面提示"进该组织待付"、
    // 库里却存成未指定，所见≠所存）。只有没选中任何代收码时，unset 才真正表示「付款时再定」。
    let chosen_agency_code = chosen_method.map(str::trim).filter(|c| !c.is_empty());
    if matches!(explicit, Some("unset")) && chosen_agency_code.is_none() {
        return Ok(unset_plan());
    }
    // 1.5) 界面明确选了「由该组织代发」：没有生效协议就是错，不能退回去按本人结——
    // 那等于把出纳的选择静默改成另一笔账（§业务规则 4 的复核也无处发生）。
    if matches!(explicit, Some("org")) {
        let Some(c) = effective_contract(conn, farmer_id, business_date)? else {
            return Err(format!("「{farmer_name}」在 {} 没有生效中的代发协议，请先签约或改选「付款时再定」", business_date));
        };
        if !org_usable(conn, c.org_party_id)? {
            return Err(format!("「{farmer_name}」的代发组织已停用或档案失效，不能指定代发，请先在「代发组织」处理"));
        }
        return Ok(PayeePlan {
            choice: "org",
            payee_party_id: Some(c.org_party_id),
            contract_id: Some(c.id),
            payee_name: c.org_name,
            agency_method_code: None,
        });
    }
    // 2) 旧代收方式码被结算框直接选中（§9.34 那条路，历史站点还在用）
    if let Some(code) = chosen_method.map(str::trim).filter(|c| !c.is_empty()) {
        let kind = crate::orders::payment_method_kind(conn, code)?;
        if kind.as_deref() == Some("agency") {
            let payee = crate::orders::agency_payee(conn, code)?;
            let subject: Option<i64> = conn
                .query_row("SELECT through_party_id FROM payment_method_def WHERE code = ?1", params![code], |r| r.get(0))
                .optional()
                .map_err(|e| format!("读取代收主体失败：{e}"))?;
            // 若这条旧方式码指向的是一家**已注册的代发组织**，就必须走逐票授权：该户今天要有指向它的生效协议，
            // 否则不能用一条旧配置把钱自动归到注册组织（P0-02/P0-04）。纯历史代收单位（没注册过资格）才放行兼容。
            if let Some(subj) = subject {
                if conn
                    .query_row("SELECT EXISTS(SELECT 1 FROM disbursement_org WHERE party_id = ?1)", params![subj], |r| r.get::<_, bool>(0))
                    .map_err(|e| format!("检查代发资格失败：{e}"))?
                {
                    let ec = effective_contract(conn, farmer_id, business_date)?;
                    if ec.as_ref().map(|c| c.org_party_id) != Some(subj) {
                        return Err(format!(
                            "旧代收方式「{payee}」指向的已注册代发组织与该户今天的生效协议不一致，不能据此归集；请到「付款挂账 › 按组织」逐票指定"
                        ));
                    }
                    let ec = ec.unwrap();
                    if !org_usable(conn, subj)? {
                        return Err(format!("「{payee}」的代发资格已停用或档案失效，不能指定代发"));
                    }
                    return Ok(PayeePlan {
                        choice: "org",
                        payee_party_id: Some(subj),
                        contract_id: Some(ec.id),
                        payee_name: ec.org_name,
                        agency_method_code: Some(code.to_string()),
                    });
                }
            }
            // 从没注册过代发资格的历史代收单位：只给**从未签过约**的老站点兼容放行；签过约的户不得再走旧码。
            if ever_contracted(conn, farmer_id)? {
                return Err(format!("「{farmer_name}」曾签过代发协议，不能再按旧代收方式「{payee}」自动归集，请逐票选择收款方"));
            }
            return Ok(PayeePlan {
                choice: "org",
                payee_party_id: subject,
                contract_id: None,
                payee_name: payee,
                agency_method_code: Some(code.to_string()),
            });
        }
    }
    // 3) 关键口径（规划文档业务规则 1）：**签约不自动决定任何一张单的去向**——每张磅单独立判断。
    //    没有明确选择、又没当场付掉、也没选中某条代收方式 → 就是「付款时再定」，只进组织「待确认」，
    //    不计入待付。签约只是**推荐**（结算框把它作为可选项亮出来），不是**默认值**。
    //    （旧版在这里读有效协议直接归 org，导致「签了约＝每车都代发」，正是要修的错。）
    // 4) 当场付掉就是付给本人（钱已经出去了，归属必须写清楚，否则已付统计缺一块）
    if pay_now {
        return Ok(self_plan());
    }
    // 5) 纯历史兼容：既没明确选择、当场也没付、且这户**从未签过代发协议**、只在档案挂着旧默认代收方式的站点
    //    → 行为与从前一字不差。一旦这户签过约（哪怕已解约/到期），就不再拿旧默认码替他决定去向——
    //    否则「解约后新磅单又自动归回旧组织」（P0-02）会以空协议为依据把钱记给组织。
    // 兜底仍照旧归到该主体、并把单标成「缺依据」进复核名单；但**付款侧**要求这家组织
    // 今天确有生效协议（见 `apply_ticket_payment` 的 org 分支），于是「从未签约却自动归已注册组织」
    // 的单只进待核对、登记不通过（P0-03 拍板）。
    if effective_contract(conn, farmer_id, business_date)?.is_none() && !ever_contracted(conn, farmer_id)? {
        if let Some((code, subject, name)) = legacy_default_agency(conn, farmer_id)? {
            return Ok(PayeePlan {
                choice: "org",
                payee_party_id: Some(subject),
                contract_id: None,
                payee_name: name,
                agency_method_code: Some(code),
            });
        }
    }
    Ok(unset_plan())
}

// ============================================================ Tauri 命令
// 读不设岗（与 orders.rs 同口径，站点内都能看到"欠谁多少钱"）；
// 资格与账户写＝站长，签约写＝站长/登记员，指定收款方与付款＝出纳/站长。

#[tauri::command]
pub async fn disbursement_org_list(
    app: AppHandle,
    keyword: String,
    township: Option<String>,
    village: Option<String>,
    status: Option<String>,
    date_from: Option<String>,
    date_to: Option<String>,
) -> Result<Vec<OrgRow>, String> {
    read_only(
        &app,
        move |conn| list_orgs(conn, &keyword, township.as_deref(), village.as_deref(), status.as_deref(), date_from.as_deref(), date_to.as_deref()),
        "代发组织读取",
    )
    .await
}

#[tauri::command]
pub async fn disbursement_org_get(app: AppHandle, party_id: i64) -> Result<Option<OrgRow>, String> {
    read_only(&app, move |conn| org_get(conn, party_id, None, None), "代发组织读取").await
}

#[tauri::command]
pub async fn disbursement_org_regions(app: AppHandle) -> Result<Vec<RegionRow>, String> {
    read_only(&app, list_regions, "代发组织地区读取").await
}

#[tauri::command]
pub async fn disbursement_org_options(app: AppHandle) -> Result<Vec<OrgOption>, String> {
    read_only(&app, list_active_orgs, "代发组织简表读取").await
}

#[tauri::command]
pub async fn disbursement_org_contracts(app: AppHandle, party_id: i64, include_terminated: bool) -> Result<Vec<ContractRow>, String> {
    read_only(&app, move |conn| org_contracts(conn, party_id, include_terminated), "代发签约读取").await
}

#[tauri::command]
pub async fn disbursement_org_pending(app: AppHandle, party_id: i64) -> Result<OrgPendingResult, String> {
    read_only(&app, move |conn| org_pending(conn, party_id), "代发待付读取").await
}

#[tauri::command]
pub async fn disbursement_org_batches(app: AppHandle, party_id: i64, date_from: Option<String>, date_to: Option<String>) -> Result<Vec<OrgBatchRow>, String> {
    read_only(&app, move |conn| org_batches(conn, party_id, date_from.as_deref(), date_to.as_deref()), "代发付款记录读取").await
}

#[tauri::command]
pub async fn disbursement_breakdown(app: AppHandle, no: String, is_batch: bool) -> Result<Vec<BreakdownRow>, String> {
    read_only(&app, move |conn| batch_breakdown(conn, &no, is_batch), "分户清单读取").await
}

#[tauri::command]
pub async fn party_contract_list(app: AppHandle, party_id: i64) -> Result<Vec<ContractRow>, String> {
    read_only(&app, move |conn| party_contracts(conn, party_id), "农户代发签约读取").await
}

#[tauri::command]
pub async fn party_effective_contract(app: AppHandle, party_id: i64) -> Result<Option<ContractRow>, String> {
    read_only(&app, move |conn| effective_contract(conn, party_id, &today()), "农户有效代发读取").await
}

#[tauri::command]
pub async fn contract_reconcile_pending(app: AppHandle) -> Result<Vec<ReconcileRow>, String> {
    read_only(&app, reconcile_pending, "存量待核对读取").await
}

#[tauri::command]
pub async fn contract_review_unbacked(app: AppHandle) -> Result<Vec<OrgPendingRow>, String> {
    read_only(&app, review_unbacked, "缺依据单据读取").await
}

#[tauri::command]
pub async fn disbursement_org_enable(app: AppHandle, input: OrgEnableInput) -> Result<OrgRow, String> {
    write_tx(&app, move |conn, actor| enable_org(conn, actor, input), "disburse.org", "启用代发资格").await
}

#[tauri::command]
pub async fn disbursement_org_update(app: AppHandle, input: OrgUpdateInput) -> Result<OrgRow, String> {
    write_tx(&app, move |conn, actor| update_org(conn, actor, input), "disburse.org", "修改代发组织").await
}

#[tauri::command]
pub async fn disbursement_org_status(app: AppHandle, input: OrgStatusInput) -> Result<OrgRow, String> {
    write_tx(&app, move |conn, actor| set_org_status(conn, actor, input), "disburse.org", "变更代发资格").await
}

#[tauri::command]
pub async fn contract_save(app: AppHandle, input: ContractSaveInput) -> Result<ContractRow, String> {
    write_tx(&app, move |conn, actor| save_contract(conn, actor, input), "disburse.contract", "维护代发签约").await
}

#[tauri::command]
pub async fn contract_terminate(app: AppHandle, input: ContractTerminateInput) -> Result<ContractRow, String> {
    write_tx(&app, move |conn, actor| terminate_contract(conn, actor, input), "disburse.contract", "代发解约").await
}

#[tauri::command]
pub async fn contract_reconcile_confirm(app: AppHandle, input: ReconcileConfirmInput) -> Result<ReconcileResult, String> {
    write_tx(&app, move |conn, actor| reconcile_confirm(conn, actor, input), "disburse.contract", "批量确认代发签约").await
}

#[tauri::command]
pub async fn settlement_designate(app: AppHandle, input: DesignateInput) -> Result<Settlement, String> {
    write_tx(&app, move |conn, actor| designate(conn, actor, input), "disburse.designate", "指定收款方").await
}
