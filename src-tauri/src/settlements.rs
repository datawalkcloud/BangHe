//! 结算台账（05 §3 `/settlements`、`/settlements/$settleNo`；01 §F5.2）
//!
//! 工作台 `orders::settle` 早已把 settlement / payment_record 写进真库，
//! 但台账页的读（详情 / 待结算池 / 挂账账龄）与补录付款仍指向 mock——
//! 桌面端出现「当场结清的钱在台账里查无此单」的裂缺，本模块把它接上。
//! 台账**列表**复用 `crate::reports::list_settlements`（命令 settlement_list），
//! 那份筛选是超集（收款人匹配 / 关键字转义 / 日期与 limit），这里不再造第二份。
//! 沿用 `orders.rs` 的规矩：DTO 与 `src/mock/types.ts` 逐字一致、
//! 业务校验回中文短句、写入走事务并落 `pay.record` 审计、
//! 岗位闸门以会话为准（入参 `operator_id` 一律忽略）。
//!
//! 与 mock 的**有意差异**（都是真库才立得住的口径）：
//!  - **补录付款不再顺手打上「售粮人已签」**（mock 付款即 `signed_by_party=1`）。
//!    签字发生在工作台结算屏（`party_signed`），出纳付款不等于农户签字。
//!  - **超额付款被拦**（mock 直接把 paid_fen 加超、状态转 paid）。台账页本来就
//!    禁着超额提交，真库把这条约束落到命令层，并发双开时不会付重。
//!  - **磅单已付数按结算明细逐单填满应付再轮到下一单**（mock 用
//!    `paid_fen / order_count` 平均分且落小数）。分摊顺序即凭证上的 `seq`。
//!  - **挂账时效读库键 `payment_due_warn_hours`（小时，72=3 天）**，与看板同源；
//!    mock 读的是 `payment_due_days`，数值等价。
//!  - 列表 / 挂账的行数在单机站点是百级，逐单复用 [`orders::load_settlement_by_id`]
//!    的 N+1 不构成手感问题，换来的是与工作台**完全同一份**的结算单形状。

use chrono::{Duration, Local, NaiveDate};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::auth::AuthProfile;
use crate::orders::{
    audit, load_settlement_by_id, map_order_row, map_party_row, next_no, read_only, setting_int, write_tx, ORDER_SELECT, PARTY_SELECT, SETTLE_ROLES,
};
use crate::orders::{Party, Settlement, WeighOrder};

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

/// 分 → 人话金额，用于校验文案（与前端 money() 同口径：两位小数）
fn yuan_text(fen: i64) -> String {
    format!("{:.2}", fen as f64 / 100.0)
}

// ------------------------------------------------------------------ 输出结构

/// §9.18 付款流水。TS 同构 `PaymentRecord`（mock/types.ts），
/// settle_no / order_no / party 都靠 JOIN 现算，流水表本身只挂外键。
#[derive(Debug, Clone, Serialize)]
pub struct PaymentRecord {
    pub id: i64,
    pub pay_no: String,
    pub batch_no: Option<String>,
    pub settlement_id: Option<i64>,
    pub settle_no: Option<String>,
    pub order_id: Option<i64>,
    pub order_no: Option<String>,
    pub party_id: i64,
    pub party_name: String,
    pub amount_fen: i64,
    pub method: String,
    pub trade_no: Option<String>,
    pub payee_name: String,
    pub paid_at: String,
    pub operator_id: i64,
    pub voucher_no: Option<String>,
    pub reversed: i64,
    pub remark: Option<String>,
    /// 实际收款主体档案 id（0053）。`None`＝历史行无从判定，界面显示「历史代收，渠道未记录」。
    /// 付款挂账的「收款方」筛选与组织已付统计都认这一列，不再拿 `method` 猜主体。
    pub payee_party_id: Option<i64>,
    /// 收款用途 `self`/`agency`；`None` 同上（旧数据留空，不按当前签约反推）
    pub payee_purpose: Option<String>,
    /// 我方付款资金账户 id（0056）。`None`＝历史流水未登记我方账户。
    pub payer_account_id: Option<i64>,
    pub payee_account_id: Option<i64>,
    /// 付款账户简称快照（付款那一刻的 `fund_account.name`）
    pub payer_account_name: Option<String>,
    /// 付款账户开户银行快照
    pub payer_bank_name: Option<String>,
    /// 付款账户户名快照
    pub payer_holder_name: Option<String>,
    /// 付款账号尾号快照（仅后四位；完整账号不在流水与任何读接口）
    pub payer_account_tail: Option<String>,
    pub payee_bank_name: Option<String>,
    pub payee_holder_name: Option<String>,
    pub payee_account_tail: Option<String>,
}

/// 结算单详情的三件套（05 §3 `/settlements/$settleNo`）：
/// 结算单本体 + 覆盖磅单（按结算顺序）+ 付款流水（按登记顺序）。
#[derive(Debug, Clone, Serialize)]
pub struct SettlementDetail {
    pub settlement: Settlement,
    pub orders: Vec<WeighOrder>,
    pub payments: Vec<PaymentRecord>,
}

/// 待结算池分组：一个售粮人 + 他名下压着的磅单（与 mock.pendingSettlements 同形）
#[derive(Debug, Clone, Serialize)]
pub struct PendingGroup {
    pub party: Party,
    pub rows: Vec<WeighOrder>,
}

/// 挂账行（账龄口径与 mock.creditRows 同形）：
/// due_date = 业务日 + 时效天数，overdue_days 只正不负。
#[derive(Debug, Clone, Serialize)]
pub struct CreditRow {
    pub settlement: Settlement,
    pub unpaid_fen: i64,
    pub due_date: String,
    pub overdue_days: i64,
}

// ------------------------------------------------------------------ 列表：走 reports.rs
// 台账列表复用 `crate::reports::list_settlements`（命令名 settlement_list，含
// 付款状态校验 / 关键字转义 / 日期与 limit），这里不再重复一份筛选实现——
// 两处同构查询迟早漂移，报表那份额外覆盖收款人姓名，是超集。

// ---------------------------------------------------------------------- 详情

