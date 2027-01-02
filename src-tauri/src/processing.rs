//! 加工业务（docs/design/briefs/加工业务-开发设计与验收.md）
//!
//! 打通「原料进仓 → 加工转换（一料多产/多料多产）→ 成品/副产品入仓 → 销售出库」：
//! 一张加工单登记**多条投入**（从原料仓领料，写 `stock_movement` 的 `out`）与
//! **多条产出**（主/副产品入成品仓，写 `in`）。原料、成品、副产品统一复用
//! `grain_variety` + `warehouse`，产出无需任何适配即可走现有销售单与库存台账。
//!
//! 记账纪律与 0061/0062 同族（§2.3）：`kind` 只用 `in`/`out` 两个真方向，
//! 「加工」语义由 `stock_movement.processing_id` 反查；红冲逐条补方向相反的流水、
//! `reversal_of_id` 指回原行，原行永不删改。一张加工单天然多条流水，
//! 所以刻意**不建**调拨/盘点/损耗那种「一单一条原行」的唯一索引。
//!
//! 状态机与 `outbound_order` 同族四态（§2.4）：`draft → done | voided`、`done → reversed`。
//! 车间常「上午投料开单、下午填产出过账」，草稿是常态；超库存领料**只警示不拦**
//! （写 `stock_warning`，与出库同口径），红冲的产出冲回则**硬拦**——成品已被售出时
//! 静默冲成负库存比超领严重得多（§4.1-6）。
//!
//! 首版不做 BOM 与成本分摊（§2.2）：重复录入靠「照此单再开」在前端复制明细解决；
//! 投入/产出的成本列只预留可空位，本模块一律不写。

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::auth::AuthProfile;
use crate::orders::{audit_strict, next_no, read_only, write_tx};
use crate::stock::{self, map_move_row, MovementRow, MOVE_SELECT};
use crate::stock_transfer::ton_text;

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

/// 作废/红冲原因最短字数，与磅单、出库同一闸门（迎检要看得懂）。
const REASON_MIN: usize = 6;

fn status_label(s: &str) -> &str {
    match s {
        "draft" => "草稿",
        "done" => "已完工",
        "voided" => "已作废",
        "reversed" => "已红冲",
        other => other,
    }
}

fn clean(s: &Option<String>) -> Option<String> {
    s.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string)
}

// =========================================================================== 读

