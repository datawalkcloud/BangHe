//! 库存调拨（docs/design/briefs/库存调拨-开发设计与验收）
//!
//! 一张单调一个品种、从一个仓房等量转到另一个仓房，确认即生效。两仓合计不变，
//! 销售额、收付款和往来账均不变——所以本模块**只动库存账**，不碰资金侧任何表。
//!
//! ## 记账形状（设计稿 §3.1 的四行流水）
//!
//! `stock_movement.kind` 只有 `in`/`out` 两个真方向（`stock.rs::MOVE_WH`：out 扣
//! from、in 加 to），`transfer` 值域保留但**单写一条会漏记调入量**，所以一张调拨单
//! 记两行：
//!
//! ```text
//! A  out  1号仓(from)  −20    ← 确认时写入
//! B  in   2号仓(to)    +20    ← 确认时写入
//! C  out  2号仓(from)  −20    ← 红冲时追加，reversal_of_id → B
//! D  in   1号仓(to)    +20    ← 红冲时追加，reversal_of_id → A
//! ```
//!
//! 两行数量均存正整数、符号由方向决定；原始行的 `reversal_of_id` 留空。红冲逐行
//! 指回同仓、相反方向的原流水（部分唯一索引 `uk_move_transfer_orig/rev` 逼住），
//! 原始流水永不删改。单号走 `orders::next_no(conn, "DB")` 独立序列。
//!
//! ## 幂等（设计稿 §3.3 第 2 条）
//!
//! 弹窗第一次提交生成 `request_id`，超时重试沿用。先按请求标识识别已成功操作，
//! 相同业务内容取回原结果；同标识改内容直接拒绝——双击确认、响应丢失重试都
//! 只落一单两行。
//!
//! ## 与出库红冲刻意不同的两处
//!
//!  - **超库存是硬拦截**：出库「超库存只警示不拦车」是收粮现场的取舍；调拨是
//!    内部腾仓，调出量超过可用量没有任何可辩护的理由，直接拒绝。红冲同理，
//!    调入仓的粮已经卖掉不够冲回时拦下并报缺口，禁止部分红冲。
//!  - **经办人永远取会话**：入参里没有 operator_id 的位置，前端传了也进不来。

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::auth::AuthProfile;
use crate::orders::{audit_strict, next_no, read_only, write_tx};
use crate::stock::{map_move_row, MovementRow, MOVE_SELECT};

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

/// 吨位话术：常规 3 位小数，存在第 4 位有效数字时显示 4 位（设计稿 §2.2 重量精度）。
/// 与前端 `ton()`（恒 3 位）不同源——能否调拨的判断永远比整数，不用格式化结果。
/// 盘点/损耗（`stock_count.rs` / `stock_loss.rs`）共用同一句话术。
pub(crate) fn ton_text(weight_01kg: i64) -> String {
    let t = weight_01kg as f64 / 10000.0;
    if weight_01kg % 10 == 0 {
        format!("{t:.3}")
    } else {
        format!("{t:.4}")
    }
}

// ----------------------------------------------------------------------- 读