pub fn settlement_detail(conn: &Connection, settle_no: &str) -> Result<Option<SettlementDetail>, String> {
    let id: Option<i64> = conn
        .query_row("SELECT id FROM settlement WHERE settle_no = ?1", params![settle_no], |r| r.get(0))
        .optional()
        .map_err(|e| format!("读取结算单失败：{e}"))?;
    let Some(id) = id else { return Ok(None) };
    let settlement = load_settlement_by_id(conn, id)?.ok_or_else(|| "读取结算单失败：单据在读取途中消失".to_string())?;

    // 覆盖磅单走 ORDER_SELECT 全列（详情页要品种 / 单价 / 应付 / 状态），按 seq 排
    let orders_sql = format!("{ORDER_SELECT} JOIN settlement_order so ON so.order_id = o.id WHERE so.settlement_id = ?1 ORDER BY so.seq");
    let orders: Vec<WeighOrder> = conn
        .prepare_cached(&orders_sql)
        .and_then(|mut st| st.query_map(params![id], map_order_row).and_then(|m| m.collect::<Result<Vec<_>, _>>()))
        .map_err(|e| format!("读取结算覆盖磅单失败：{e}"))?;

    let payments: Vec<PaymentRecord> = conn
        .prepare_cached(
            "SELECT pr.id, pr.pay_no, pr.settlement_id, s.settle_no, pr.order_id, o.order_no,
                    COALESCE(s.party_id, o.party_id, 0), COALESCE(p.name, ''),
                    pr.amount_fen, pr.method, pr.trade_no,
                    COALESCE(pr.payee_name, s.payee_name, p.name, ''), pr.paid_at, pr.operator_id,
                    pr.voucher_no, pr.reversed, pr.remark, pr.batch_no, pr.payee_party_id, pr.payee_purpose,
                    pr.payer_account_id, pr.payer_account_name, pr.payer_bank_name, pr.payer_holder_name, pr.payer_account_tail,
                    pr.payee_account_id, pr.payee_bank_name, pr.payee_holder_name, pr.payee_account_tail
             FROM payment_record pr
             LEFT JOIN settlement s ON s.id = pr.settlement_id
             LEFT JOIN weigh_order o ON o.id = pr.order_id
             LEFT JOIN party p ON p.id = COALESCE(s.party_id, o.party_id)
             WHERE pr.settlement_id = ?1 ORDER BY pr.id",
        )
        .and_then(|mut st| {
            st.query_map(params![id], |r| {
                Ok(PaymentRecord {
                    id: r.get(0)?,
                    pay_no: r.get(1)?,
                    settlement_id: r.get(2)?,
                    settle_no: r.get(3)?,
                    order_id: r.get(4)?,
                    order_no: r.get(5)?,
                    party_id: r.get(6)?,
                    party_name: r.get(7)?,
                    amount_fen: r.get(8)?,
                    method: r.get(9)?,
                    trade_no: r.get(10)?,
                    payee_name: r.get(11)?,
                    paid_at: r.get(12)?,
                    operator_id: r.get(13)?,
                    voucher_no: r.get(14)?,
                    reversed: r.get(15)?,
                    remark: r.get(16)?,
                    batch_no: r.get(17)?,
                    payee_party_id: r.get(18)?,
                    payee_purpose: r.get(19)?,
                    payer_account_id: r.get(20)?,
                    payer_account_name: r.get(21)?,
                    payer_bank_name: r.get(22)?,
                    payer_holder_name: r.get(23)?,
                    payer_account_tail: r.get(24)?,
                    payee_account_id: r.get(25)?,
                    payee_bank_name: r.get(26)?,
                    payee_holder_name: r.get(27)?,
                    payee_account_tail: r.get(28)?,
                })
            })
            .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("读取付款流水失败：{e}"))?;

    Ok(Some(SettlementDetail { settlement, orders, payments }))
}

// ------------------------------------------------------------------ 待结算池

/// to_settle / reweigh 的压池磅单，按售粮人分组、张数多者在前（当天不清就是悬空数）。
pub fn pending_settlements(conn: &Connection) -> Result<Vec<PendingGroup>, String> {
    let rows: Vec<WeighOrder> = conn
        .prepare_cached(&format!("{ORDER_SELECT} WHERE o.status IN ('to_settle','reweigh') ORDER BY o.registered_at ASC"))
        .and_then(|mut st| st.query_map([], map_order_row).and_then(|m| m.collect::<Result<Vec<_>, _>>()))
        .map_err(|e| format!("读取待结算池失败：{e}"))?;

    let mut groups: Vec<(i64, Vec<WeighOrder>)> = Vec::new();
    for o in rows {
        match groups.iter_mut().find(|(pid, _)| *pid == o.party_id) {
            Some((_, rows)) => rows.push(o),
            None => groups.push((o.party_id, vec![o])),
        }
    }
    let mut out = Vec::with_capacity(groups.len());
    for (pid, rows) in groups {
        let party: Party = conn
            .query_row(&format!("{PARTY_SELECT} WHERE id = ?1"), params![pid], map_party_row)
            .map_err(|e| format!("读取待结算池售粮人失败：{e}"))?;
        out.push(PendingGroup { party, rows });
    }
    out.sort_by(|a, b| b.rows.len().cmp(&a.rows.len()).then(a.party.name.cmp(&b.party.name)));
    Ok(out)
}

// -------------------------------------------------------------------- 挂账

/// 挂账 = 未付清且未撤销的结算单。时效读 `payment_due_warn_hours`（小时），
/// 换算成天向上取整（72h = 3 天，与 mock 的 payment_due_days=3 数值等价）。
pub fn credits(conn: &Connection) -> Result<Vec<CreditRow>, String> {
    let due_days = (setting_int(conn, "payment_due_warn_hours", 72) + 23) / 24;
    let ids: Vec<i64> = conn
        .prepare_cached("SELECT s.id FROM settlement s WHERE s.status = 'normal' AND s.payment_status <> 'paid' ORDER BY s.business_date ASC, s.id ASC")
        .and_then(|mut st| st.query_map([], |r| r.get(0)).and_then(|m| m.collect::<Result<Vec<_>, _>>()))
        .map_err(|e| format!("读取挂账台账失败：{e}"))?;

    let today = Local::now().date_naive();
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let Some(s) = load_settlement_by_id(conn, id)? else { continue };
        let settled_day = NaiveDate::parse_from_str(&s.business_date, "%Y-%m-%d").unwrap_or(today);
        let elapsed = today.signed_duration_since(settled_day).num_days();
        out.push(CreditRow {
            unpaid_fen: s.payable_fen - s.paid_fen,
            due_date: (settled_day + Duration::days(due_days)).format("%Y-%m-%d").to_string(),
            overdue_days: (elapsed - due_days).max(0),
            settlement: s,
        });
    }
    out.sort_by(|a, b| b.overdue_days.cmp(&a.overdue_days).then(a.due_date.cmp(&b.due_date)));
    Ok(out)
}

// ---------------------------------------------------------------- 登记付款

/// 出纳补录付款。字段沿用 mock.recordPayment 入参（snake_case 直传）；
/// `operator_id` 以会话为准，这里只为兼容前端签名而保留。
#[derive(Debug, Deserialize)]
pub struct RecordPaymentInput {
    pub settle_no: String,
    pub amount_fen: i64,
    pub method: String,
    #[serde(default)]
    pub trade_no: Option<String>,
    /// 解约/换签后仍要给这单登记付款时的**复核确认**。默认 false＝该户与代发组织已无生效协议就拦住，
    /// 需界面让出纳明确勾选「已复核（如已改自领、线下结清）」才放行；改付别家始终硬拦。
    #[serde(default)]
    pub confirm_terminated: bool,
    /// P0-05：付款框加载时显示的收款账户尾号。写事务里若组织改了卡（尾号不符）→ 整笔退回重确认。
    #[serde(default)]
    pub expected_account_tail: Option<String>,
    /// 兼容旧版单笔付款传入的账号。选定 payee_account_id 时只使用后端账户快照。
    /// 写入 `payment_record.account_enc` 供对账与导出；该密文列**不经任何读路径出门**
    /// （见 `payments.rs` 列清单与 payments_contract 的防外流用例）。
    #[serde(default)]
    pub account: Option<String>,
    /// 付款备注（选填）：所有登记付款都可写一句话，落 `payment_record.remark` 供对账与追溯。
    #[serde(default)]
    pub remark: Option<String>,
    /// 我方付款资金账户 id（0056）。银行转账必须能解析到可用账户；挂账核销不得传。
    #[serde(default)]
    pub payer_account_id: Option<i64>,
    pub payee_account_id: Option<i64>,
    #[allow(dead_code)]
    #[serde(default)]
    pub operator_id: Option<i64>,
}

/// 一笔核销的**实际收款方**。缺省（`None`）时由 [`apply_ticket_payment`] 从结算单自己推：
/// 售粮人＝本人直付、旧代收方式＝该方式绑定的主体。按组织汇总付款必须显式传这一份，
/// 因为一次汇款的收款主体在请求层面就被钉成了一家（§业务规则 5）。
pub(crate) struct TicketPayee {
    pub party_id: i64,
    pub name: String,
    /// `self` 本人直付 / `agency` 代付粮款（写进 §9.18 `payee_purpose`）
    pub purpose: &'static str,
    /// 收款账号快照（明文入 `account_enc`，与档案同一过渡态口径；不经任何读路径出门）
    pub account: Option<String>,
}

