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
                    pr.voucher_no, pr.reversed, pr.remark, pr.batch_no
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
    /// 转账付款时选定的收款账号（农户档案里维护的那一个）。现金/代收不传即 NULL。
    /// 写入 `payment_record.account_enc` 供对账与导出；该密文列**不经任何读路径出门**
    /// （见 `payments.rs` 列清单与 payments_contract 的防外流用例）。
    #[serde(default)]
    pub account: Option<String>,
    #[allow(dead_code)]
    #[serde(default)]
    pub operator_id: Option<i64>,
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
) -> Result<(i64, String), String> {
    type Head = (i64, String, String, i64, i64, String);
    let head: Option<Head> = conn
        .query_row(
            "SELECT s.id, s.settle_no, COALESCE(s.payee_name, p.name), s.payable_fen, s.paid_fen, s.status
             FROM settlement s JOIN party p ON p.id = s.party_id WHERE s.settle_no = ?1",
            params![settle_no],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(|e| format!("读取结算单失败：{e}"))?;
    let Some((id, settle_no, payee_name, payable, paid, status)) = head else {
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
    }

    // 代收付款的流水收款人必须是代收单位，不能沿用结算单上的售粮人：否则「票打的是农户、钱其实
    // 归集到代收主体」，与 2026-12-13 起「选代收方式即登记付款」的口径对不上（结算当场那条走
    // `agency_payee` 已对，这里补上挂账后按代收方式登记的这条路）。直付/现金维持结算单收款人不变。
    let payee_name = match crate::orders::payment_method_kind(conn, method)? {
        Some(kind) if kind == "agency" => crate::orders::agency_payee(conn, method)?,
        _ => payee_name,
    };

    let pay_no = next_no(conn, "FK")?;
    conn.execute(
        "INSERT INTO payment_record (pay_no, settlement_id, order_id, amount_fen, method, trade_no, payee_name, account_enc, paid_at, operator_id, reversed, batch_no, created_at, created_by)
         VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?10, ?7, ?8, 0, ?9, ?7, ?8)",
        params![
            pay_no, id, amount_fen, method,
            trade_no.filter(|t| !t.is_empty()),
            payee_name, now, actor.id,
            batch_no,
            account.map(str::trim).filter(|a| !a.is_empty()),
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

    let now = now_iso();
    let (id, _pay_no) = apply_ticket_payment(conn, actor, &input.settle_no, input.amount_fen, &input.method, Some(&trade_no), input.account.as_deref(), None, &now)?;
    load_settlement_by_id(conn, id)
}

/// 将整张未付结算单归到某个代收方式（付款挂账里按支付方式可筛出）。只指定收款单位，不生成付款流水。
pub fn assign_agency(
    conn: &Connection, actor: &AuthProfile, no: &str, method: &str, expected_fen: i64,
) -> Result<Settlement, String> {
    let payee = crate::orders::agency_payee(conn, method)?;
    let id: i64 = conn.query_row(
        "UPDATE settlement SET agency_method_code=?2, payee_name=?3, payee_account_enc=NULL, updated_at=?4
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
    // direct 与 agency（选代收方式付款 = 直接支付成功）都放行；代收付款没有
    // 外部交易流水号可填，与 record_payment 同一条豁免。
    let kind = crate::orders::payment_method_kind(conn, &input.method)?;
    if !matches!(kind.as_deref(), Some("direct") | Some("agency")) {
        return Err(format!("未知付款方式「{}」", input.method));
    }
    let trade_no = input.trade_no.clone().unwrap_or_default().trim().to_string();
    if kind.as_deref() != Some("agency") && input.method != "cash" && trade_no.is_empty() {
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
        if party_of(conn, &line.settle_no)?.is_none() {
            return Err(format!("结算单 {} 查无此单，请刷新后重新勾选", line.settle_no));
        }
    }

    let now = now_iso();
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

#[tauri::command]
pub async fn payment_add(app: AppHandle, input: RecordPaymentInput) -> Result<Option<Settlement>, String> {
    write_tx(&app, move |conn, actor| record_payment(conn, actor, input), SETTLE_ROLES, "登记付款").await
}

#[tauri::command]
pub async fn payment_batch_add(app: AppHandle, input: BatchPayInput) -> Result<BatchPayResult, String> {
    write_tx(&app, move |conn, actor| pay_batch(conn, actor, input), SETTLE_ROLES, "批量付款").await
}
