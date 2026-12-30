//! 库存盘点（docs/design/briefs/库存调拨-开发设计与验收 §6/§8）
//!
//! 盘点回答「这个仓这个品种实际还剩多少」：一单一仓一品种，操作员输入**实盘总量**，
//! 系统按 `差异 = 实盘 − 账面` 只记差额（§6.2）。禁止直接改期初、覆盖历史结存，
//! 也禁止把全部实盘量再入一次仓——入账的永远只有差额那一条流水：
//!
//! ```text
//! 盘盈 +2 吨 →  in  一条 2 吨（count_id 指回本单）
//! 盘亏 −2 吨 →  out 一条 2 吨
//! 账平       →  零条流水，只留盘点单与审计（§6.2 明令账平也要留单）
//! 红冲       →  反向补一条（reversal_of_id 指回原行）；账平单只翻状态不补流水
//! ```
//!
//! ## 与调拨刻意不同的三处
//!
//!  - **确认必须带库存版本（revision）**：盘点读的是「那一刻的账面」，别人先动过仓
//!    再拿旧弹窗来确认，等于用旧账面套新库存——§8.2 并发控制把它钉死：版本覆盖
//!    流水增改删、待入账变化与同格盘点/损耗单据，账平确认也占版本（`stock::inventory_revision`）。
//!  - **账面为负不许保管员直接调平**（§6.2/§9 P04）：负账面本身就是要先核实的异常，
//!    确认它需要 `stock.count.reverse`（出厂默认只有站长有）并写核查说明。
//!  - **后续有效盘点挡住红冲**（§8.1）：先把更早的盘点冲掉会让后面的盘点结果失去
//!    基准，必须从最近一次开始倒着撤，拦截时报出后续单号。
//!
//! 幂等、事务、审计、经办人取会话——与 `stock_transfer.rs` 同一条纪律。

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::auth::AuthProfile;
use crate::orders::{audit_strict, next_no, read_only, write_tx};
use crate::stock::{map_move_row, MovementRow, MOVE_SELECT};
use crate::stock_transfer::ton_text;

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

// ----------------------------------------------------------------------- 读