/// 一张票的一次核销（单票补录与批量付款共用的内核）。
///
/// 校验顺序与话术沿用 `record_payment` 原版：查无此单 → 已撤销 → 金额≤0 → 超额。
/// 超额读的是**当下**的 `paid_fen`——批量付款靠这一点防重复付：同一批二次提交时
/// 票已付清、尚欠归零，金额必然超出，整批被拒。返回 (结算单 id, 付款流水号)。
pub(crate) fn apply_ticket_payment(
    conn: &Connection,
    actor: &AuthProfile,
    settle_no: &str,
    amount_fen: i64,
    method: &str,
    trade_no: Option<&str>,
    account: Option<&str>,
    batch_no: Option<&str>,
    now: &str,
    payee: Option<TicketPayee>,
    confirm_terminated: bool,
    expected_account_tail: Option<&str>,
    remark: Option<&str>,
    payer: Option<&crate::fund_accounts::PayerSnapshot>,
    payee_account_id: Option<i64>,
) -> Result<(i64, String), String> {
    type Head = (i64, String, String, i64, i64, String, i64, String, Option<i64>, Option<String>, Option<String>);
    let head: Option<Head> = conn
        .query_row(
            "SELECT s.id, s.settle_no, COALESCE(s.payee_name, p.name), s.payable_fen, s.paid_fen, s.status,
                    s.party_id, s.payee_choice, s.payee_party_id,
                    CAST(s.payee_account_enc AS TEXT), s.payee_account_name
             FROM settlement s JOIN party p ON p.id = s.party_id WHERE s.settle_no = ?1",
            params![settle_no],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?)),
        )
        .optional()
        .map_err(|e| format!("读取结算单失败：{e}"))?;
    let Some((id, settle_no, payee_name, payable, paid, status, seller_party_id, payee_choice, designated_party_id, snap_account, snap_holder)) = head else {
        return Err(format!("结算单 {settle_no} 查无此单，请刷新后重新勾选"));
    };
    if status == "revoked" {
        return Err(format!("结算单 {settle_no} 已撤销，不能再登记付款"));
    }
    let unpaid = payable - paid;
    if amount_fen <= 0 {
        return Err(format!("结算单 {settle_no} 的本次付款金额必须大于 0"));
    }
    if amount_fen > unpaid {
        return Err(format!(
            "结算单 {settle_no}：本次付款 {} 元超出未付余额 {} 元",
            yuan_text(amount_fen),
            yuan_text(unpaid)
        ));
    }

    // 付款幂等（P0）：同一结算单 + 同一外部交易流水号只认一次，防连点/重放把一笔部分付款记成两笔。
    // 判据只取非空 trade_no——批量付款各票 settlement_id 不同、共用一个流水号不受影响；空流水号
    // （现金/代收免填）入库即 NULL，NULL 在 SQLite 唯一位上互不相等，本就不该互相顶掉。
    // 不加数据库层 UNIQUE 索引：存量库里可能已有重复行，加约束会让升级迁移像 0050 那样整段回滚卡死。
    if let Some(t) = trade_no.map(str::trim).filter(|t| !t.is_empty()) {
        let dup: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM payment_record WHERE settlement_id = ?1 AND trade_no = ?2 AND reversed = 0",
                params![id, t],
                |r| r.get(0),
            )
            .map_err(|e| format!("检查付款流水是否重复失败：{e}"))?;
        if dup > 0 {
            return Err(format!(
                "交易流水号 {t} 在结算单 {settle_no} 上已登记过付款，疑似重复提交，请勿重复记账"
            ));
        }
        // 同一条银行/转账凭证只对应**一次汇款**：不得再出现在别的结算单上（除非是同一次汇总付款里的
        // 其它票——它们共用同一个 batch_no）。否则「一张银行回单记给两张单」＝金额虚高、对账串号（audit_10）。
        let other: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM payment_record
                   WHERE trade_no = ?1 AND reversed = 0 AND settlement_id <> ?2
                     AND (?3 IS NULL OR batch_no IS NULL OR batch_no <> ?3)",
                params![t, id, batch_no],
                |r| r.get(0),
            )
            .map_err(|e| format!("检查交易流水号占用失败：{e}"))?;
        if other > 0 {
            return Err(format!(
                "交易流水号 {t} 已用于另一笔付款，一次汇款只能对应一个流水号；请核对后改用正确流水或分开登记"
            ));
        }
    }

    // 无流水号的现金/代收付款（trade_no 空，上面那条唯一判据够不着）：以「同票 + 同金额 + 一分钟窗」
    // 挡下连点/重放。正常隔一阵再付同额尾款不受影响；真误伤时改一次金额即可放行。
    if trade_no.map(|t| t.trim()).filter(|t| !t.is_empty()).is_none() {
        let dup: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM payment_record
                   WHERE settlement_id = ?1 AND reversed = 0 AND amount_fen = ?2
                     AND COALESCE(trade_no, '') = ''
                     AND julianday(?3) - julianday(paid_at) < 60.0 / 86400",
                params![id, amount_fen, now],
                |r| r.get(0),
            )
            .map_err(|e| format!("检查付款是否重复失败：{e}"))?;
        if dup > 0 {
            return Err(format!(
                "结算单 {settle_no} 一分钟内已登记过一笔相同金额（{} 元）的付款，疑似重复提交；若确为再次付款，请核对后稍候重试",
                yuan_text(amount_fen)
            ));
        }
    }

    // 实际收款主体、支付渠道、账号三者各归一列（0053 / §9.37–§9.38）。三个付款入口共用同一把尺子：
    //  - 显式传入（按组织汇总）：主体＝那家组织，账号＝付款此刻组织档案快照（已在请求层钉死）；
    //  - 票已指定归属（self/org）：流水主体必须等于票上主体，旧「代收方式」码不得改写它
    //    （否则「票打农户、钱归别村」），主体是代发组织时账号一律取组织档案、忽略请求侧传入；
    //  - 票未指定（unset）：付现金/转账即归本人并锁定；用旧代收方式指路到某单位，则要求该户对该单位
    //    有**今天有效**的协议，否则拒绝——旧代收只作历史兼容，不再自动决定新业务的钱去向。
    let acct_in = account.map(str::trim).filter(|a| !a.is_empty()).map(str::to_string);
    let org_acct = |conn: &Connection, pid: i64| -> Result<Option<String>, String> {
        conn.query_row(
            "SELECT CAST(bank_account_enc AS TEXT) FROM party WHERE id = ?1",
            params![pid],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()
        .map(|o| o.flatten().map(|a| a.trim().to_string()).filter(|a| !a.is_empty()))
        .map_err(|e| format!("读取收款组织账号失败：{e}"))
    };
    // 「代发主体是否可用」——单笔侧与结算侧同一把尺子（P0-05 复审）：既看 `disbursement_org.status`，
    // 也看 `party.status/deleted_at`。旧代码只查前者，导致「档案停用/删除后已指定单仍能单笔付款」。
    let is_org = |conn: &Connection, pid: i64| -> Result<bool, String> {
        crate::disbursement::org_usable(conn, pid)
    };
    // 是否是「注册过的代发组织」（不论启用/停用）：用于区分「代发主体被停用」（须拦）与
    // 「纯历史代收单位从没启用过代发资格」（放行）。
    let is_registered_org = |conn: &Connection, pid: i64| -> Result<bool, String> {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM disbursement_org WHERE party_id = ?1)",
            params![pid],
            |r| r.get(0),
        )
        .map_err(|e| format!("读取代发组织失败：{e}"))
    };
    let mut lock_self = false;
    let mut lock_org: Option<(i64, Option<i64>)> = None;
    let (mut payee_name, payee_party_id, payee_purpose, account_enc): (String, Option<i64>, Option<&'static str>, Option<String>) = match payee {
        Some(p) => (p.name, Some(p.party_id), Some(p.purpose), p.account.filter(|a| !a.trim().is_empty())),
        None => {
            let kind = crate::orders::payment_method_kind(conn, method)?;
            let is_agency = kind.as_deref() == Some("agency");
            let agency_through = || -> Result<Option<i64>, String> {
                conn.query_row("SELECT through_party_id FROM payment_method_def WHERE code = ?1", params![method], |r| r.get(0))
                    .optional()
                    .map_err(|e| format!("读取代收主体失败：{e}"))
            };
            match payee_choice.as_str() {
                "self" => {
                    // 本人直付的单只能用**实际渠道**（现金/银行转账）付款；拿一条旧「代收方式」码来付本人，
                    // 会把流水的用途写成 self、渠道却写成代收码，日后对账两边都对不上（P0-03）。
                    if is_agency {
                        return Err(format!(
                            "结算单 {settle_no} 已明确「付给本人」，不能按代收方式「{method}」登记；请到「付款挂账 › 按组织」走代发"
                        ));
                    }
                    (payee_name, Some(seller_party_id), Some("self"), acct_in)
                }
                "org" => {
                    let subj = designated_party_id.unwrap_or(seller_party_id);
                    if is_agency {
                        let through = agency_through()?;
                        if through.is_some() && through != Some(subj) {
                            return Err(format!(
                                "结算单 {settle_no} 已指定由「{payee_name}」代发，不能改用旧代收方式「{method}」付款，请到「付款挂账 › 按组织」登记"
                            ));
                        }
                    }
                    // 票已归到一家代发组织：账号一律取该组织档案（忽略请求侧传入，防「票打农户、钱进农户卡」）；
                    // 组织被停用、或走非现金却没登记银行账号 → 单笔同样拦下（与汇总付款同一把尺子）。
                    if is_registered_org(conn, subj)? {
                        if !is_org(conn, subj)? {
                            return Err(format!("「{payee_name}」的代发资格已停用，请到「代发组织」重新启用或改付本人"));
                        }
                        // P0-03：这家代发组织是真资格主体，登记付款要有「今天确有效力」的协议作依据。
                        // 纯历史默认代收码自动归过来、却没有签约的单（contract_id 为空），不能凭空登记付款
                        // —— 必须先在「付款挂账 › 按组织」逐票指定/复核（解约户即便重签同家也走下面的复核闸）。
                        if !confirm_terminated {
                            let has_basis = crate::disbursement::effective_contract(conn, seller_party_id, &crate::disbursement::today_str())?
                                .map(|c| c.org_party_id) == Some(subj);
                            if !has_basis {
                                return Err(format!(
                                    "「{payee_name}」与该户当前没有生效中的代发协议，不能按旧代收方式登记付款；请先补签或在「付款挂账 › 按组织」逐票确认"
                                ));
                            }
                        }
                        let acct = org_acct(conn, subj)?;
                        if method != "cash" && acct.is_none() && payee_account_id.is_none() {
                            return Err(format!("「{payee_name}」档案里没有登记银行账号，请先补全档案或改用现金登记"));
                        }
                        (payee_name, Some(subj), Some("agency"), acct)
                    } else {
                        // 从没启用过代发资格的历史代收单位：沿用请求侧账号，保持旧行为
                        (payee_name, Some(subj), Some("agency"), acct_in.clone())
                    }
                }
                _ => {
                    // unset：本次付款即定归属并锁定，之后不得改判
                    if is_agency {
                        let subj = agency_through()?
                            .ok_or_else(|| format!("代收方式「{method}」未绑定收款单位，不能据此登记付款"))?;
                        let name = crate::orders::agency_payee(conn, method)?;
                        // P0-05/06 复审：未指定单借旧代收码归集，必须有「今天有效 + 主体可用 + 账号齐备」的
                        // 真实签约依据。缺任何一项都拒绝（不再出现「无协议也能登记付款 / 停用主体仍可收款 /
                        // 组织没账号却能挂账转账」）。
                        let ec = crate::disbursement::effective_contract(conn, seller_party_id, &crate::disbursement::today_str())?;
                        let cid = match &ec {
                            Some(c) if c.org_party_id == subj => Some(c.id),
                            Some(c) => {
                                return Err(format!(
                                    "结算单 {settle_no} 该户今天已由「{cname}」代发，不能改用旧代收方式「{name}」付款",
                                    cname = c.org_name
                                ));
                            }
                            None => {
                                return Err(format!(
                                    "结算单 {settle_no} 该户当前与「{name}」没有生效中的代发协议，不能按旧代收方式登记付款；请先补签或改付本人"
                                ));
                            }
                        };
                        if !is_org(conn, subj)? {
                            return Err(format!(
                                "「{name}」的代发资格已停用或档案失效，不能按旧代收方式登记付款"
                            ));
                        }
                        let acct = org_acct(conn, subj)?;
                        if method != "cash" && acct.is_none() && payee_account_id.is_none() {
                            return Err(format!(
                                "「{name}」档案里没有登记银行账号，请先补全档案或改用现金登记"
                            ));
                        }
                        lock_org = Some((subj, cid));
                        (name, Some(subj), Some("agency"), acct)
                    } else {
                        lock_self = true;
                        (payee_name, Some(seller_party_id), Some("self"), acct_in)
                    }
                }
            }
        }
    };
    let recipient = crate::party_banks::resolve(conn, payee_party_id, method, payee_account_id)?;
    // 收款账户/户名漂移闸（audit_24 / probe_36 / probe_44）：归属到代发组织时已把组织账号+户名快照进单据（0054）。
    // 付款此刻取现值比对，只要**快照存在**且账号或户名有任何改动（含「尾号没变但换了卡」「只改户名」）→ 拦下重确认。
    // 快照为 NULL 的历史/回填单跳过，保持旧行为不变。
    if payee_purpose == Some("agency") {
        if let (Some(_), Some(drift_org)) = (snap_account.as_ref().or(snap_holder.as_ref()), payee_party_id) {
            let norm = |s: Option<String>| s.map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
            let live: (Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT CAST(bank_account_enc AS TEXT), bank_account_name FROM party WHERE id = ?1",
                    params![drift_org],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap_or((None, None));
            if norm(live.0) != norm(snap_account.clone()) || norm(live.1) != norm(snap_holder.clone()) {
                return Err(format!(
                    "「{payee_name}」的收款账户或户名在核对后已变更，请刷新单据、逐票复核收款信息后重新登记"
                ));
            }
        }
    }
    // 解约/换签后的复核闸（业务规则 4）：这单当初**凭协议**归到某代发组织（settlement.contract_id 有值），
    // 但该户如今对这家组织已无生效协议（解约或换签走了）→ 不自动放行，需调用方复核确认。
    // 只拦「有协议依据、现协议已失效」的代发单；纯历史代收（无 contract_id）不受影响；改付别家始终由上面硬拦。
    if payee_purpose == Some("agency") {
        if payee_party_id.is_some() {
            // 依据以**这张单当初引用的那份协议**为准（contract_id），而不是「这户今天对这家组织是否还有任意一份有效约」。
            // 否则「解约后又重签同一家」会让旧单被新约自动放行——旧单必须逐笔复核（P0-02 / audit_22）。
            let own_contract: Option<i64> = conn
                .query_row("SELECT contract_id FROM settlement WHERE id = ?1", params![id], |r| r.get::<_, Option<i64>>(0))
                .optional()
                .map_err(|e| format!("读取签约依据失败：{e}"))?
                .flatten();
            if own_contract.is_some() && !confirm_terminated {
                let still_effective = own_contract
                    .and_then(|cid| {
                        conn.query_row(
                            "SELECT EXISTS(SELECT 1 FROM party_disbursement_contract WHERE id = ?1 AND status = 'active'
                               AND effective_date <= date('now','localtime')
                               AND (expiry_date IS NULL OR expiry_date >= date('now','localtime')))",
                            params![cid],
                            |r| r.get::<_, bool>(0),
                        )
                        .ok()
                    })
                    .unwrap_or(false);
                if !still_effective {
                    return Err(format!(
                        "「{payee_name}」与该户的代发协议已不在有效期（解约或换签所致），登记这笔粮款需要逐笔复核确认"
                    ));
                }
            }
        }
    }
    if let Some((subj, cid)) = lock_org {
        payee_name = conn
            .query_row("SELECT name FROM party WHERE id = ?1", params![subj], |r| r.get::<_, String>(0))
            .unwrap_or_else(|_| payee_name.clone());
        conn.execute(
            "UPDATE settlement SET payee_choice = 'org', payee_party_id = ?2, contract_id = ?3, payee_name = ?4, updated_at = ?5 WHERE id = ?1",
            params![id, subj, cid, payee_name, now],
        )
        .map_err(|e| format!("锁定代发收款组织失败：{e}"))?;
        crate::disbursement::snapshot_org_payee(conn, id, subj)?;
        audit(conn, actor, "settlement.designate", "settlement", &settle_no, Some(&format!("付款时顺带指定由「{payee_name}」代发（协议 {}）", cid.map(|x| x.to_string()).unwrap_or_else(|| "待补".into()))), None);
    } else if lock_self {
        conn.execute(
            "UPDATE settlement SET payee_choice = 'self', payee_party_id = ?2, payee_name = ?3, updated_at = ?4 WHERE id = ?1",
            params![id, seller_party_id, payee_name, now],
        )
        .map_err(|e| format!("锁定收款本人失败：{e}"))?;
    }

    // P0-05（单笔）：付款框核对过的组织账户尾号，此刻若已改卡 → 拦住重确认，别按旧屏静默打款到新账户。
    if payee_purpose == Some("agency") {
        if let Some(exp) = expected_account_tail.map(str::trim).filter(|t| !t.is_empty()) {
            let now_tail = recipient.as_ref().map(|s| s.account.tail.clone()).or_else(|| account_enc.as_deref().map(|a| a.chars().rev().take(4).collect::<String>().chars().rev().collect::<String>()));
            if now_tail.as_deref() != Some(exp) {
                return Err(format!("收款账户已变更（核对时尾号 {exp}，现在为 {}），请刷新后重新确认再登记", now_tail.unwrap_or_else(|| "无".into())));
            }
        }
    } else if expected_account_tail.map(str::trim).is_some_and(|t| !t.is_empty()) {
        // 旧屏核对时这是代发票（带组织账户尾号），此刻已改付本人 → 尾号失去意义，须刷新后重新确认，
        // 绝不拿「组织账户」的核对凭证给本人付款记账（probe_38）。
        return Err("本单收款方已变更，请刷新后重新确认再登记".into());
    }

    let pay_no = next_no(conn, "FK")?;
    let remark = remark.map(str::trim).filter(|r| !r.is_empty());
    conn.execute(
        "INSERT INTO payment_record (pay_no, settlement_id, order_id, amount_fen, method, trade_no, payee_name, account_enc, paid_at, operator_id, reversed, batch_no, created_at, created_by, payee_party_id, payee_purpose, remark,
            payer_account_id, payer_account_name, payer_bank_name, payer_holder_name, payer_account_tail,
            payee_account_id, payee_bank_name, payee_holder_name, payee_account_tail)
         VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?10, ?7, ?8, 0, ?9, ?7, ?8, ?11, ?12, ?13,
            ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)",
        params![
            pay_no, id, amount_fen, method,
            trade_no.filter(|t| !t.is_empty()),
            payee_name, now, actor.id,
            batch_no,
            recipient.as_ref().map(|s| &s.encrypted as &dyn rusqlite::ToSql).unwrap_or(&account_enc),
            payee_party_id,
            payee_purpose,
            remark,
            payer.map(|p| p.id),
            payer.map(|p| p.name.as_str()),
            payer.and_then(|p| p.bank_name.as_deref()),
            payer.and_then(|p| p.holder_name.as_deref()),
            payer.and_then(|p| p.account_tail.as_deref()),
            recipient.as_ref().map(|s| s.account.id),
            recipient.as_ref().map(|s| &s.account.bank_name),
            recipient.as_ref().map(|s| &s.account.holder),
            recipient.as_ref().map(|s| &s.account.tail),
        ],
    )
    .map_err(|e| format!("付款流水写入失败：{e}"))?;

    let new_paid = paid + amount_fen;
    let new_status = if new_paid >= payable { "paid" } else { "partial" };
    conn.execute(
        "UPDATE settlement SET paid_fen = ?2, payment_status = ?3, main_method = ?4, updated_at = ?5 WHERE id = ?1",
        params![id, new_paid, new_status, method, now],
    )
    .map_err(|e| format!("更新结算单付款状态失败：{e}"))?;

    // 磅单侧分摊：按结算明细 seq 逐单填满该行应付，余数轮到下一单（末单承担四舍五入差）
    let rows: Vec<(i64, i64)> = conn
        .prepare_cached(
            "SELECT so.order_id, COALESCE(o.payable_amount_fen, 0)
             FROM settlement_order so JOIN weigh_order o ON o.id = so.order_id
             WHERE so.settlement_id = ?1 ORDER BY so.seq",
        )
        .and_then(|mut st| st.query_map(params![id], |r| Ok((r.get(0)?, r.get(1)?))).and_then(|m| m.collect::<Result<Vec<_>, _>>()))
        .map_err(|e| format!("读取结算明细失败：{e}"))?;
    let mut left = new_paid;
    for (order_id, order_payable) in rows {
        let alloc = left.min(order_payable.max(0));
        left -= alloc;
        let o_status = if order_payable > 0 && alloc >= order_payable {
            "paid"
        } else if alloc > 0 {
            "partial"
        } else {
            "unpaid"
        };
        conn.execute(
            "UPDATE weigh_order SET
                paid_amount_fen = ?2, payment_status = ?3, payment_method = ?4,
                paid_at = CASE WHEN ?3 = 'paid' THEN COALESCE(paid_at, ?5) ELSE paid_at END,
                updated_at = ?5
             WHERE id = ?1",
            params![order_id, alloc, o_status, method, now],
        )
        .map_err(|e| format!("回写磅单付款状态失败：{e}"))?;
    }

    let batch_note = batch_no.map(|b| format!("，汇总付款单 {b}")).unwrap_or_default();
    audit(
        conn,
        actor,
        "pay.record",
        "settlement",
        &settle_no,
        Some(&format!("登记付款 {pay_no} {} 元（{}）{batch_note}", yuan_text(amount_fen), method)),
        None,
    );
    Ok((id, pay_no))
}