#[derive(Debug, Clone, Serialize)]
pub struct StockTransferRow {
    pub id: i64,
    pub transfer_no: String,
    pub business_date: String,
    pub from_warehouse_id: i64,
    pub from_warehouse_name: String,
    pub to_warehouse_id: i64,
    pub to_warehouse_name: String,
    pub variety_id: i64,
    pub variety_name: String,
    /// 调拨重量（0.1kg，恒正数；界面方向由仓房端别决定）
    pub weight_01kg: i64,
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

/// 单据 + 关联流水：调拨详情与红冲确认共用一份（设计稿 §2.3 详情抽屉）。
#[derive(Debug, Clone, Serialize)]
pub struct StockTransferDetail {
    #[serde(flatten)]
    pub transfer: StockTransferRow,
    /// 按 id 升序：确认单两条（out→in），红冲后四条。字段与库存流水页同一份 MovementRow。
    pub movements: Vec<MovementRow>,
}

/// 列表/详情公共列。`reversed_by_name` 只在详情有用，列表带着也不碍事（一张表几十行）。
pub(crate) const TRANSFER_SELECT: &str = "SELECT t.id, t.transfer_no, t.business_date,
        t.from_warehouse_id, fw.name,
        t.to_warehouse_id, tw.name,
        t.variety_id, v.name,
        t.weight_01kg, t.status, t.remark,
        t.operator_id, COALESCE(u.display_name, '—'), t.operated_at,
        t.reverse_reason, t.reversed_by, ru.display_name, t.reversed_at
   FROM stock_transfer t
   JOIN warehouse fw ON fw.id = t.from_warehouse_id
   JOIN warehouse tw ON tw.id = t.to_warehouse_id
   JOIN grain_variety v ON v.id = t.variety_id
   LEFT JOIN user_account u  ON u.id  = t.operator_id
   LEFT JOIN user_account ru ON ru.id = t.reversed_by";

pub(crate) fn map_transfer_row(r: &rusqlite::Row) -> rusqlite::Result<StockTransferRow> {
    Ok(StockTransferRow {
        id: r.get(0)?,
        transfer_no: r.get(1)?,
        business_date: r.get(2)?,
        from_warehouse_id: r.get(3)?,
        from_warehouse_name: r.get(4)?,
        to_warehouse_id: r.get(5)?,
        to_warehouse_name: r.get(6)?,
        variety_id: r.get(7)?,
        variety_name: r.get(8)?,
        weight_01kg: r.get(9)?,
        status: r.get(10)?,
        remark: r.get(11)?,
        operator_id: r.get(12)?,
        operator_name: r.get(13)?,
        operated_at: r.get(14)?,
        reverse_reason: r.get(15)?,
        reversed_by: r.get(16)?,
        reversed_by_name: r.get(17)?,
        reversed_at: r.get(18)?,
    })
}

pub fn load_row(conn: &Connection, id: i64) -> Result<Option<StockTransferRow>, String> {
    conn.query_row(&format!("{TRANSFER_SELECT} WHERE t.id = ?1"), params![id], map_transfer_row)
        .optional()
        .map_err(|e| format!("读取调拨单失败：{e}"))
}

fn load_detail(conn: &Connection, id: i64) -> Result<StockTransferDetail, String> {
    let row = load_row(conn, id)?.ok_or_else(|| "调拨单不存在".to_string())?;
    let movements = transfer_movements(conn, id)?;
    Ok(StockTransferDetail { transfer: row, movements })
}

/// 本单在库存账上的流水（确认两条 + 红冲两条）。与库存流水页同一份读法（MOVE_SELECT），
/// 免得详情页自己 JOIN 出第二个口径。
fn transfer_movements(conn: &Connection, transfer_id: i64) -> Result<Vec<MovementRow>, String> {
    let sql = format!("{MOVE_SELECT} WHERE m.transfer_id = ?1 ORDER BY m.id");
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取调拨流水失败：{e}"))?;
    stmt.query_map(params![transfer_id], map_move_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取调拨流水失败：{e}"))
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct TransferFilters {
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub warehouse_id: Option<i64>,
    #[serde(default)]
    pub variety_id: Option<i64>,
    #[serde(default)]
    pub page: Option<i64>,
    #[serde(default)]
    pub page_size: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferPage {
    pub rows: Vec<StockTransferRow>,
    pub total: i64,
}

/// 调拨记录：按实际操作时间倒序，时间相同按 ID 倒序，分页。
/// 仓房条件命中调出或调入任一端均显示；品种条件同时生效。已红冲单照常列出。
pub fn list(conn: &Connection, f: &TransferFilters) -> Result<TransferPage, String> {
    let page = f.page.unwrap_or(1).max(1);
    let size = f.page_size.unwrap_or(50).clamp(1, 2000);

    let mut where_sql = String::from(" WHERE 1 = 1");
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let mut n = 0usize;
    let mut push = |frag: &str, val: Box<dyn rusqlite::ToSql>| {
        n += 1;
        // `$` → `?N` 编号占位符，与 stock.rs::movements 同一手法（勿内联数字）
        where_sql.push_str(&frag.replace('$', &format!("?{n}")));
        args.push(val);
    };
    if let Some(w) = f.warehouse_id {
        push(" AND (t.from_warehouse_id = $ OR t.to_warehouse_id = $)", Box::new(w));
    }
    if let Some(v) = f.variety_id {
        push(" AND t.variety_id = $", Box::new(v));
    }
    if let Some(d) = f.date_from.clone().filter(|s| !s.is_empty()) {
        push(" AND t.business_date >= $", Box::new(d));
    }
    if let Some(d) = f.date_to.clone().filter(|s| !s.is_empty()) {
        push(" AND t.business_date <= $", Box::new(d));
    }

    let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(1) FROM stock_transfer t{where_sql}"),
            rusqlite::params_from_iter(args.iter()),
            |r| r.get(0),
        )
        .map_err(|e| format!("统计调拨记录失败：{e}"))?;

    n += 1;
    let limit_at = n.to_string();
    n += 1;
    let offset_at = n.to_string();
    args.push(Box::new(size));
    args.push(Box::new((page - 1) * size));
    let sql = format!(
        "{TRANSFER_SELECT}{where_sql} ORDER BY t.operated_at DESC, t.id DESC LIMIT ?{limit_at} OFFSET ?{offset_at}"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取调拨记录失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), map_transfer_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取调拨记录失败：{e}"))?;
    Ok(TransferPage { rows, total })
}

// ----------------------------------------------------------------------- 写

#[derive(Debug, Clone, Deserialize)]
pub struct TransferCreateInput {
    pub request_id: String,
    pub business_date: String,
    pub from_warehouse_id: i64,
    pub to_warehouse_id: i64,
    pub variety_id: i64,
    pub weight_01kg: i64,
    pub remark: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TransferReverseInput {
    pub transfer_id: i64,
    pub request_id: String,
    pub reason: String,
}

/// 幂等比较用的业务内容（备注去首尾空白后参与）。
fn same_content(cur: &StockTransferRow, input: &TransferCreateInput) -> bool {
    cur.business_date == input.business_date
        && cur.from_warehouse_id == input.from_warehouse_id
        && cur.to_warehouse_id == input.to_warehouse_id
        && cur.variety_id == input.variety_id
        && cur.weight_01kg == input.weight_01kg
        && cur.remark.clone().unwrap_or_default() == input.remark.clone().unwrap_or_default().trim()
}

/// 校验仓房：存在、未删除、启用。返回现名用于报错话术。
fn require_active_warehouse(conn: &Connection, id: i64, side: &str) -> Result<String, String> {
    let row: Option<(String, i64, Option<String>)> = conn
        .query_row(
            "SELECT name, is_active, deleted_at FROM warehouse WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取仓房档案失败：{e}"))?;
    let Some((name, active, deleted)) = row else {
        return Err(format!("{side}仓房不存在，请重新选择"));
    };
    if deleted.is_some() {
        return Err(format!("{side}仓房「{name}」已删除，不能参与调拨"));
    }
    if active != 1 {
        return Err(format!("{side}仓房「{name}」已停用，不能参与调拨"));
    }
    Ok(name)
}

/// 创建调拨：读校验、取号、主单、两条流水、审计，全在调用方事务（`write_tx`）内。
/// 超库存是**硬拦截**（与出库的"只警示不拦车"刻意不同，理由见模块头）。
pub fn create(conn: &Connection, actor: &AuthProfile, input: &TransferCreateInput) -> Result<StockTransferDetail, String> {
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("请求标识缺失，请关闭弹窗重新打开后再试".into());
    }
    let business_date = input.business_date.trim().to_string();
    // 真实日历校验：2025-02-30 这类不存在的日期必须拒；chrono 的 %m/%d 会放过
    // 不补零的 "2026-1-1"，所以解析结果还要规范化回比对一次
    let parsed = chrono::NaiveDate::parse_from_str(&business_date, "%Y-%m-%d")
        .ok()
        .filter(|d| d.format("%Y-%m-%d").to_string() == business_date);
    if parsed.is_none() {
        return Err("调拨日期无效，格式应为 YYYY-MM-DD 且是真实存在的日期".into());
    }
    if business_date > today() {
        return Err(format!("调拨日期 {business_date} 晚于今天，不能往未来记账"));
    }
    if input.from_warehouse_id == input.to_warehouse_id {
        return Err("调出仓房与调入仓房不能相同".into());
    }
    if input.weight_01kg <= 0 {
        return Err("调拨重量必须大于 0".into());
    }
    let from_name = require_active_warehouse(conn, input.from_warehouse_id, "调出")?;
    let to_name = require_active_warehouse(conn, input.to_warehouse_id, "调入")?;

    let variety: Option<(String, i64, Option<String>)> = conn
        .query_row(
            "SELECT name, is_active, deleted_at FROM grain_variety WHERE id = ?1",
            params![input.variety_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取品种档案失败：{e}"))?;
    let Some((variety_name, active, deleted)) = variety else {
        return Err("调拨品种不存在，请重新选择".into());
    };
    if deleted.is_some() || active != 1 {
        return Err(format!("品种「{variety_name}」已停用，不能参与调拨"));
    }

    // 幂等：先按请求标识找已成功操作。同内容取回原结果，不同内容拒绝——
    // 双击确认、响应丢失后原样重试都只会落到第一单上。
    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM stock_transfer WHERE request_id = ?1",
            params![request_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("核对请求标识失败：{e}"))?;
    if let Some(id) = existing {
        let cur = load_row(conn, id)?.ok_or_else(|| "读取已有调拨单失败".to_string())?;
        // 幂等口径是「同操作人 + 同标识 + 同内容」（§3.3.2，复查 §2 补齐操作人一维）
        if cur.operator_id != actor.id {
            return Err(format!(
                "请求标识已由他人用于调拨单 {}，不能冒用；请重新打开弹窗生成新请求",
                cur.transfer_no
            ));
        }
        if same_content(&cur, input) {
            return load_detail(conn, id);
        }
        return Err(format!(
            "请求标识已用于调拨单 {}（{} {} 吨），不能用它提交另一张内容不同的单；请重新打开弹窗生成新请求",
            cur.transfer_no, cur.from_warehouse_name, ton_text(cur.weight_01kg)
        ));
    }

    // 库存检查在写事务内现查：并发冲突时整笔回滚，绝不按弹窗旧值提交
    let available = crate::stock::available_01kg(conn, input.from_warehouse_id, Some(input.variety_id))?;
    if available < input.weight_01kg {
        return Err(format!(
            "{from_name}{variety_name}当前可用 {} 吨，无法调出 {} 吨",
            ton_text(available.max(0)),
            ton_text(input.weight_01kg)
        ));
    }

    let transfer_no = next_no(conn, "DB")?;
    let now = now_iso();
    let remark = input.remark.as_deref().map(str::trim).filter(|s| !s.is_empty());

    conn.execute(
        "INSERT INTO stock_transfer (transfer_no, request_id, business_date, from_warehouse_id,
                to_warehouse_id, variety_id, weight_01kg, status, remark, operator_id, operated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'done', ?8, ?9, ?10)",
        params![
            transfer_no,
            request_id,
            business_date,
            input.from_warehouse_id,
            input.to_warehouse_id,
            input.variety_id,
            input.weight_01kg,
            remark,
            actor.id,
            now,
        ],
    )
    .map_err(|e| {
        if e.to_string().contains("stock_transfer.request_id") {
            // 并发撞同一请求标识：按幂等语义回人话，宁可让调用方重试也不悄悄造第二单
            "同一请求正在处理中，请稍候重试；若已成功请直接查看调拨记录".to_string()
        } else {
            format!("写入调拨单失败：{e}")
        }
    })?;
    let id = conn.last_insert_rowid();

    // 两条流水：out 记 from、in 记 to（MOVE_WH 口径），另一端留空，数量均正数
    for (kind, wh_col, remark_text) in [
        ("out", "from_warehouse_id", format!("库存调拨 {transfer_no}：调出")),
        ("in", "to_warehouse_id", format!("库存调拨 {transfer_no}：调入")),
    ] {
        conn.execute(
            &format!(
                "INSERT INTO stock_movement (kind, {wh_col}, transfer_id, variety_id, weight_01kg,
                        business_date, operated_at, operator_id, remark)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"
            ),
            params![
                kind,
                if kind == "out" { input.from_warehouse_id } else { input.to_warehouse_id },
                id,
                input.variety_id,
                input.weight_01kg,
                business_date,
                now,
                actor.id,
                remark_text,
            ],
        )
        .map_err(|e| format!("写入调拨流水失败：{e}"))?;
    }

    audit_strict(
        conn,
        actor,
        "stock.transfer.create",
        "stock_transfer",
        &transfer_no,
        Some(&format!(
            "从 {from_name} 调出 {variety_name} {} 吨至 {to_name}（{business_date}）",
            ton_text(input.weight_01kg)
        )),
        None,
    )?;
    load_detail(conn, id)
}

/// 红冲调拨：主单原子转 `reversed`，追加两条反向流水（逐行指回原行），业务日期取
/// 实际红冲当天，原业务日期与原始流水原样保留。禁止部分红冲与重复红冲。
pub fn reverse(conn: &Connection, actor: &AuthProfile, input: &TransferReverseInput) -> Result<StockTransferDetail, String> {
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("请求标识缺失，请关闭弹窗重新打开后再试".into());
    }
    let reason = input.reason.trim().to_string();
    if reason.is_empty() {
        return Err("红冲原因必须填写，这张单为什么不算了，审计要看得懂".into());
    }

    // 幂等：同请求已成功过 → 取回当前（已红冲）状态；同标识挂到别的单上 → 拒；
    // 同标识换原因 → 拒（原因也属于业务内容，与创建单的「改内容拒绝」同一口径）
    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM stock_transfer WHERE reverse_request_id = ?1",
            params![request_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("核对请求标识失败：{e}"))?;
    if let Some(id) = existing {
        if id != input.transfer_id {
            return Err("请求标识已用于另一张调拨单的红冲，不能复用；请重新打开弹窗生成新请求".into());
        }
        let cur = load_row(conn, id)?.ok_or_else(|| "读取已红冲调拨单失败".to_string())?;
        if cur.reversed_by != Some(actor.id) {
            return Err("该红冲请求由他人发起，不能冒用；请重新打开弹窗生成新请求".into());
        }
        if cur.reverse_reason.as_deref() != Some(reason.as_str()) {
            return Err("请求标识已用于本单红冲，但原因与已落账的不一致，不能复用；请重新打开弹窗生成新请求".into());
        }
        return load_detail(conn, id);
    }

    let cur = load_row(conn, input.transfer_id)?.ok_or_else(|| "调拨单不存在".to_string())?;
    if cur.status == "reversed" {
        return Err("本单已红冲，不能再次红冲".into());
    }

    // 原始两行必须**完整核对**且与主单相符——仓房端别、重量、品种任何一项对不上都说明
    // 账本身是坏的，宁可报错让人来查，也不能凭一份错误底账凭空冲库存。
    // （out 行只许有 from 端；in 行只许有 to 端——另一端非空同样是端别错乱。）
    let legs: Vec<(i64, String, Option<i64>, Option<i64>, i64, Option<i64>)> = {
        let mut st = conn
            .prepare(
                "SELECT id, kind, from_warehouse_id, to_warehouse_id, weight_01kg, variety_id
                  FROM stock_movement
                 WHERE transfer_id = ?1 AND kind IN ('out','in') AND reversal_of_id IS NULL
                 ORDER BY kind",
            )
            .map_err(|e| format!("读取调拨原始流水失败：{e}"))?;
        st.query_map(params![cur.id], |r| {
            Ok((
                r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?,
            ))
        })
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取调拨原始流水失败：{e}"))?
    };
    if legs.len() != 2 {
        return Err(format!(
            "本单在库存账里应有调出/调入两条原始流水，实际 {} 条，不能红冲；请先让站长核查数据",
            legs.len()
        ));
    }
    for (id, kind, from_wh, to_wh, weight, var) in &legs {
        let expect_from = if kind == "out" { Some(cur.from_warehouse_id) } else { None };
        let expect_to = if kind == "in" { Some(cur.to_warehouse_id) } else { None };
        if from_wh != &expect_from
            || to_wh != &expect_to
            || *weight != cur.weight_01kg
            || *var != Some(cur.variety_id)
        {
            return Err(format!(
                "原始{kind}流水 #{id} 与主单不符（仓房端别/重量/品种对不上），不能红冲；请先让站长核查数据"
            ));
        }
    }
    let out_id = legs.iter().find(|l| l.1 == "out").map(|l| l.0).expect("上面已确认两条");
    let in_id = legs.iter().find(|l| l.1 == "in").map(|l| l.0).expect("上面已确认两条");

    // 红冲从调入仓扣回：可用量不足就拦下并报缺口（设计稿 §2.3 的 10 吨缺口示例）。
    // 原仓房/品种事后停用**不**拦——红冲按原单执行，只校验当前库存。
    let available = crate::stock::available_01kg(conn, cur.to_warehouse_id, Some(cur.variety_id))?;
    if available < cur.weight_01kg {
        let gap = cur.weight_01kg - available.max(0);
        return Err(format!(
            "{to}{var}当前可用 {} 吨，无法红冲调出 {} 吨（缺口 {} 吨）",
            ton_text(available.max(0)),
            ton_text(cur.weight_01kg),
            ton_text(gap),
            to = cur.to_warehouse_name,
            var = cur.variety_name,
        ));
    }

    // done → reversed 原子更新：并发第二个红冲在这里拿不到那一行
    let now = now_iso();
    let changed = conn
        .execute(
            "UPDATE stock_transfer SET status = 'reversed', reverse_request_id = ?2, reverse_reason = ?3,
                    reversed_by = ?4, reversed_at = ?5
              WHERE id = ?1 AND status = 'done'",
            params![cur.id, request_id, reason, actor.id, now],
        )
        .map_err(|e| format!("红冲失败：{e}"))?;
    if changed == 0 {
        return Err("本单刚被红冲，不能重复操作".into());
    }

    let business_date = today();
    for (kind, wh_col, reversal_of, remark_text) in [
        // C：冲销调入（B）——粮从调入仓扣回，kind 落 out、仓记 to_warehouse
        ("out", "from_warehouse_id", in_id, format!("红冲调拨 {}：冲销调入", cur.transfer_no)),
        // D：冲销调出（A）——粮还回调出仓，kind 落 in、仓记 from_warehouse
        ("in", "to_warehouse_id", out_id, format!("红冲调拨 {}：冲销调出", cur.transfer_no)),
    ] {
        let warehouse = if kind == "out" { cur.to_warehouse_id } else { cur.from_warehouse_id };
        conn.execute(
            &format!(
                "INSERT INTO stock_movement (kind, {wh_col}, transfer_id, variety_id, weight_01kg,
                        reversal_of_id, business_date, operated_at, operator_id, remark)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"
            ),
            params![
                kind,
                warehouse,
                cur.id,
                cur.variety_id,
                cur.weight_01kg,
                reversal_of,
                business_date,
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
        "stock.transfer.reverse",
        "stock_transfer",
        &cur.transfer_no,
        Some(&format!(
            "红冲 {} {}：从 {} 冲回 {} 吨至 {}；原因：{reason}",
            cur.transfer_no,
            cur.variety_name,
            cur.to_warehouse_name,
            ton_text(cur.weight_01kg),
            cur.from_warehouse_name,
        )),
        None,
    )?;
    load_detail(conn, cur.id)
}

// ------------------------------------------------------------------- Tauri 命令

#[tauri::command]
pub async fn stock_transfer_create(app: AppHandle, input: TransferCreateInput) -> Result<StockTransferDetail, String> {
    write_tx(&app, move |conn, actor| create(conn, actor, &input), "stock.transfer.create", "新建库存调拨").await
}

#[tauri::command]
pub async fn stock_transfer_list(app: AppHandle, input: TransferFilters) -> Result<TransferPage, String> {
    read_only(&app, move |conn| list(conn, &input), "调拨记录读取").await
}

#[tauri::command]
pub async fn stock_transfer_detail(app: AppHandle, id: i64) -> Result<StockTransferDetail, String> {
    read_only(&app, move |conn| load_detail(conn, id), "调拨单读取").await
}

#[tauri::command]
pub async fn stock_transfer_reverse(app: AppHandle, input: TransferReverseInput) -> Result<StockTransferDetail, String> {
    write_tx(&app, move |conn, actor| reverse(conn, actor, &input), "stock.transfer.reverse", "红冲库存调拨").await
}