#[derive(Debug, Clone, Serialize)]
pub struct StockCountRow {
    pub id: i64,
    pub count_no: String,
    pub business_date: String,
    pub warehouse_id: i64,
    pub warehouse_name: String,
    pub variety_id: i64,
    pub variety_name: String,
    /// 确认那一刻的账面快照（0.1kg），详情按快照讲、不拿当前结存覆盖
    pub book_01kg: i64,
    /// 确认那一刻的待入账量（0.1kg）
    pub pending_in_01kg: i64,
    /// 「实盘已排除待入账粮食」勾选留痕（0/1）
    pub pending_excluded: i64,
    pub counted_01kg: i64,
    /// 有符号差异 = 实盘 − 账面：正盘盈、负盘亏、零账平
    pub diff_01kg: i64,
    pub diff_reason: Option<String>,
    pub status: String,
    pub remark: Option<String>,
    pub operator_id: i64,
    pub operator_name: String,
    pub operated_at: String,
    pub reverse_reason: Option<String>,
    pub reversed_by: Option<i64>,
    pub reversed_by_name: Option<String>,
    pub reversed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StockCountDetail {
    #[serde(flatten)]
    pub count: StockCountRow,
    /// 账平零条；有差异确认一条；红冲再补一条反向行。
    pub movements: Vec<MovementRow>,
}

pub(crate) const COUNT_SELECT: &str = "SELECT c.id, c.count_no, c.business_date,
        c.warehouse_id, w.name,
        c.variety_id, v.name,
        c.book_01kg, c.pending_in_01kg, c.pending_excluded,
        c.counted_01kg, c.diff_01kg, c.diff_reason,
        c.status, c.remark,
        c.operator_id, COALESCE(u.display_name, '—'), c.operated_at,
        c.reverse_reason, c.reversed_by, ru.display_name, c.reversed_at
   FROM stock_count c
   JOIN warehouse w ON w.id = c.warehouse_id
   JOIN grain_variety v ON v.id = c.variety_id
   LEFT JOIN user_account u  ON u.id  = c.operator_id
   LEFT JOIN user_account ru ON ru.id = c.reversed_by";

fn map_count_row(r: &rusqlite::Row) -> rusqlite::Result<StockCountRow> {
    Ok(StockCountRow {
        id: r.get(0)?,
        count_no: r.get(1)?,
        business_date: r.get(2)?,
        warehouse_id: r.get(3)?,
        warehouse_name: r.get(4)?,
        variety_id: r.get(5)?,
        variety_name: r.get(6)?,
        book_01kg: r.get(7)?,
        pending_in_01kg: r.get(8)?,
        pending_excluded: r.get(9)?,
        counted_01kg: r.get(10)?,
        diff_01kg: r.get(11)?,
        diff_reason: r.get(12)?,
        status: r.get(13)?,
        remark: r.get(14)?,
        operator_id: r.get(15)?,
        operator_name: r.get(16)?,
        operated_at: r.get(17)?,
        reverse_reason: r.get(18)?,
        reversed_by: r.get(19)?,
        reversed_by_name: r.get(20)?,
        reversed_at: r.get(21)?,
    })
}

pub fn load_row(conn: &Connection, id: i64) -> Result<Option<StockCountRow>, String> {
    conn.query_row(&format!("{COUNT_SELECT} WHERE c.id = ?1"), params![id], map_count_row)
        .optional()
        .map_err(|e| format!("读取盘点单失败：{e}"))
}

fn count_movements(conn: &Connection, count_id: i64) -> Result<Vec<MovementRow>, String> {
    let sql = format!("{MOVE_SELECT} WHERE m.count_id = ?1 ORDER BY m.id");
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取盘点流水失败：{e}"))?;
    stmt.query_map(params![count_id], map_move_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取盘点流水失败：{e}"))
}

fn load_detail(conn: &Connection, id: i64) -> Result<StockCountDetail, String> {
    let row = load_row(conn, id)?.ok_or_else(|| "盘点单不存在".to_string())?;
    let movements = count_movements(conn, id)?;
    Ok(StockCountDetail { count: row, movements })
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct CountFilters {
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub warehouse_id: Option<i64>,
    #[serde(default)]
    pub variety_id: Option<i64>,
    /// 盘点结果：gain 盘盈 / loss 盘亏 / flat 账平（对 diff_01kg 符号筛选）
    #[serde(default)]
    pub result: Option<String>,
    /// done 有效 / reversed 已红冲（空＝全部）
    #[serde(default)]
    pub status: Option<String>,
    /// |差异| 精确匹配（损耗弹窗「同日同量」查重按服务端过滤，复查 §6）
    #[serde(default)]
    pub diff_abs_01kg: Option<i64>,
    #[serde(default)]
    pub page: Option<i64>,
    #[serde(default)]
    pub page_size: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CountPage {
    pub rows: Vec<StockCountRow>,
    pub total: i64,
    /// 有效（未红冲）盘盈/盘亏各多少，按**全筛选范围**汇总而非当前页合计（§8.2）
    pub gain_01kg: i64,
    pub loss_01kg: i64,
}

/// 列表条件一次拼装、三处复用（total / 汇总 / 分页行），保证「屏显合计 = 筛选范围内明细之和」。
fn count_where(f: &CountFilters) -> (String, Vec<Box<dyn rusqlite::ToSql>>) {
    let mut where_sql = String::from(" WHERE 1 = 1");
    // 结果筛选先拼：封闭枚举 → 静态 SQL 片段，值恒为 0，无用户输入可拼、也不占参数位
    if let Some(r) = f.result.as_deref().filter(|s| *s != "all" && !s.is_empty()) {
        where_sql.push_str(match r {
            "gain" => " AND c.diff_01kg > 0",
            "loss" => " AND c.diff_01kg < 0",
            _ => " AND c.diff_01kg = 0",
        });
    }
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let mut n = 0usize;
    let mut push = |frag: &str, val: Box<dyn rusqlite::ToSql>| {
        n += 1;
        where_sql.push_str(&frag.replace('$', &format!("?{n}")));
        args.push(val);
    };
    if let Some(w) = f.warehouse_id {
        push(" AND c.warehouse_id = $", Box::new(w));
    }
    if let Some(v) = f.variety_id {
        push(" AND c.variety_id = $", Box::new(v));
    }
    if let Some(d) = f.date_from.clone().filter(|s| !s.is_empty()) {
        push(" AND c.business_date >= $", Box::new(d));
    }
    if let Some(d) = f.date_to.clone().filter(|s| !s.is_empty()) {
        push(" AND c.business_date <= $", Box::new(d));
    }
    if let Some(s) = f.status.as_deref().filter(|s| *s != "all" && !s.is_empty()) {
        push(" AND c.status = $", Box::new(s.to_string()));
    }
    if let Some(w) = f.diff_abs_01kg {
        push(" AND ABS(c.diff_01kg) = $", Box::new(w));
    }
    (where_sql, args)
}

pub fn list(conn: &Connection, f: &CountFilters) -> Result<CountPage, String> {
    let page = f.page.unwrap_or(1).max(1);
    let size = f.page_size.unwrap_or(50).clamp(1, 2000);
    let (where_sql, mut args) = count_where(f);

    let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(1) FROM stock_count c{where_sql}"),
            rusqlite::params_from_iter(args.iter()),
            |r| r.get(0),
        )
        .map_err(|e| format!("统计盘点记录失败：{e}"))?;

    // 有效汇总只算 status='done'：红冲单保留在列表里，但不计盈亏（§6.2）
    let summary_where = format!("{where_sql} AND c.status = 'done'");
    let (gain_01kg, loss_01kg): (i64, i64) = conn
        .query_row(
            &format!(
                "SELECT COALESCE(SUM(CASE WHEN c.diff_01kg > 0 THEN c.diff_01kg ELSE 0 END), 0),
                        COALESCE(SUM(CASE WHEN c.diff_01kg < 0 THEN -c.diff_01kg ELSE 0 END), 0)
                   FROM stock_count c{summary_where}"
            ),
            rusqlite::params_from_iter(args.iter()),
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| format!("汇总盘点差异失败：{e}"))?;

    let n = args.len();
    args.push(Box::new(size));
    args.push(Box::new((page - 1) * size));
    let sql = format!(
        "{COUNT_SELECT}{where_sql} ORDER BY c.operated_at DESC, c.id DESC LIMIT ?{} OFFSET ?{}",
        n + 1,
        n + 2
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取盘点记录失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), map_count_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取盘点记录失败：{e}"))?;
    Ok(CountPage { rows, total, gain_01kg, loss_01kg })
}

// ----------------------------------------------------------------------- 写

#[derive(Debug, Clone, Deserialize)]
pub struct CountCreateInput {
    pub request_id: String,
    pub warehouse_id: i64,
    pub variety_id: i64,
    /// 弹窗取数时带回的库存版本；服务端写事务内重算比对（§8.2）
    pub revision: String,
    /// 实盘总量（0.1kg，>= 0）。空值由前端挡住——这里负数即拒，绝不把空当零。
    pub counted_01kg: i64,
    pub diff_reason: Option<String>,
    pub remark: Option<String>,
    /// 「实盘重量已排除待入账粮食」勾选
    pub pending_excluded: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CountReverseInput {
    pub count_id: i64,
    pub request_id: String,
    pub reason: String,
}

/// 幂等比较用的业务内容（原因/备注去首尾空白后参与）。
fn same_content(cur: &StockCountRow, input: &CountCreateInput) -> bool {
    cur.warehouse_id == input.warehouse_id
        && cur.variety_id == input.variety_id
        && cur.counted_01kg == input.counted_01kg
        && cur.pending_excluded == i64::from(input.pending_excluded)
        && cur.diff_reason.clone().unwrap_or_default()
            == input.diff_reason.clone().unwrap_or_default().trim()
        && cur.remark.clone().unwrap_or_default() == input.remark.clone().unwrap_or_default().trim()
}

fn require_active_warehouse(conn: &Connection, id: i64) -> Result<String, String> {
    let row: Option<(String, i64, Option<String>)> = conn
        .query_row(
            "SELECT name, is_active, deleted_at FROM warehouse WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取仓房档案失败：{e}"))?;
    let Some((name, active, deleted)) = row else {
        return Err("仓房不存在，请重新选择".into());
    };
    if deleted.is_some() || active != 1 {
        return Err(format!("仓房「{name}」已停用，不能盘点；如需处理其历史库存请先让站长核查"));
    }
    Ok(name)
}

fn require_active_variety(conn: &Connection, id: i64) -> Result<String, String> {
    let row: Option<(String, i64, Option<String>)> = conn
        .query_row(
            "SELECT name, is_active, deleted_at FROM grain_variety WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取品种档案失败：{e}"))?;
    let Some((name, active, deleted)) = row else {
        return Err("品种不存在，请重新选择".into());
    };
    if deleted.is_some() || active != 1 {
        return Err(format!("品种「{name}」已停用，不能盘点"));
    }
    Ok(name)
}

/// 确认盘点：读快照、核版本、算差异、写单（+差额流水）、审计，全在调用方事务内。
/// 盘点日期就是系统当天（§6.1 不允许回填过去时点的实盘数），入参没有它的位置。
pub fn create(conn: &Connection, actor: &AuthProfile, input: &CountCreateInput) -> Result<StockCountDetail, String> {
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("请求标识缺失，请关闭弹窗重新打开后再试".into());
    }
    if input.counted_01kg < 0 {
        return Err("实盘重量不能为负数；这一仓这个品种什么都没盘到就填 0".into());
    }
    let wh_name = require_active_warehouse(conn, input.warehouse_id)?;
    let var_name = require_active_variety(conn, input.variety_id)?;

    // 幂等最先（§8.2「先识别成功重试，再核验版本」）：重试的旧 revision 不算变化
    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM stock_count WHERE request_id = ?1",
            params![request_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("核对请求标识失败：{e}"))?;
    if let Some(id) = existing {
        let cur = load_row(conn, id)?.ok_or_else(|| "读取已有盘点单失败".to_string())?;
        // 幂等口径是「同操作人 + 同标识 + 同内容」（§3.3.2）：别人占用的号不能冒领
        if cur.operator_id != actor.id {
            return Err(format!(
                "请求标识已由他人用于盘点单 {}，不能冒用；请重新打开弹窗生成新请求",
                cur.count_no
            ));
        }
        if same_content(&cur, input) {
            return load_detail(conn, id);
        }
        return Err(format!(
            "请求标识已用于盘点单 {}（{wh_name} {var_name} 实盘 {} 吨），不能用它提交另一张内容不同的单；请重新打开弹窗生成新请求",
            cur.count_no,
            ton_text(cur.counted_01kg)
        ));
    }

    // 版本闸口：写事务内重算，旧弹窗拿着旧账面提交不了账（§6.1 确认、§9 P06/P07）
    let snap = crate::stock::snapshot(conn, input.warehouse_id, input.variety_id)?;
    if input.revision.is_empty() {
        return Err("缺少库存版本，弹窗取数可能失败；请关闭后重新打开".into());
    }
    if input.revision != snap.revision {
        return Err(format!(
            "库存自取数后已变化，当前账面 {} 吨，不能沿用旧实盘数过账；请重新核对库存并重新填写实盘重量",
            ton_text(snap.balance_01kg),
        ));
    }
    let book = snap.balance_01kg;
    let pending = snap.pending_in_01kg;
    if pending > 0 && !input.pending_excluded {
        return Err(format!(
            "该仓该品种还有 {} 吨待入账：实盘重量请排除这部分，或勾选「实盘已排除待入账粮食」再确认；无法分开称量时先完成入账再盘点",
            ton_text(pending)
        ));
    }

    let diff = input.counted_01kg - book;
    let reason = input.diff_reason.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if diff != 0 && reason.is_none() {
        return Err(if diff > 0 {
            "盘盈必须填写差异原因：多出来的粮从哪来的，审计要看得懂".to_string()
        } else {
            "盘亏必须填写差异原因：少掉的粮去哪了，审计要看得懂".to_string()
        });
    }
    // 负账面＝本来就坏了的账（§6.2）：确认它需要红冲级权限（出厂只有站长）并写核查说明
    if book < 0 {
        if !crate::rbac::has_permission(conn, &actor.role, "stock.count.reverse") {
            return Err(format!(
                "{wh_name}{var_name}账面为负（{} 吨），属于异常账：只能由站长核实漏单、错仓或超库存出库后确认调整，并请填核查说明",
                ton_text(book)
            ));
        }
        if reason.is_none() {
            return Err("账面为负时必须填写核查说明：这格负数是怎么核实出来的".into());
        }
    }

    let count_no = next_no(conn, "PD")?;
    let now = now_iso();
    let business_date = today();
    let remark = input.remark.as_deref().map(str::trim).filter(|s| !s.is_empty());

    conn.execute(
        "INSERT INTO stock_count (count_no, request_id, business_date, warehouse_id, variety_id,
                book_01kg, pending_in_01kg, pending_excluded, revision, counted_01kg, diff_01kg,
                diff_reason, status, remark, operator_id, operated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'done', ?13, ?14, ?15)",
        params![
            count_no,
            request_id,
            business_date,
            input.warehouse_id,
            input.variety_id,
            book,
            pending,
            i64::from(input.pending_excluded),
            snap.revision,
            input.counted_01kg,
            diff,
            reason,
            remark,
            actor.id,
            now,
        ],
    )
    .map_err(|e| {
        if e.to_string().contains("stock_count.request_id") {
            "同一请求正在处理中，请稍候重试；若已成功请直接查看库存盘点列表".to_string()
        } else {
            format!("写入盘点单失败：{e}")
        }
    })?;
    let id = conn.last_insert_rowid();