pub fn record_payment(conn: &Connection, actor: &AuthProfile, input: RecordPaymentInput) -> Result<Option<Settlement>, String> {
    record_payment_core(conn, actor, input, false)
}

/// 裸登记入口（`false`）会拦住已指定代发的单据：那条路径拿不到「打开付款表单时看到的收款方」，
/// 旧表单在单据被改付后会照付新主体（audit_26）。带收款方核对的入口（`payment_add_targeted` →
/// `record_targeted_payment`，`true`）已在调用处逐字段比对过归属，可放行写流水。
fn record_payment_core(
    conn: &Connection,
    actor: &AuthProfile,
    input: RecordPaymentInput,
    allow_designated_org: bool,
) -> Result<Option<Settlement>, String> {
    if input.amount_fen <= 0 {
        return Err("本次付款金额必须大于 0".into());
    }
    // direct（当场直付）与 agency（代收方式付款，登记即支付成功）都放行；
    // 其余 kind 一律不认。代收付款没有外部交易流水号可填，豁免流水号校验。
    let kind = crate::orders::payment_method_kind(conn, &input.method)?;
    if !matches!(kind.as_deref(), Some("direct") | Some("agency")) {
        return Err(format!("未知付款方式「{}」", input.method));
    }
    let is_agency = kind.as_deref() == Some("agency");
    let trade_no = input.trade_no.clone().unwrap_or_default().trim().to_string();
    if !is_agency && input.method != "cash" && trade_no.is_empty() {
        return Err("非现金付款请填交易流水号，便于对账".into());
    }
    if !allow_designated_org {
        let (designated, basis): (Option<String>, Option<i64>) = conn
            .query_row(
                "SELECT payee_choice, contract_id FROM settlement WHERE settle_no = ?1",
                params![input.settle_no],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("读取收款方失败：{e}"))?
            .unwrap_or((None, None));
        // 已凭签约指定代发的单据（有 contract_id）只能走带收款方核对的入口，避免旧表单在被改付后照付新主体（audit_26）。
        // 仅挂在旧「代收方式」码上的历史兼容单（contract_id 为空）仍可像普通单一样逐笔核销，与存量兼容口径一致。
        if designated.as_deref() == Some("org") && basis.is_some() {
            return Err("本单已指定代发组织，请到「付款挂账 › 按组织」汇总登记，或在结算单逐票核对收款方后付款".into());
        }
    }

    let now = now_iso();
    let payer = crate::fund_accounts::resolve_payer(conn, &input.method, input.payer_account_id)?;
    let (id, _pay_no) = apply_ticket_payment(conn, actor, &input.settle_no, input.amount_fen, &input.method, Some(&trade_no), input.account.as_deref(), None, &now, None, input.confirm_terminated, input.expected_account_tail.as_deref(), input.remark.as_deref(), payer.as_ref(), input.payee_account_id)?;
    load_settlement_by_id(conn, id)
}