#[derive(Debug, Clone, Serialize)]
pub struct ProcessingRow {
    pub id: i64,
    pub processing_no: String,
    pub business_date: String,
    pub batch_no: Option<String>,
    pub workshop: Option<String>,
    pub status: String,
    pub total_input_01kg: i64,
    pub total_output_01kg: i64,
    pub loss_01kg: i64,
    /// 本单人工费用合计（分，0072）：已完工落定的费用记录金额之和
    pub fee_total_fen: i64,
    pub stock_warning: Option<String>,
    pub remark: Option<String>,
    pub operator_id: i64,
    pub operator_name: String,
    pub created_at: String,
    pub updated_at: Option<String>,
    pub confirmed_by_name: Option<String>,
    pub confirmed_at: Option<String>,
    pub void_reason: Option<String>,
    pub voided_by_name: Option<String>,
    pub voided_at: Option<String>,
    pub reverse_reason: Option<String>,
    pub reversed_by_name: Option<String>,
    pub reversed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcessingInputRow {
    pub id: i64,
    pub warehouse_id: i64,
    pub warehouse_name: String,
    pub variety_id: i64,
    pub variety_name: String,
    pub grade: Option<String>,
    pub weight_01kg: i64,
    /// 0072 本行人工费价格档（选中的 fee_rate.id，空＝按默认价）
    pub fee_rate_id: Option<i64>,
    pub fee_rate_name: Option<String>,
    pub fee_rate_fen: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcessingOutputRow {
    pub id: i64,
    pub warehouse_id: i64,
    pub warehouse_name: String,
    pub variety_id: i64,
    pub variety_name: String,
    pub grade: Option<String>,
    pub output_role: String,
    pub weight_01kg: i64,
    /// 实际出成率（万分比）= 本行产出 ÷ 投入合计 × 10000，服务端重算。
    pub yield_001pct: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcessingDetail {
    #[serde(flatten)]
    pub order: ProcessingRow,
    pub inputs: Vec<ProcessingInputRow>,
    pub outputs: Vec<ProcessingOutputRow>,
    /// 本单在库存账上的全部流水（完工的 out/in 行，红冲后再挂反向行）。
    pub movements: Vec<MovementRow>,
    /// 本单人工费用明细（0072，按价格档各一条）；草稿期给出预估金额。
    pub fee_lines: Vec<crate::fees::FeeLine>,
}

const ORDER_SELECT: &str = "SELECT p.id, p.processing_no, p.business_date, p.batch_no, p.workshop, p.status,
        p.total_input_01kg, p.total_output_01kg, p.loss_01kg,
        COALESCE((SELECT SUM(r.amount_fen) FROM fee_record r
                   WHERE r.doc_kind='processing' AND r.doc_id=p.id AND r.status='recorded'), 0),
        p.stock_warning, p.remark,
        p.operator_id, COALESCE(u.display_name, '—'), p.created_at, p.updated_at,
        cb.display_name, p.confirmed_at,
        p.void_reason, vb.display_name, p.voided_at,
        p.reverse_reason, rb.display_name, p.reversed_at
   FROM processing_order p
   LEFT JOIN user_account u  ON u.id  = p.operator_id
   LEFT JOIN user_account cb ON cb.id = p.confirmed_by
   LEFT JOIN user_account vb ON vb.id = p.voided_by
   LEFT JOIN user_account rb ON rb.id = p.reversed_by";

fn map_order_row(r: &rusqlite::Row) -> rusqlite::Result<ProcessingRow> {
    Ok(ProcessingRow {
        id: r.get(0)?,
        processing_no: r.get(1)?,
        business_date: r.get(2)?,
        batch_no: r.get(3)?,
        workshop: r.get(4)?,
        status: r.get(5)?,
        total_input_01kg: r.get(6)?,
        total_output_01kg: r.get(7)?,
        loss_01kg: r.get(8)?,
        fee_total_fen: r.get(9)?,
        stock_warning: r.get(10)?,
        remark: r.get(11)?,
        operator_id: r.get(12)?,
        operator_name: r.get(13)?,
        created_at: r.get(14)?,
        updated_at: r.get(15)?,
        confirmed_by_name: r.get(16)?,
        confirmed_at: r.get(17)?,
        void_reason: r.get(18)?,
        voided_by_name: r.get(19)?,
        voided_at: r.get(20)?,
        reverse_reason: r.get(21)?,
        reversed_by_name: r.get(22)?,
        reversed_at: r.get(23)?,
    })
}

const INPUT_SELECT: &str = "SELECT i.id, i.warehouse_id, w.name, i.variety_id, v.name, i.grade, i.weight_01kg,
        i.fee_rate_id, CASE WHEN fr.tier_name <> '' THEN fr.tier_name ELSE CAST(fr.rate_fen / 100 AS TEXT) || '元/吨' END,
        fr.rate_fen
   FROM processing_input i
   JOIN warehouse w ON w.id = i.warehouse_id
   JOIN grain_variety v ON v.id = i.variety_id
   LEFT JOIN fee_rate fr ON fr.id = i.fee_rate_id";

const OUTPUT_SELECT: &str = "SELECT o.id, o.warehouse_id, w.name, o.variety_id, v.name, o.grade,
        o.output_role, o.weight_01kg, o.yield_001pct
   FROM processing_output o
   JOIN warehouse w ON w.id = o.warehouse_id
   JOIN grain_variety v ON v.id = o.variety_id";

pub fn load_row(conn: &Connection, id: i64) -> Result<Option<ProcessingRow>, String> {
    conn.query_row(&format!("{ORDER_SELECT} WHERE p.id = ?1"), params![id], map_order_row)
        .optional()
        .map_err(|e| format!("读取加工单失败：{e}"))
}

fn load_inputs(conn: &Connection, id: i64) -> Result<Vec<ProcessingInputRow>, String> {
    let mut stmt = conn
        .prepare(&format!("{INPUT_SELECT} WHERE i.processing_id = ?1 ORDER BY i.sort_order, i.id"))
        .map_err(|e| format!("读取加工投入失败：{e}"))?;
    stmt.query_map(params![id], |r| {
        Ok(ProcessingInputRow {
            id: r.get(0)?,
            warehouse_id: r.get(1)?,
            warehouse_name: r.get(2)?,
            variety_id: r.get(3)?,
            variety_name: r.get(4)?,
            grade: r.get(5)?,
            weight_01kg: r.get(6)?,
            fee_rate_id: r.get(7)?,
            fee_rate_name: r.get(8)?,
            fee_rate_fen: r.get(9)?,
        })
    })
    .and_then(|m| m.collect::<Result<Vec<_>, _>>())
    .map_err(|e| format!("读取加工投入失败：{e}"))
}

fn load_outputs(conn: &Connection, id: i64) -> Result<Vec<ProcessingOutputRow>, String> {
    let mut stmt = conn
        .prepare(&format!("{OUTPUT_SELECT} WHERE o.processing_id = ?1 ORDER BY o.sort_order, o.id"))
        .map_err(|e| format!("读取加工产出失败：{e}"))?;
    stmt.query_map(params![id], |r| {
        Ok(ProcessingOutputRow {
            id: r.get(0)?,
            warehouse_id: r.get(1)?,
            warehouse_name: r.get(2)?,
            variety_id: r.get(3)?,
            variety_name: r.get(4)?,
            grade: r.get(5)?,
            output_role: r.get(6)?,
            weight_01kg: r.get(7)?,
            yield_001pct: r.get(8)?,
        })
    })
    .and_then(|m| m.collect::<Result<Vec<_>, _>>())
    .map_err(|e| format!("读取加工产出失败：{e}"))
}

pub fn load_detail(conn: &Connection, id: i64) -> Result<Option<ProcessingDetail>, String> {
    let Some(order) = load_row(conn, id)? else { return Ok(None) };
    let inputs = load_inputs(conn, id)?;
    let outputs = load_outputs(conn, id)?;
    let sql = format!("{MOVE_SELECT} WHERE m.processing_id = ?1 ORDER BY m.id");
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取加工流水失败：{e}"))?;
    let movements = stmt
        .query_map(params![id], map_move_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取加工流水失败：{e}"))?;
    let fee_lines = crate::fees::doc_lines(conn, "processing", id)?;
    Ok(Some(ProcessingDetail { order, inputs, outputs, movements, fee_lines }))
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct ProcessingFilters {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    /// 匹配加工单号 / 批号 / 车间班组
    #[serde(default)]
    pub keyword: Option<String>,
    #[serde(default)]
    pub page: Option<i64>,
    #[serde(default)]
    pub page_size: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProcessingPage {
    pub rows: Vec<ProcessingRow>,
    pub total: i64,
    /// 以下合计是**当前筛选范围内已完工（done）**单据的量——红冲/作废/草稿不进统计，
    /// 与损耗「排除已红冲」同一口径；草稿合计混进来会让统计卡随编辑跳动。
    pub total_input_01kg: i64,
    pub total_output_01kg: i64,
    pub total_loss_01kg: i64,
    /// 筛选范围内已完工单据的人工费用合计（分）
    pub total_fee_fen: i64,
}

fn processing_where(f: &ProcessingFilters) -> (String, Vec<Box<dyn rusqlite::ToSql>>) {
    let mut where_sql = String::from(" WHERE 1 = 1");
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let mut n = 0usize;
    let mut push = |frag: &str, val: Box<dyn rusqlite::ToSql>| {
        n += 1;
        // `$` → `?N` 编号占位符，与本仓流水/损耗查询同一手法（勿内联数字，参数数会对不上）
        where_sql.push_str(&frag.replace('$', &format!("?{n}")));
        args.push(val);
    };
    if let Some(s) = f.status.as_deref().filter(|s| *s != "all" && !s.is_empty()) {
        push(" AND p.status = $", Box::new(s.to_string()));
    }
    if let Some(d) = f.date_from.clone().filter(|s| !s.is_empty()) {
        push(" AND p.business_date >= $", Box::new(d));
    }
    if let Some(d) = f.date_to.clone().filter(|s| !s.is_empty()) {
        push(" AND p.business_date <= $", Box::new(d));
    }
    if let Some(k) = f.keyword.clone().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        push(" AND (p.processing_no LIKE $ OR p.batch_no LIKE $ OR p.workshop LIKE $)", Box::new(format!("%{k}%")));
    }
    (where_sql, args)
}

pub fn list(conn: &Connection, f: &ProcessingFilters) -> Result<ProcessingPage, String> {
    let page = f.page.unwrap_or(1).max(1);
    let size = f.page_size.unwrap_or(50).clamp(1, 2000);
    let (where_sql, mut args) = processing_where(f);

    let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(1) FROM processing_order p{where_sql}"),
            rusqlite::params_from_iter(args.iter()),
            |r| r.get(0),
        )
        .map_err(|e| format!("统计加工单失败：{e}"))?;

    // 统计合计与列表同一条 WHERE，只再加 status='done' 一闸（口径见 ProcessingPage 注释）
    let summary_where = format!("{where_sql} AND p.status = 'done'");
    let (total_input_01kg, total_output_01kg, total_loss_01kg, total_fee_fen): (i64, i64, i64, i64) = conn
        .query_row(
            &format!(
                "SELECT COALESCE(SUM(p.total_input_01kg), 0), COALESCE(SUM(p.total_output_01kg), 0),
                        COALESCE(SUM(p.loss_01kg), 0),
                        COALESCE(SUM((SELECT COALESCE(SUM(r.amount_fen), 0) FROM fee_record r
                                       WHERE r.doc_kind='processing' AND r.doc_id=p.id AND r.status='recorded')), 0)
                   FROM processing_order p{summary_where}"
            ),
            rusqlite::params_from_iter(args.iter()),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .map_err(|e| format!("汇总加工量失败：{e}"))?;

    let n = args.len();
    args.push(Box::new(size));
    args.push(Box::new((page - 1) * size));
    let sql = format!(
        "{ORDER_SELECT}{where_sql} ORDER BY p.business_date DESC, p.id DESC LIMIT ?{} OFFSET ?{}",
        n + 1,
        n + 2
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取加工单失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), map_order_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取加工单失败：{e}"))?;
    Ok(ProcessingPage { rows, total, total_input_01kg, total_output_01kg, total_loss_01kg, total_fee_fen })
}

// ======================================================================= 写：校验

fn check_date(raw: &str) -> Result<String, String> {
    let d = raw.trim().to_string();
    // 真实日历校验（与损耗同一手法）：chrono 的 %m/%d 会放过不补零的日期，解析结果还要规范化回比对
    let parsed = chrono::NaiveDate::parse_from_str(&d, "%Y-%m-%d")
        .ok()
        .filter(|x| x.format("%Y-%m-%d").to_string() == d);
    if parsed.is_none() {
        return Err("业务日期无效，格式应为 YYYY-MM-DD 且是真实存在的日期".into());
    }
    if d > today() {
        return Err(format!("业务日期 {d} 晚于今天，不能往未来记账"));
    }
    Ok(d)
}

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
    if deleted.is_some() || active != 1 {
        return Err(format!("{side}仓房「{name}」已停用，不能参与加工"));
    }
    Ok(name)
}

fn require_active_variety(conn: &Connection, id: i64, side: &str) -> Result<String, String> {
    let row: Option<(String, i64, Option<String>)> = conn
        .query_row(
            "SELECT name, is_active, deleted_at FROM grain_variety WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("读取品种档案失败：{e}"))?;
    let Some((name, active, deleted)) = row else {
        return Err(format!("{side}品种不存在，请重新选择"));
    };
    if deleted.is_some() || active != 1 {
        return Err(format!("{side}品种「{name}」已停用，不能参与加工"));
    }
    Ok(name)
}

// ===================================================================== 写：保存草稿

#[derive(Debug, Clone, Deserialize)]
pub struct ProcessingInputLine {
    pub warehouse_id: i64,
    pub variety_id: i64,
    #[serde(default)]
    pub grade: Option<String>,
    pub weight_01kg: i64,
    /// 0072 本行人工费价格档（fee_rate.id）；空＝按默认价/品种规则自动匹配
    #[serde(default)]
    pub fee_rate_id: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProcessingOutputLine {
    pub warehouse_id: i64,
    pub variety_id: i64,
    #[serde(default)]
    pub grade: Option<String>,
    pub output_role: String,
    pub weight_01kg: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProcessingSaveInput {
    /// 空＝新建；带 id＝修改草稿（仅 draft 可改，与出库同纪律）
    #[serde(default)]
    pub id: Option<i64>,
    pub business_date: String,
    #[serde(default)]
    pub batch_no: Option<String>,
    #[serde(default)]
    pub workshop: Option<String>,
    #[serde(default)]
    pub remark: Option<String>,
    pub inputs: Vec<ProcessingInputLine>,
    pub outputs: Vec<ProcessingOutputLine>,
    /// 0072 人工费用选择（费用项目 + 收款对象或免收）；None＝不改动已有费用选择
    #[serde(default)]
    pub fee_assignments: Option<Vec<crate::fees::FeeCreateAssignment>>,
}

/// 出成率（万分比）：投入合计为 0 时返回 0——保存草稿允许明细还没填完。
fn yield_001pct(weight_01kg: i64, total_input_01kg: i64) -> i64 {
    if total_input_01kg <= 0 {
        0
    } else {
        weight_01kg * 10_000 / total_input_01kg
    }
}

/// 逐行校验明细并算出 (投入合计, 产出合计)。短句与前端 mock 逐字一致。
fn validate_lines(
    conn: &Connection,
    inputs: &[ProcessingInputLine],
    outputs: &[ProcessingOutputLine],
) -> Result<(i64, i64), String> {
    if inputs.is_empty() {
        return Err("至少填一条投入原料：领了什么料、从哪个仓领，加工单才立得住".into());
    }
    if outputs.is_empty() {
        return Err("至少填一条产出：这次加工产出了什么、入哪个仓，请补上".into());
    }
    let mut total_input = 0i64;
    for (i, line) in inputs.iter().enumerate() {
        let no = i + 1;
        if line.weight_01kg <= 0 {
            return Err(format!("投入第 {no} 行重量必须大于 0"));
        }
        require_active_warehouse(conn, line.warehouse_id, "投料")?;
        require_active_variety(conn, line.variety_id, "投料")?;
        total_input += line.weight_01kg;
    }
    let mut total_output = 0i64;
    for (i, line) in outputs.iter().enumerate() {
        let no = i + 1;
        if line.weight_01kg <= 0 {
            return Err(format!("产出第 {no} 行重量必须大于 0"));
        }
        if !matches!(line.output_role.as_str(), "main" | "byproduct") {
            return Err(format!("产出第 {no} 行的产品角色不在值域内（main 主产品 / byproduct 副产品）"));
        }
        require_active_warehouse(conn, line.warehouse_id, "入库")?;
        require_active_variety(conn, line.variety_id, "入库")?;
        total_output += line.weight_01kg;
    }
    Ok((total_input, total_output))
}

/// 整单替换投入/产出子表（服务端重算合计与每行出成率，不接受前端算好的数字）。
fn replace_children(conn: &Connection, id: i64, input: &ProcessingSaveInput, total_input: i64) -> Result<(), String> {
    conn.execute("DELETE FROM processing_input WHERE processing_id = ?1", params![id])
        .map_err(|e| format!("清理旧投入明细失败：{e}"))?;
    conn.execute("DELETE FROM processing_output WHERE processing_id = ?1", params![id])
        .map_err(|e| format!("清理旧产出明细失败：{e}"))?;
    for (i, line) in input.inputs.iter().enumerate() {
        conn.execute(
            "INSERT INTO processing_input (processing_id, warehouse_id, variety_id, grade, weight_01kg, sort_order, fee_rate_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, line.warehouse_id, line.variety_id, clean(&line.grade), line.weight_01kg, i as i64, line.fee_rate_id],
        )
        .map_err(|e| format!("写入投入明细失败：{e}"))?;
    }
    for (i, line) in input.outputs.iter().enumerate() {
        conn.execute(
            "INSERT INTO processing_output (processing_id, warehouse_id, variety_id, grade, output_role, weight_01kg, yield_001pct, sort_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id, line.warehouse_id, line.variety_id, clean(&line.grade), line.output_role,
                line.weight_01kg, yield_001pct(line.weight_01kg, total_input), i as i64,
            ],
        )
        .map_err(|e| format!("写入产出明细失败：{e}"))?;
    }
    Ok(())
}

fn sync_fees(
    conn: &Connection,
    actor: &AuthProfile,
    id: i64,
    doc_no: &str,
    business_date: &str,
    input: &ProcessingSaveInput,
) -> Result<(), String> {
    match input.fee_assignments.as_deref() {
        Some(assignments) => crate::fees::on_processing_created(conn, actor, id, doc_no, business_date, Some(assignments)),
        None => crate::fees::validate_processing_rates(conn, id),
    }
}

/// 新建或修改一张**草稿**加工单。只有草稿能改；完工后要更正只能红冲再开（§4.1-3）。
pub fn save(conn: &Connection, actor: &AuthProfile, input: &ProcessingSaveInput) -> Result<ProcessingDetail, String> {
    let business_date = check_date(&input.business_date)?;
    let (total_input, total_output) = validate_lines(conn, &input.inputs, &input.outputs)?;
    let loss = total_input - total_output;
    let now = now_iso();

    match input.id {
        None => {
            let processing_no = next_no(conn, "JG")?;
            conn.execute(
                "INSERT INTO processing_order (processing_no, business_date, batch_no, workshop, status,
                        total_input_01kg, total_output_01kg, loss_01kg, remark, operator_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, 'draft', ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    processing_no, business_date, clean(&input.batch_no), clean(&input.workshop),
                    total_input, total_output, loss, clean(&input.remark), actor.id, now,
                ],
            )
            .map_err(|e| format!("建加工单失败：{e}"))?;
            let id = conn.last_insert_rowid();
            replace_children(conn, id, input, total_input)?;
            sync_fees(conn, actor, id, &processing_no, &business_date, input)?;
            audit_strict(conn, actor, "processing.save", "processing_order", &processing_no, Some("新建加工草稿"), None)?;
            load_detail(conn, id)?.ok_or_else(|| "建单后读回加工单失败".to_string())
        }
        Some(id) => {
            let cur = load_row(conn, id)?.ok_or_else(|| "加工单不存在，可能已被删除".to_string())?;
            if cur.status != "draft" {
                return Err(format!(
                    "本单已「{}」，不能再改；要更正请走红冲后另开一张",
                    status_label(&cur.status)
                ));
            }
            conn.execute(
                "UPDATE processing_order SET business_date = ?2, batch_no = ?3, workshop = ?4,
                        total_input_01kg = ?5, total_output_01kg = ?6, loss_01kg = ?7,
                        remark = ?8, updated_at = ?9
                  WHERE id = ?1",
                params![
                    id, business_date, clean(&input.batch_no), clean(&input.workshop),
                    total_input, total_output, loss, clean(&input.remark), now,
                ],
            )
            .map_err(|e| format!("修改加工单失败：{e}"))?;
            replace_children(conn, id, input, total_input)?;
            sync_fees(conn, actor, id, &cur.processing_no, &business_date, input)?;
            audit_strict(
                conn,
                actor,
                "processing.save",
                "processing_order",
                &cur.processing_no,
                Some(&format!(
                    "改草稿：投入 {} 吨 → 产出 {} 吨（改前投入 {} 吨）",
                    ton_text(total_input),
                    ton_text(total_output),
                    ton_text(cur.total_input_01kg)
                )),
                None,
            )?;
            load_detail(conn, id)?.ok_or_else(|| "改单后读回加工单失败".to_string())
        }
    }
}

// =================================================================== 写：完工过账

#[derive(Debug, Clone, Deserialize)]
pub struct ProcessingConfirmInput {
    pub id: i64,
    /// 幂等键：弹窗首次提交生成、超时重试沿用；同键已完工直接取回原详情（§4.1-4）
    pub request_id: String,
}

/// 加工领料超库存警示（只警示不拦，与出库 `stock_warning` 同一设计意图）。
/// 按 仓房 × 品种 汇总后再比结存（与 `reverse` 的闸门同一纪律）——同仓同品种分两行
/// （不同等级/批次）各领 4 吨、账面只有 6 吨时，逐行比对两边都不超、警示会漏报。
fn build_stock_warning(conn: &Connection, inputs: &[ProcessingInputRow]) -> Result<Option<String>, String> {
    // (仓房 id, 品种 id, 仓名, 品种名, 合计)——与 reverse 的 need 聚合同一形状
    let mut need: Vec<(i64, i64, String, String, i64)> = Vec::new();
    for line in inputs {
        match need.iter_mut().find(|n| n.0 == line.warehouse_id && n.1 == line.variety_id) {
            Some(n) => n.4 += line.weight_01kg,
            None => need.push((line.warehouse_id, line.variety_id, line.warehouse_name.clone(), line.variety_name.clone(), line.weight_01kg)),
        }
    }
    let mut parts: Vec<String> = Vec::new();
    for (wh, var, wh_name, var_name, sum) in &need {
        let avail = stock::available_01kg(conn, *wh, Some(*var))?;
        if avail < *sum {
            parts.push(format!(
                "{} {} 账面结存 {} 吨，加工领料 {} 吨，超出 {} 吨",
                wh_name,
                var_name,
                ton_text(avail.max(0)),
                ton_text(*sum),
                ton_text(sum - avail)
            ));
        }
    }
    Ok(if parts.is_empty() {
        None
    } else {
        Some(format!("{}（未结算的入仓量不计入账面，加工过账照常执行）", parts.join("；")))
    })
}

/// 完工过账：状态转 `done` + 逐条写投入 `out` / 产出 `in` 流水 + 审计，同一事务。
pub fn confirm(conn: &Connection, actor: &AuthProfile, input: &ProcessingConfirmInput) -> Result<ProcessingDetail, String> {
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("请求标识缺失，请关闭弹窗重新打开后再试".into());
    }
    // 幂等先于状态闸门（与损耗 reverse 同一顺序纪律）：同请求已完工直接取回原详情
    let prior: Option<(i64, i64)> = conn
        .query_row(
            "SELECT id, operator_id FROM processing_order WHERE request_id = ?1",
            params![request_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("核对请求标识失败：{e}"))?;
    if let Some((id, owner)) = prior {
        if id != input.id {
            return Err("请求标识已用于另一张加工单的完工过账，不能复用；请重新打开弹窗生成新请求".into());
        }
        if owner != actor.id {
            return Err("该完工请求由他人发起，不能冒用；请重新打开弹窗生成新请求".into());
        }
        return load_detail(conn, id)?.ok_or_else(|| "读取已完工加工单失败".to_string());
    }

    let cur = load_row(conn, input.id)?.ok_or_else(|| "加工单不存在，可能已被删除".to_string())?;
    match cur.status.as_str() {
        "draft" => {}
        other => return Err(format!("本单当前为「{}」，只有草稿能完工过账", status_label(other))),
    }
    let inputs = load_inputs(conn, cur.id)?;
    let outputs = load_outputs(conn, cur.id)?;
    if inputs.is_empty() || inputs.iter().any(|l| l.weight_01kg <= 0) {
        return Err("投入明细为空或有零重量行，无法过账；请先补全明细".into());
    }
    if outputs.is_empty() || outputs.iter().any(|l| l.weight_01kg <= 0) {
        return Err("产出明细为空或有零重量行，无法过账；请先补全明细".into());
    }
    // 合计一律服务端按子表现算，不信任主表缓存值——草稿改过但没走 save 的库面坏账也在这里纠住
    let total_input = inputs.iter().map(|l| l.weight_01kg).sum::<i64>();
    let total_output = outputs.iter().map(|l| l.weight_01kg).sum::<i64>();
    // 过账前复核档案启用：草稿放几天后仓房/品种可能已被停用或软删，流水不能记到死档案上
    for line in &inputs {
        require_active_warehouse(conn, line.warehouse_id, "投料")?;
        require_active_variety(conn, line.variety_id, "投料")?;
    }
    for line in &outputs {
        require_active_warehouse(conn, line.warehouse_id, "入库")?;
        require_active_variety(conn, line.variety_id, "入库")?;
    }
    let warning = build_stock_warning(conn, &inputs)?;
    let now = now_iso();

    conn.execute(
        "UPDATE processing_order SET status = 'done', request_id = ?2,
                total_input_01kg = ?3, total_output_01kg = ?4, loss_01kg = ?5,
                stock_warning = ?6, confirmed_by = ?7, confirmed_at = ?8, updated_at = ?8
          WHERE id = ?1 AND status = 'draft'",
        params![
            cur.id, request_id, total_input, total_output, total_input - total_output,
            warning, actor.id, now,
        ],
    )
    .map_err(|e| format!("完工过账失败：{e}"))?;

    // 人工费用按投料行价格档落定金额（0072），与过账同事务
    crate::fees::finalize_processing_fees(conn, actor, cur.id)?;
    let fee_total_fen: i64 = conn.query_row(
        "SELECT COALESCE(SUM(amount_fen),0) FROM fee_record
          WHERE doc_kind='processing' AND doc_id=?1 AND status='recorded'",
        params![cur.id], |r| r.get(0),
    ).map_err(|e| format!("读取人工费用合计失败：{e}"))?;

    // 投入：每条一笔 out（从领料仓扣）。加工语义由 processing_id 反查，不扩 kind 值域。
    for line in &inputs {
        conn.execute(
            "INSERT INTO stock_movement (kind, from_warehouse_id, processing_id, variety_id, grade,
                    weight_01kg, business_date, operated_at, operator_id, remark)
             VALUES ('out', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                line.warehouse_id, cur.id, line.variety_id, line.grade, line.weight_01kg,
                cur.business_date, now, actor.id,
                format!("加工领料 {}：{}", cur.processing_no, line.variety_name),
            ],
        )
        .map_err(|e| format!("写加工领料流水失败：{e}"))?;
    }
    // 产出：每条一笔 in（入成品/副产品仓）。
    for line in &outputs {
        conn.execute(
            "INSERT INTO stock_movement (kind, to_warehouse_id, processing_id, variety_id, grade,
                    weight_01kg, business_date, operated_at, operator_id, remark)
             VALUES ('in', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                line.warehouse_id, cur.id, line.variety_id, line.grade, line.weight_01kg,
                cur.business_date, now, actor.id,
                format!("加工产出 {}：{}", cur.processing_no, line.variety_name),
            ],
        )
        .map_err(|e| format!("写加工产出流水失败：{e}"))?;
    }

    audit_strict(
        conn,
        actor,
        "processing.confirm",
        "processing_order",
        &cur.processing_no,
        Some(&format!(
            "加工完工过账：投入 {} 吨、产出 {} 吨、损耗 {} 吨（{}）、人工费用 {:.2} 元{}",
            ton_text(total_input),
            ton_text(total_output),
            ton_text((total_input - total_output).max(0)),
            cur.business_date,
            fee_total_fen as f64 / 100.0,
            warning.as_deref().map(|w| format!("；超库存警示：{w}")).unwrap_or_default(),
        )),
        None,
    )?;
    load_detail(conn, cur.id)?.ok_or_else(|| "完工后读回加工单失败".to_string())
}

// =================================================================== 写：作废

#[derive(Debug, Clone, Deserialize)]
pub struct ProcessingVoidInput {
    pub id: i64,
    pub reason: String,
}

/// 作废只发生在过账前（草稿）——那时库存一行未动，作废干净、不留流水（§4.1-5）。
pub fn void(conn: &Connection, actor: &AuthProfile, input: &ProcessingVoidInput) -> Result<ProcessingDetail, String> {
    let reason = input.reason.trim().to_string();
    if reason.chars().count() < REASON_MIN {
        return Err(format!("作废原因不得少于 {REASON_MIN} 个字（迎检要看得懂为什么废）"));
    }
    let cur = load_row(conn, input.id)?.ok_or_else(|| "加工单不存在，可能已被删除".to_string())?;
    if cur.status != "draft" {
        return Err(if cur.status == "voided" {
            "本单已作废，无需重复操作".into()
        } else {
            format!("本单已「{}」，库存已过账，只能由站长走红冲更正", status_label(&cur.status))
        });
    }
    let now = now_iso();
    conn.execute(
        "UPDATE processing_order SET status = 'voided', void_reason = ?2, voided_by = ?3, voided_at = ?4, updated_at = ?4
          WHERE id = ?1 AND status = 'draft'",
        params![cur.id, reason, actor.id, now],
    )
    .map_err(|e| format!("作废失败：{e}"))?;
    crate::fees::on_doc_void(conn, actor, "processing", cur.id, &cur.processing_no)?;
    audit_strict(conn, actor, "processing.void", "processing_order", &cur.processing_no, Some(&reason), None)?;
    load_detail(conn, cur.id)?.ok_or_else(|| "作废后读回加工单失败".to_string())
}

// =================================================================== 写：红冲

#[derive(Debug, Clone, Deserialize)]
pub struct ProcessingReverseInput {
    pub id: i64,
    pub request_id: String,
    pub reason: String,
}

/// 红冲已完工的加工单：原单置 `reversed`，逐条补方向相反的流水指回原行。
///
/// 硬闸在**产出冲回**：成品已被售出时按原量硬冲会把成品仓冲成负库存——那是把一笔
/// 真账演成假账，比拦下一张红冲单严重得多，所以按 仓房 × 品种 汇总核对可用量并报缺口
/// （§4.1-6，与调拨「盘盈红冲缺口报数」同族纪律）。领料回仓方向天然无风险，不拦。
pub fn reverse(conn: &Connection, actor: &AuthProfile, input: &ProcessingReverseInput) -> Result<ProcessingDetail, String> {
    let request_id = input.request_id.trim().to_string();
    if request_id.is_empty() {
        return Err("请求标识缺失，请关闭弹窗重新打开后再试".into());
    }
    let reason = input.reason.trim().to_string();
    if reason.chars().count() < REASON_MIN {
        return Err(format!("红冲原因不得少于 {REASON_MIN} 个字（这次加工为什么不算了，审计要看得懂）"));
    }
    // 幂等先于状态闸门：同标识、同单、同人、同原因取回原结果
    let prior: Option<(i64, Option<i64>, Option<String>)> = conn
        .query_row(
            "SELECT id, reversed_by, reverse_reason FROM processing_order WHERE reverse_request_id = ?1",
            params![request_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("核对请求标识失败：{e}"))?;
    if let Some((id, by, cur_reason)) = prior {
        if id != input.id {
            return Err("请求标识已用于另一张加工单的红冲，不能复用；请重新打开弹窗生成新请求".into());
        }
        if by != Some(actor.id) {
            return Err("该红冲请求由他人发起，不能冒用；请重新打开弹窗生成新请求".into());
        }
        if cur_reason.as_deref() != Some(reason.as_str()) {
            return Err("请求标识已用于本单红冲，但原因与已落账的不一致，不能复用；请重新打开弹窗生成新请求".into());
        }
        return load_detail(conn, id)?.ok_or_else(|| "读取已红冲加工单失败".to_string());
    }

    let cur = load_row(conn, input.id)?.ok_or_else(|| "加工单不存在，可能已被删除".to_string())?;
    if cur.status != "done" {
        return Err(if cur.status == "reversed" {
            "本单已红冲，不能再次红冲".into()
        } else {
            format!("本单当前为「{}」，只有已完工的加工单能红冲", status_label(&cur.status))
        });
    }

    // 产出冲回硬闸：按 仓房 × 品种 汇总原产出量，结存不够就报缺口拦下（P3 用例）
    let outputs = load_outputs(conn, cur.id)?;
    let mut need: Vec<(i64, i64, String, String, i64)> = Vec::new(); // (wh, var, wh名, var名, 合计)
    for line in &outputs {
        match need.iter_mut().find(|n| n.0 == line.warehouse_id && n.1 == line.variety_id) {
            Some(n) => n.4 += line.weight_01kg,
            None => need.push((line.warehouse_id, line.variety_id, line.warehouse_name.clone(), line.variety_name.clone(), line.weight_01kg)),
        }
    }
    for (wh, var, wh_name, var_name, sum) in &need {
        let avail = stock::available_01kg(conn, *wh, Some(*var))?;
        if avail < *sum {
            return Err(format!(
                "{wh_name} {var_name} 当前账面结存 {} 吨，不足冲回本单产出 {} 吨（缺口 {} 吨）；成品可能已售出，请先红冲相关销售单再红冲本加工单",
                ton_text(avail.max(0)),
                ton_text(*sum),
                ton_text(sum - avail)
            ));
        }
    }

    // 原始流水逐条反向补行（append-only，原行永不删改）
    struct OrigMove {
        id: i64,
        kind: String,
        from_warehouse_id: Option<i64>,
        to_warehouse_id: Option<i64>,
        variety_id: Option<i64>,
        grade: Option<String>,
        weight_01kg: i64,
    }
    let originals: Vec<OrigMove> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, kind, from_warehouse_id, to_warehouse_id, variety_id, grade, weight_01kg
                   FROM stock_movement WHERE processing_id = ?1 AND reversal_of_id IS NULL ORDER BY id",
            )
            .map_err(|e| format!("读取加工原始流水失败：{e}"))?;
        stmt.query_map(params![cur.id], |r| {
            Ok(OrigMove {
                id: r.get(0)?,
                kind: r.get(1)?,
                from_warehouse_id: r.get(2)?,
                to_warehouse_id: r.get(3)?,
                variety_id: r.get(4)?,
                grade: r.get(5)?,
                weight_01kg: r.get(6)?,
            })
        })
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取加工原始流水失败：{e}"))?
    };
    if originals.is_empty() {
        return Err("本单在库存账里缺少流水，不能红冲；请先让站长核查数据".to_string());
    }

    let now = now_iso();
    let changed = conn
        .execute(
            "UPDATE processing_order SET status = 'reversed', reverse_request_id = ?2, reverse_reason = ?3,
                    reversed_by = ?4, reversed_at = ?5, updated_at = ?5
              WHERE id = ?1 AND status = 'done'",
            params![cur.id, request_id, reason, actor.id, now],
        )
        .map_err(|e| format!("红冲失败：{e}"))?;
    if changed == 0 {
        return Err("本单刚被红冲，不能重复操作".into());
    }

    for m in &originals {
        match m.kind.as_str() {
            // 原领料 out → 红冲 in 回原料仓
            "out" => conn.execute(
                "INSERT INTO stock_movement (kind, to_warehouse_id, processing_id, variety_id, grade,
                        weight_01kg, reversal_of_id, business_date, operated_at, operator_id, remark)
                 VALUES ('in', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    m.from_warehouse_id, cur.id, m.variety_id, m.grade, m.weight_01kg, m.id,
                    today(), now, actor.id,
                    format!("红冲加工单 {}：领料回仓", cur.processing_no),
                ],
            ),
            // 原产出 in → 红冲 out 从成品仓冲回
            "in" => conn.execute(
                "INSERT INTO stock_movement (kind, from_warehouse_id, processing_id, variety_id, grade,
                        weight_01kg, reversal_of_id, business_date, operated_at, operator_id, remark)
                 VALUES ('out', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    m.to_warehouse_id, cur.id, m.variety_id, m.grade, m.weight_01kg, m.id,
                    today(), now, actor.id,
                    format!("红冲加工单 {}：产出冲回", cur.processing_no),
                ],
            ),
            other => {
                return Err(format!(
                    "原始{}流水 #{} 方向不在加工记账值域（in/out），不能红冲；请先让站长核查数据",
                    other, m.id
                ))
            }
        }
        .map_err(|e| format!("写加工红冲流水失败：{e}"))?;
    }