    // 只记差额（§6.2）：盘盈一条 in、盘亏一条 out、账平零条流水
    if diff != 0 {
        let (kind, wh_col, delta, remark_text) = if diff > 0 {
            ("in", "to_warehouse_id", diff, format!("库存盘点 {count_no}：盘盈"))
        } else {
            ("out", "from_warehouse_id", -diff, format!("库存盘点 {count_no}：盘亏"))
        };
        conn.execute(
            &format!(
                "INSERT INTO stock_movement (kind, {wh_col}, count_id, variety_id, weight_01kg,
                        business_date, operated_at, operator_id, remark)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"
            ),
            params![
                kind,
                input.warehouse_id,
                id,
                input.variety_id,
                delta,
                business_date,
                now,
                actor.id,
                remark_text,
            ],
        )
        .map_err(|e| format!("写入盘点流水失败：{e}"))?;
    }

    audit_strict(
        conn,
        actor,
        "stock.count.create",
        "stock_count",
        &count_no,
        Some(&format!(
            "盘点 {wh_name} {var_name}：账面 {} 吨，实盘 {} 吨，{}（{business_date}）",
            ton_text(book),
            ton_text(input.counted_01kg),
            if diff > 0 {
                format!("盘盈 {} 吨", ton_text(diff))
            } else if diff < 0 {
                format!("盘亏 {} 吨", ton_text(-diff))
            } else {
                "账实相符".to_string()
            },
        )),
        None,
    )?;
    load_detail(conn, id)
}