/// 将整张未付结算单归到某个代收方式（付款挂账里按支付方式可筛出）。只指定收款单位，不生成付款流水。
pub fn assign_agency(
    conn: &Connection, actor: &AuthProfile, no: &str, method: &str, expected_fen: i64,
) -> Result<Settlement, String> {
    let payee = crate::orders::agency_payee(conn, method)?;
    // P0-04 复审：旧代收入口把单据归到某代收单位时，收款主体 ID 必须与方式码绑定的单位**一起**改，
    // 否则会出现「名称写乙村、payee_party_id 还是甲村」的错位（audit_25）。归属同步锁成 org。
    let id: i64 = conn.query_row(
        "UPDATE settlement SET agency_method_code=?2, payee_name=?3, payee_choice='org',
                payee_party_id=(SELECT through_party_id FROM payment_method_def WHERE code=?2),
                contract_id=(SELECT c.id FROM party_disbursement_contract c
                              WHERE c.farmer_party_id=settlement.party_id AND c.org_party_id=(SELECT through_party_id FROM payment_method_def WHERE code=?2)
                                AND c.status='active'
                                AND c.effective_date<=date('now','localtime')
                                AND (c.expiry_date IS NULL OR c.expiry_date>=date('now','localtime'))
                              ORDER BY c.effective_date DESC, c.id DESC LIMIT 1),
                payee_account_enc=NULL, updated_at=?4
         WHERE settle_no=?1 AND status='normal' AND payment_status='unpaid'
           AND paid_fen=0 AND payable_fen=?5 AND payable_fen>0 AND agency_method_code IS NULL
           AND NOT EXISTS(SELECT 1 FROM payment_record r WHERE r.settlement_id=settlement.id AND r.reversed=0)
         RETURNING id",
        params![no, method, payee, now_iso(), expected_fen], |r| r.get(0),
    ).optional().map_err(|e| format!("指定代收方式失败：{e}"))?
        .ok_or("只能将全额未付且尚未归集的结算单转为代收付，请刷新确认金额和状态")?;
    crate::system::try_audit(conn, actor, "settlement.assign_agency", "settlement", no,
        &format!("转入代收付待归集清单：{payee}（{method}）"))?;
    load_settlement_by_id(conn, id)?.ok_or_else(|| "结算单不存在".into())
}