    audit_strict(
        conn,
        actor,
        "processing.reverse",
        "processing_order",
        &cur.processing_no,
        Some(&format!(
            "红冲加工单 {}：投入 {} 吨回原料仓、产出 {} 吨冲回；原因：{reason}",
            cur.processing_no,
            ton_text(cur.total_input_01kg),
            ton_text(cur.total_output_01kg),
        )),
        None,
    )?;
    load_detail(conn, cur.id)?.ok_or_else(|| "红冲后读回加工单失败".to_string())
}

// ==================================================================== Tauri 命令

#[tauri::command]
pub async fn processing_list(app: AppHandle, input: ProcessingFilters) -> Result<ProcessingPage, String> {
    read_only(&app, move |conn| list(conn, &input), "加工单读取").await
}

#[tauri::command]
pub async fn processing_detail(app: AppHandle, id: i64) -> Result<Option<ProcessingDetail>, String> {
    read_only(&app, move |conn| load_detail(conn, id), "加工单详情读取").await
}

#[tauri::command]
pub async fn processing_save(app: AppHandle, input: ProcessingSaveInput) -> Result<ProcessingDetail, String> {
    write_tx(&app, move |conn, actor| save(conn, actor, &input), "processing.manage", "保存加工单").await
}

#[tauri::command]
pub async fn processing_confirm(app: AppHandle, input: ProcessingConfirmInput) -> Result<ProcessingDetail, String> {
    write_tx(&app, move |conn, actor| confirm(conn, actor, &input), "processing.manage", "加工完工过账").await
}

#[tauri::command]
pub async fn processing_void(app: AppHandle, input: ProcessingVoidInput) -> Result<ProcessingDetail, String> {
    write_tx(&app, move |conn, actor| void(conn, actor, &input), "processing.manage", "作废加工单").await
}

#[tauri::command]
pub async fn processing_reverse(app: AppHandle, input: ProcessingReverseInput) -> Result<ProcessingDetail, String> {
    write_tx(&app, move |conn, actor| reverse(conn, actor, &input), "processing.reverse", "红冲加工单").await
}