/// 同仓同品种的「后续有效盘点」：确认时间更晚（同刻按 id）的 done 单，红冲会拆它的基准。
fn later_valid_count(conn: &Connection, cur: &StockCountRow) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT count_no FROM stock_count
          WHERE warehouse_id = ?1 AND variety_id = ?2 AND status = 'done' AND id <> ?3
            AND (operated_at > ?4 OR (operated_at = ?4 AND id > ?3))
          ORDER BY operated_at DESC, id DESC LIMIT 1",
        params![cur.warehouse_id, cur.variety_id, cur.id, cur.operated_at],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(|e| format!("核对后续盘点失败：{e}"))
}

/// 红冲盘点：done→reversed 原子转换；有差额的原单反向补一条流水（盘盈冲回为出仓、
/// 盘亏冲回为入仓），账平单只翻状态与审计（§8.1）。反向扣减不得造成负库存。
pub fn reverse(conn: &Connection, actor: &AuthProfile, input: &CountReverseInput) -> Result<StockCountDetail, String> {
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("请求标识缺失，请关闭弹窗重新打开后再试".into());
    }
    let reason = input.reason.trim().to_string();
    if reason.is_empty() {
        return Err("红冲原因必须填写，这张盘点为什么不算了，审计要看得懂".into());
    }

    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM stock_count WHERE reverse_request_id = ?1",
            params![request_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("核对请求标识失败：{e}"))?;
    if let Some(id) = existing {
        if id != input.count_id {
            return Err("请求标识已用于另一张盘点单的红冲，不能复用；请重新打开弹窗生成新请求".into());
        }
        let cur = load_row(conn, id)?.ok_or_else(|| "读取已红冲盘点单失败".to_string())?;
        if cur.reversed_by != Some(actor.id) {
            return Err("该红冲请求由他人发起，不能冒用；请重新打开弹窗生成新请求".into());
        }
        // 原因属于业务内容：同标识换说法要拒（与调拨同一纪律，复查 §2）
        if cur.reverse_reason.as_deref() != Some(reason.as_str()) {
            return Err("请求标识已用于本单红冲，但原因与已落账的不一致，不能复用；请重新打开弹窗生成新请求".into());
        }
        return load_detail(conn, id);
    }

    let cur = load_row(conn, input.count_id)?.ok_or_else(|| "盘点单不存在".to_string())?;
    if cur.status == "reversed" {
        return Err("本单已红冲，不能再次红冲".into());
    }
    if let Some(no) = later_valid_count(conn, &cur)? {
        return Err(format!(
            "{} {}后面已有更新的盘点单 {no}：先红冲最近的那张，不能拆掉它的基准",
            cur.warehouse_name, cur.variety_name
        ));
    }

    // 原始流水必须**完整核对**且与主单相符（复查 §5，参照调拨）：方向、重量、仓房端别、
    // 品种任一不符都说明底账坏了——红冲量按主单算，凭坏账冲回去就是凭空造差额。
    let orig: Option<(i64, String, Option<i64>, Option<i64>, i64, Option<i64>)> = conn
        .query_row(
            "SELECT id, kind, from_warehouse_id, to_warehouse_id, weight_01kg, variety_id
               FROM stock_movement WHERE count_id = ?1 AND reversal_of_id IS NULL",
            params![cur.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .optional()
        .map_err(|e| format!("读取盘点原始流水失败：{e}"))?;
    if cur.diff_01kg == 0 {
        // 账平单必须没有原流水（有就是造单与记账两头对不上）
        if orig.is_some() {
            return Err("账平盘点却存在库存流水，账目不符，不能红冲；请先让站长核查数据".into());
        }
    } else {
        let expect_kind = if cur.diff_01kg > 0 { "in" } else { "out" };
        let Some((oid, kind, from_wh, to_wh, weight, var)) = &orig else {
            return Err("本单在库存账里缺少流水，不能红冲；请先让站长核查数据".into());
        };
        let expect_from = if expect_kind == "out" { Some(cur.warehouse_id) } else { None };
        let expect_to = if expect_kind == "in" { Some(cur.warehouse_id) } else { None };
        if kind.as_str() != expect_kind
            || from_wh != &expect_from
            || to_wh != &expect_to
            || *weight != cur.diff_01kg.abs()
            || *var != Some(cur.variety_id)
        {
            return Err(format!(
                "原始{kind}流水 #{oid} 与主单不符（方向/仓房端别/重量/品种对不上），不能红冲；请先让站长核查数据"
            ));
        }
    }

    // 盘盈冲回＝从本仓扣出去：不够就拦（§8.1 红冲扣减不得造成负库存）
    if cur.diff_01kg > 0 {
        let available = crate::stock::available_01kg(conn, cur.warehouse_id, Some(cur.variety_id))?;
        if available < cur.diff_01kg {
            let gap = cur.diff_01kg - available.max(0);
            return Err(format!(
                "{wh}{var}当前可用 {} 吨，无法冲回盘盈 {} 吨（缺口 {} 吨）",
                ton_text(available.max(0)),
                ton_text(cur.diff_01kg),
                ton_text(gap),
                wh = cur.warehouse_name,
                var = cur.variety_name,
            ));
        }
    }

    let now = now_iso();
    let changed = conn
        .execute(
            "UPDATE stock_count SET status = 'reversed', reverse_request_id = ?2, reverse_reason = ?3,
                    reversed_by = ?4, reversed_at = ?5
              WHERE id = ?1 AND status = 'done'",
            params![cur.id, request_id, reason, actor.id, now],
        )
        .map_err(|e| format!("红冲失败：{e}"))?;
    if changed == 0 {
        return Err("本单刚被红冲，不能重复操作".into());
    }

    if let Some((orig_id, orig_kind, ..)) = &orig {
        let (kind, wh_col, remark_text) = if *orig_kind == "in" {
            ("out", "from_warehouse_id", format!("红冲盘点 {}：冲销盘盈", cur.count_no))
        } else {
            ("in", "to_warehouse_id", format!("红冲盘点 {}：冲销盘亏", cur.count_no))
        };
        conn.execute(
            &format!(
                "INSERT INTO stock_movement (kind, {wh_col}, count_id, variety_id, weight_01kg,
                        reversal_of_id, business_date, operated_at, operator_id, remark)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"
            ),
            params![
                kind,
                cur.warehouse_id,
                cur.id,
                cur.variety_id,
                cur.diff_01kg.abs(),
                orig_id,
                today(),
                now,
                actor.id,
                remark_text,
            ],
        )
        .map_err(|e| format!("写红冲流水失败：{e}"))?;
    }

    audit_strict(
        conn,
        actor,
        "stock.count.reverse",
        "stock_count",
        &cur.count_no,
        Some(&format!(
            "红冲盘点 {}：{} {}（账面 {} 吨，实盘 {} 吨）；原因：{reason}",
            cur.count_no,
            cur.warehouse_name,
            cur.variety_name,
            ton_text(cur.book_01kg),
            ton_text(cur.counted_01kg),
        )),
        None,
    )?;
    load_detail(conn, cur.id)
}

// ------------------------------------------------------------------- Tauri 命令

#[tauri::command]
pub async fn stock_count_create(app: AppHandle, input: CountCreateInput) -> Result<StockCountDetail, String> {
    write_tx(&app, move |conn, actor| create(conn, actor, &input), "stock.count.create", "新建库存盘点").await
}

#[tauri::command]
pub async fn stock_count_list(app: AppHandle, input: CountFilters) -> Result<CountPage, String> {
    read_only(&app, move |conn| list(conn, &input), "盘点记录读取").await
}

#[tauri::command]
pub async fn stock_count_detail(app: AppHandle, id: i64) -> Result<StockCountDetail, String> {
    read_only(&app, move |conn| load_detail(conn, id), "盘点单读取").await
}

#[tauri::command]
pub async fn stock_count_reverse(app: AppHandle, input: CountReverseInput) -> Result<StockCountDetail, String> {
    write_tx(&app, move |conn, actor| reverse(conn, actor, &input), "stock.count.reverse", "红冲库存盘点").await
}