// ---------------------------------------------------------------- 批量付款

/// 批量付款的一张票：结算单号 + 本次为它付的金额（默认 = 该票当前尚欠）。
#[derive(Debug, Deserialize)]
pub struct BatchPayLine {
    pub settle_no: String,
    pub amount_fen: i64,
}

/// 一次汇总付款：同一个售粮人的若干张结算单，共享一个汇总付款单号（HZ）。
#[derive(Debug, Deserialize)]
pub struct BatchPayInput {
    pub lines: Vec<BatchPayLine>,
    pub method: String,
    #[serde(default)]
    pub trade_no: Option<String>,
    /// 我方付款资金账户 id（0056）：同一次汇总付款共用同一个账户
    #[serde(default)]
    pub payer_account_id: Option<i64>,
    pub payee_account_id: Option<i64>,
    #[allow(dead_code)]
    #[serde(default)]
    pub operator_id: Option<i64>,
}

/// 批量付款的回执：汇总单号 + 本次合计 + 逐票写库后的最新状态（前端逐票出结算凭证用）。
#[derive(Debug, Clone, Serialize)]
pub struct BatchPayResult {
    pub batch_no: String,
    pub total_fen: i64,
    pub settlements: Vec<Settlement>,
}

/// 「同一个人」的历史闸口：过去 pay_batch 要求整批同一 party_id，2026-12-13 起前端
/// 跨人勾选会弹确认后放行，这里只留查单用的反查。
fn party_of(conn: &Connection, settle_no: &str) -> Result<Option<i64>, String> {
    conn.query_row("SELECT party_id FROM settlement WHERE settle_no = ?1", params![settle_no], |r| r.get(0))
        .optional()
        .map_err(|e| format!("读取结算单失败：{e}"))
}

pub fn pay_batch(conn: &Connection, actor: &AuthProfile, input: BatchPayInput) -> Result<BatchPayResult, String> {
    if input.lines.is_empty() {
        return Err("请至少勾选一张要付款的结算单".into());
    }
    // 按人批付＝把钱付给售粮人本人，只认**实际渠道**（direct）。旧的「代收方式」码是收款主体不是渠道，
    // 混进批付会让一笔钱一半记本人一半记组织（P0-03）——要代发请走「付款挂账 › 按组织」。
    let kind = crate::orders::payment_method_kind(conn, &input.method)?;
    if kind.as_deref() != Some("direct") {
        return Err(format!("付款方式「{}」不是可用的实际渠道；按人付款请选现金/银行转账，代发请到「付款挂账 › 按组织」登记", input.method));
    }
    let trade_no = input.trade_no.clone().unwrap_or_default().trim().to_string();
    if input.method != "cash" && trade_no.is_empty() {
        return Err("非现金付款请填交易流水号，便于对账".into());
    }
    // 同号提交两行视为笔误，直接拦——与其在分摊处算出怪数，不如让人重选
    let mut seen = std::collections::BTreeSet::new();
    for line in &input.lines {
        if !seen.insert(line.settle_no.as_str()) {
            return Err(format!("结算单 {} 在清单里出现了两次，请检查勾选", line.settle_no));
        }
    }

    // 逐票校验存在性。跨人不再硬拦：前端勾选跨人时会弹确认提示，确认后就合并进
    // 同一张汇总付款单（每位售粮人在流水里仍按各自的票分摊，audit 与流水可对回人）。
    for line in &input.lines {
        let party = party_of(conn, &line.settle_no)?;
        if input.payee_account_id.is_some() {
            crate::party_banks::resolve(conn, party, &input.method, input.payee_account_id)?;
        }
        if party.is_none() {
            return Err(format!("结算单 {} 查无此单，请刷新后重新勾选", line.settle_no));
        }
        // 已指定代发组织的票**不在「按人付款」这条路上**（§业务规则 5）：一次汇款只有一个收款主体，
        // 把 org 单混进按人批次，钱就按单上指定的组织出去了，而界面说的是"付给张三"。
        let org: Option<String> = conn
            .query_row(
                "SELECT COALESCE(s.payee_name, '') FROM settlement s WHERE s.settle_no = ?1 AND s.payee_choice = 'org'",
                params![line.settle_no],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("读取结算单失败：{e}"))?;
        if let Some(name) = org {
            return Err(format!(
                "结算单 {} 已指定由「{name}」代发，请到「付款挂账 › 按组织」汇总登记；要改付本人请先在单据上重选收款方",
                line.settle_no
            ));
        }
    }

    let now = now_iso();
    let payer = crate::fund_accounts::resolve_payer(conn, &input.method, input.payer_account_id)?;
    let batch_no = next_no(conn, "HZ")?;
    let mut total = 0i64;
    let mut ids = Vec::with_capacity(input.lines.len());
    for line in &input.lines {
        let (id, _pay_no) = apply_ticket_payment(
            conn,
            actor,
            &line.settle_no,
            line.amount_fen,
            &input.method,
            Some(&trade_no),
            None,
            Some(&batch_no),
            &now,
            None,
            false,
            None,
            None,
            payer.as_ref(),
            input.payee_account_id,
        )?;
        total += line.amount_fen;
        ids.push(id);
    }

    let mut settlements = Vec::with_capacity(ids.len());
    for id in &ids {
        settlements.push(load_settlement_by_id(conn, *id)?.ok_or_else(|| "读取结算单失败：单据在读取途中消失".to_string())?);
    }
    Ok(BatchPayResult { batch_no, total_fen: total, settlements })
}

// ------------------------------------------------------------ 按组织汇总付款（代发）

/// 一次按代发组织登记的汇款：可跨农户，**不可**夹带本人直付、别的组织或别的账户。
#[derive(Debug, Deserialize)]
pub struct OrgPayInput {
    /// 收款组织（§9.37 那家；同时是流水的实际收款主体）
    pub org_party_id: i64,
    /// 逐票分摊：结算单号 + 本次为它付多少（可小于该单尚欠）
    pub lines: Vec<BatchPayLine>,
    /// **实际支付渠道**（`cash`/`bank`/…）。旧「代收方式」那批伪码不许出现在这里。
    pub method: String,
    /// 明细合计，即界面「本次登记 ¥10,000.00」那一格。逐票之和必须等于它（§业务规则 5）
    pub total_fen: i64,
    #[serde(default)]
    pub trade_no: Option<String>,
    /// 解约/换签后仍登记该户代发粮款的复核确认（与 [`RecordPaymentInput::confirm_terminated`] 同义）。
    #[serde(default)]
    pub confirm_terminated: bool,
    /// P0-05：弹窗里核对的组织账户尾号，提交时若档案已改卡（尾号不符）→ 整批退回重确认。
    #[serde(default)]
    pub expected_account_tail: Option<String>,
    #[allow(dead_code)]
    #[serde(default)]
    pub operator_id: Option<i64>,
    #[serde(default)]
    pub remark: Option<String>,
    /// 我方付款资金账户 id（0056）：整批共用同一个账户
    #[serde(default)]
    pub payer_account_id: Option<i64>,
    pub payee_account_id: Option<i64>,
}

/// 按组织登记已付。整批在**同一事务**里（命令层 `write_tx` 给的），任何一票不过即整笔回滚——
/// 现场表现是"一句中文提示 + 别的票一分没动"，而不是"付了三张第四张报错留着半批"。
///
/// 校验清单（对应 §业务规则 5 的每一句）：
///  1. 收款主体唯一：每票的归属必须是本组织；未指定单在此**顺带指定**（要求该户今天有有效协议）；
///     已指定本人的、指定了别家的、还挂在旧代收方式上的 → 逐票点名后整批拒绝；
///  2. 渠道必须是启用中的**实际**直付渠道；代收方式码不是渠道；
///  3. 银行转账必须有流水号（不因收款方是组织就免填）；
///  4. 逐票金额 > 0 且 ≤ 该单尚欠；明细合计 == 本次实付；
///  5. 账号取付款此刻组织档案的现值快照（不做请求侧传值：一次汇款打一个账户，界面只有掩码尾号，
///     传全号反而多一条外流路径）；档案没账号又不付现金就拦下；
///  6. 同一 `trade_no` 在同一张单上已登记过 → 重复提交，拒绝（防连点/重放）。
pub fn pay_org_batch(conn: &Connection, actor: &AuthProfile, input: OrgPayInput) -> Result<BatchPayResult, String> {
    if input.lines.is_empty() {
        return Err("请至少勾选一张要付款的结算单".into());
    }
    // 同号重复勾选先拦（与按人付款同一条），否则合计对不上却查不出是哪一行点的
    let mut seen = std::collections::BTreeSet::new();
    for line in &input.lines {
        if !seen.insert(line.settle_no.as_str()) {
            return Err(format!("结算单 {} 在清单里出现了两次，请检查勾选", line.settle_no));
        }
    }
    let sum: i64 = input.lines.iter().map(|l| l.amount_fen).sum();
    if input.total_fen <= 0 {
        return Err("本次登记金额必须大于 0".into());
    }
    if sum != input.total_fen {
        return Err(format!(
            "分户明细合计 {} 元与本次登记金额 {} 元不一致，请核对后重新提交",
            yuan_text(sum),
            yuan_text(input.total_fen)
        ));
    }
    // 渠道：必须是启用中的直付方式。代收方式码（kind='agency'）是"主体"不是"渠道"，0053 起不再出现在流水上
    let kind = crate::orders::payment_method_kind(conn, &input.method)?;
    if kind.as_deref() != Some("direct") {
        return Err(format!(
            "支付方式「{}」不是可用的实际渠道（选现金/银行转账等直付渠道；代收单位是收款方，不是支付方式）",
            input.method
        ));
    }
    let trade_no = input.trade_no.clone().unwrap_or_default().trim().to_string();
    if input.method != "cash" && trade_no.is_empty() {
        return Err("银行转账等非现金付款必须填交易流水号，代发也不例外".into());
    }

    // 收款组织：档案在册 + 资格启用 + 银行渠道时账号齐备
    let org: Option<(String, Option<String>, String)> = conn
        .query_row(
            "SELECT p.name, CAST(p.bank_account_enc AS TEXT), p.status FROM party p WHERE p.id = ?1 AND p.deleted_at IS NULL",
            params![input.org_party_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取代发组织失败：{e}"))?;
    let (org_name, org_account, party_status) = org.ok_or_else(|| "代发组织档案不存在或已删除，请刷新".to_string())?;
    if party_status != "active" {
        return Err(format!("「{org_name}」档案已停用，不能登记付款"));
    }
    let org_enabled: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM disbursement_org WHERE party_id = ?1 AND status = 'active')", params![input.org_party_id], |r| r.get(0))
        .map_err(|e| format!("读取代发资格失败：{e}"))?;
    if !org_enabled {
        return Err(format!("「{org_name}」的代发资格已停用，请到「代发组织」重新启用或改付本人"));
    }
    let acct = org_account.map(|a| a.trim().to_string()).filter(|a| !a.is_empty());
    let selected = crate::party_banks::resolve(conn, Some(input.org_party_id), &input.method, input.payee_account_id)?;
    if input.method != "cash" && acct.is_none() && selected.is_none() {
        return Err(format!("「{org_name}」档案里没有登记银行账号，请先补全档案或改用现金登记"));
    }
    // P0-05：弹窗里核对过的那个尾号，此刻若已被改卡换掉 → 整批退回重确认，绝不静默打款到新账户。
    if let Some(exp) = input.expected_account_tail.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        let now_tail = selected.as_ref().map(|s| s.account.tail.clone()).or_else(|| acct.as_deref().map(|a| a.chars().rev().take(4).collect::<String>().chars().rev().collect::<String>()));
        if now_tail.as_deref() != Some(exp) {
            return Err(format!("「{org_name}」的收款账户已变更（核对时尾号 {exp}，现在为 {}），请刷新后重新确认再登记", now_tail.unwrap_or_else(|| "无".into())));
        }
    }

    // 逐票复核归属（一次读齐，写的时候按同一顺序落）。字段：id / 单号 / 售粮人 / 收款选择 / 指定主体 / 售粮人名
    type Ticket = (i64, String, i64, String, i64, String);
    let mut heads: Vec<Ticket> = Vec::with_capacity(input.lines.len());
    for line in &input.lines {
        let t: Option<Ticket> = conn
            .query_row(
                "SELECT s.id, s.settle_no, s.party_id, s.payee_choice, COALESCE(s.payee_party_id, -1), p.name
                   FROM settlement s JOIN party p ON p.id = s.party_id WHERE s.settle_no = ?1",
                params![line.settle_no],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .optional()
            .map_err(|e| format!("读取结算单失败：{e}"))?;
        let t = t.ok_or_else(|| format!("结算单 {} 查无此单，请刷新后重新勾选", line.settle_no))?;
        match t.3.as_str() {
            "org" if t.4 == input.org_party_id => {
                // P0-03/05：已指定本组织的单也要有「今天有效」的协议依据才能登记付款，
                // 否则「从未签约却被旧默认代收码自动归过来」的单会在汇总里蒙混过关（probe_42）。
                if !input.confirm_terminated {
                    let basis = crate::disbursement::effective_contract(conn, t.2, &crate::disbursement::today_str())?
                        .map(|c| c.org_party_id) == Some(input.org_party_id);
                    if !basis {
                        return Err(format!(
                            "结算单 {} 与该户当前没有生效中的「{org_name}」代发协议，请先补签或逐票复核后再登记",
                            t.1
                        ));
                    }
                }
            }
            "org" => {
                let other: String = conn
                    .query_row("SELECT COALESCE(p.name, '') FROM party p WHERE p.id = ?1", params![t.4], |r| r.get(0))
                    .unwrap_or_else(|_| "其他单位".into());
                return Err(format!("结算单 {} 已指定由「{other}」代发，不能与「{org_name}」合并成一次汇款，请分开登记", t.1));
            }
            "self" => return Err(format!("结算单 {} 已明确「付给本人」，不能夹进付给「{org_name}」的这笔汇款里", t.1)),
            _ => {
                // 未指定：按**实际付款日**有效的协议现核（§业务规则 4），顺带把归属写回单据
                let c = crate::disbursement::effective_contract(conn, t.2, &crate::disbursement::today_str())?
                    .filter(|c| c.org_party_id == input.org_party_id);
                let Some(c) = c else {
                    return Err(format!(
                        "结算单 {}（{}）没有指定收款方，且该户今天没有生效中的「{org_name}」协议，请先补签或改选收款方",
                        t.1, t.5
                    ));
                };
                conn.execute(
                    "UPDATE settlement SET payee_choice = 'org', payee_party_id = ?2, contract_id = ?3, payee_name = ?4, updated_at = ?5
                      WHERE id = ?1",
                    params![t.0, input.org_party_id, c.id, org_name, now_iso()],
                )
                .map_err(|e| format!("指定代发组织失败：{e}"))?;
                crate::disbursement::snapshot_org_payee(conn, t.0, input.org_party_id)?;
                audit(
                    conn,
                    actor,
                    "settlement.designate",
                    "settlement",
                    &t.1,
                    Some(&format!("付款时顺带指定由「{org_name}」代发（协议 {} 生效）", c.id)),
                    None,
                );
            }
        }
        heads.push(t);
    }

    let now = now_iso();
    let payer = crate::fund_accounts::resolve_payer(conn, &input.method, input.payer_account_id)?;
    let batch_no = next_no(conn, "HZ")?;
    let mut total = 0i64;
    let mut ids = Vec::with_capacity(heads.len());
    for (line, t) in input.lines.iter().zip(heads.iter()) {
        debug_assert_eq!(line.settle_no, t.1);
        let payee = TicketPayee {
            party_id: input.org_party_id,
            name: org_name.clone(),
            purpose: "agency",
            account: acct.clone(),
        };
        let (id, _pay_no) = apply_ticket_payment(
            conn,
            actor,
            &t.1,
            line.amount_fen,
            &input.method,
            Some(&trade_no),
            None,
            Some(&batch_no),
            &now,
            Some(payee),
            input.confirm_terminated,
            None,
            input.remark.as_deref(),
            payer.as_ref(),
            input.payee_account_id,
        )?;
        total += line.amount_fen;
        ids.push(id);
    }

    let party_count = heads.iter().map(|t| t.2).collect::<std::collections::BTreeSet<_>>().len();
    let remark = input.remark.clone().unwrap_or_default();
    audit(
        conn,
        actor,
        "pay.org_batch",
        "disbursement_org",
        &org_name,
        Some(&format!(
            "登记已付「{org_name}」{} 元，代发粮款：{party_count} 户 {} 张单（{}{}）",
            yuan_text(total),
            ids.len(),
            if trade_no.is_empty() { "现金".to_string() } else { format!("流水 {trade_no}") },
            if remark.is_empty() { String::new() } else { format!("，备注：{remark}") }
        )),
        None,
    );

    let mut settlements = Vec::with_capacity(ids.len());
    for id in &ids {
        settlements.push(load_settlement_by_id(conn, *id)?.ok_or_else(|| "读取结算单失败：单据在读取途中消失".to_string())?);
    }
    Ok(BatchPayResult { batch_no, total_fen: total, settlements })
}

// ----------------------------------------------------------------- Tauri 命令
// 读不设岗（与 orders.rs 同口径）；补录付款限出纳/站长（05 §6.1 pay.record）。

#[tauri::command]
pub async fn settlement_get(app: AppHandle, no: String) -> Result<Option<SettlementDetail>, String> {
    read_only(&app, move |conn| settlement_detail(conn, &no), "结算单读取").await
}

#[tauri::command]
pub async fn settlement_pending(app: AppHandle) -> Result<Vec<PendingGroup>, String> {
    read_only(&app, pending_settlements, "待结算池读取").await
}

#[tauri::command]
pub async fn settlement_credits(app: AppHandle) -> Result<Vec<CreditRow>, String> {
    read_only(&app, credits, "挂账台账读取").await
}

#[tauri::command]
pub async fn settlement_assign_agency(app: AppHandle, no: String, method: String, expected_fen: i64) -> Result<Settlement, String> {
    write_tx(&app, move |c, actor| assign_agency(c, actor, &no, &method, expected_fen), SETTLE_ROLES, "指定代收方式").await
}

/// 单笔付款时核对的收款方。保留打开表单时的归属，防止旧窗口按已改变的主体入账。
#[derive(Debug, Deserialize)]
pub struct PaymentTarget {
    pub original_choice: String,
    pub party_id: i64,
    pub contract_id: Option<i64>,
    pub reason: Option<String>,
}

/// 调用方须在同一写事务中执行指定与登记，任一步失败均回滚。
pub fn record_targeted_payment(
    conn: &Connection, actor: &AuthProfile, input: RecordPaymentInput, target: PaymentTarget,
) -> Result<Option<Settlement>, String> {
    if input.method == "credit_writeoff" || crate::orders::payment_method_kind(conn, &input.method)?.as_deref() != Some("direct") {
        return Err("请选择实际支付渠道，代发单位请在收款方中选择".into());
    }
    let (seller, choice, party, contract, legacy, paid): (i64, String, Option<i64>, Option<i64>, Option<String>, i64) = conn
        .query_row(
            "SELECT party_id, payee_choice, payee_party_id, contract_id, agency_method_code, paid_fen
               FROM settlement WHERE settle_no = ?1", [&input.settle_no],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        ).map_err(|e| format!("读取本单收款方失败：{e}"))?;
    let changed = "收款方或签约依据已变更，请刷新结算单后重新确认";
    if choice != target.original_choice {
        return Err(changed.into());
    }
    match choice.as_str() {
        "unset" | "self" if legacy.is_none() && paid == 0 => {
            if target.party_id != seller {
                // 改付不再强制填原因：reason 现为选填备注，有就记进改付审计留痕，没有也放行。
                let reason = target.reason.as_deref().map(str::trim).filter(|r| !r.is_empty());
                let current = crate::disbursement::effective_contract(conn, seller, &crate::disbursement::today_str())?;
                if !current.is_some_and(|c| c.org_party_id == target.party_id && Some(c.id) == target.contract_id) {
                    return Err(changed.into());
                }
                crate::disbursement::designate(conn, actor, crate::disbursement::DesignateInput {
                    settle_no: input.settle_no.clone(), payee_choice: "org".into(),
                    org_party_id: Some(target.party_id), reason: reason.map(str::to_owned),
                })?;
                if choice == "self" {
                    audit(conn, actor, "settlement.redesignate", "settlement", &input.settle_no, reason, Some(actor.id));
                }
            } else if target.contract_id.is_some() {
                return Err(changed.into());
            }
        }
        "self" if target.party_id == seller && legacy.is_none() && target.contract_id.is_none() => {}
        "org" if party == Some(target.party_id) && contract == target.contract_id => {
            if contract.is_none() && !input.confirm_terminated {
                return Err("本单缺少原签约依据，请核对原收款单位后确认".into());
            }
        }
        _ => return Err(changed.into()),
    }
    record_payment_core(conn, actor, input, true)
}

#[tauri::command]
pub async fn payment_add_targeted(app: AppHandle, input: RecordPaymentInput, target: PaymentTarget) -> Result<Option<Settlement>, String> {
    write_tx(&app, move |conn, actor| record_targeted_payment(conn, actor, input, target), SETTLE_ROLES, "登记付款").await
}

#[tauri::command]
pub async fn payment_batch_add(app: AppHandle, input: BatchPayInput) -> Result<BatchPayResult, String> {
    write_tx(&app, move |conn, actor| pay_batch(conn, actor, input), SETTLE_ROLES, "批量付款").await
}

/// 按代发组织汇总登记已付（§业务规则 5）。与「按人付款」共用 `payment_record.batch_no` 与逐票分摊，
/// 只是把收款主体钉死成一家组织、渠道换成实际支付方式。任何一票不过 → 整批回滚。
#[tauri::command]
pub async fn org_payment_add(app: AppHandle, input: OrgPayInput) -> Result<BatchPayResult, String> {
    write_tx(&app, move |conn, actor| pay_org_batch(conn, actor, input), SETTLE_ROLES, "登记代发付款").await
}
