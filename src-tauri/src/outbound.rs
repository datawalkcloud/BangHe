//! 粮食出库单（02 §M11、03 §9.27、§4.3 不变式 9）
//!
//! 与收购链（[`crate::orders`]）**平行且独立**的一条单据链：出库没有化验环节、
//! 没有一次/二次称重的强制顺序，最短路径就是「制单 → 完成出库」，所以另起一表、
//! 另起一条四态状态机（`draft → done`，加 `voided` / `reversed` 两个终态）。
//! 把磅单那 13 态套过来，等于把已经稳定的收粮主流程拖进回归面。
//!
//! 两档性质共用一张表：`sale` 销售出库（有领出方与单价、出仓即挂货款）、
//! `record` 登记出库（领用/自用/损耗，粮出仓但不产生钱）。差别只在要不要计价。
//!
//! ## 波 2：出库也能过地磅（迁移 0029）
//!
//!  [`capture`] 是出库侧的称重入口，与磅单的 `orders::capture` 共用同一张轨迹表
//! （`weigh_record`，靠 `doc_kind` 分家），换来的是同一件东西：**这个重量怎么来的**说得清。
//!  哪台磅、原始帧、谁在什么时候按的、复称过几次、当前采用的是哪一次——手敲的那一条路
//!  照样留着（`source='manual'`），但它从此是一条**标了来源**的路，不是唯一的路。
//!
//!  与磅单侧刻意不同的三处，都是出库本身的形状，不是偷懒：
//!  - **没有价闸**（02 §F1.4 是收粮「先谈价后卸货」的规矩）：出库单价随时可改，
//!    完成出库那一刻才复算货款，没有「先定价才能上磅」这回事。
//!  - **没有皮重容差**：`party.last_tare_01kg` 是**售粮人**反复来送粮攒下的历史皮，
//!    出库的领出方（班组、食堂、下游买家）没有这份历史，硬套只会凭空气出一句警示。
//!  - **不推进状态机**：出库链只有 `draft → done`，称重是草稿期的一次填数动作，
//!    过一次磅不产生"该结算了"这种下一步（那是波 3 收款的事）。
//!
//! ## 本期（波 1）的边界
//!
//!  - **净重有两条来源**：手填（`weight_source='manual'`）与过地磅（`'scale'`，毛−皮）。
//!    `weight_source` 从建表第一天就落，因为「这个重量是人敲的还是秤取的」是迎检必查项，
//!    事后补等于编。两条路共用同一格净重，但**同一张单上只有一份真相**：称过磅的单，
//!    改重量走 [`capture`]（支持复称、支持手录），不走制单表单那格（见那里的短句）。
//!  - **不做收款**：销售出库出仓即置 `payment_status='unpaid'`，核销与收款登记是波 3。
//!    本期货款只算不收。
//!  - **不做转仓/损耗核算**：`stock_movement.kind` 那几个值保留，但不给录入口。
//!
//! ## 库存账这一腿
//!
//! 完成出库 = 单据状态推进 + `stock_movement` 一条 `out` 流水 + 超库存警示，**同一事务**。
//! 红冲 = 原单置 `reversed` + 补一条对称 `in` 流水（`reversal_of_id` 指回被冲那条），
//! 原流水永不删改。入库侧的对称逻辑在 [`crate::stock`]。
//!
//! ## 超库存不拦车
//!
//! 账面结存不够时**照常出库**，服务端把算给你看的那句话存进 `stock_warning`
//! （屏显醒目条 + 时间轴 + 票面留痕）。理由与皮重容差同一套：现场「账上没货但真出了」
//! 是常态（磅房先出、单据晚录、结存只认已结算量），硬拦只会把人逼去改数字凑闸门，
//! 那样得来的账比超库存危险得多。

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::auth::AuthProfile;
use crate::orders::{audit, next_no, read_only, resolve_destination, write_tx};
use crate::stock;

/// 出库作业权限点：值仓是主经办，站长兜底，磅员/登记员现场代做（出厂默认授予见 0058）。
/// 作废/红冲走各自的权限点 `outbound.void` / `outbound.reverse`：更正别人的账要更重的授权。
/// 读不设岗。

/// 红冲/作废原因最短字数，与磅单作废同源（迎检要看得懂为什么冲）。
const REASON_MIN: usize = 6;

fn now_iso() -> String {
    crate::db::migrate::now_iso()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

/// 03 §3.1 规则 3 的唯一同构（与 `orders::amount_fen` 同一算法）：
/// 0.1kg × 分/吨 ÷ 10000 = 分，四舍五入只在最终金额处发生。
fn amount_fen(weight_01kg: i64, price_fen_per_ton: i64) -> i64 {
    let n = weight_01kg as i128 * price_fen_per_ton as i128;
    ((n + 5000) / 10000) as i64
}

// ----------------------------------------------------------------------- 输出结构
// 与 src/mock/types.ts 逐字对齐；沿用本仓既定 snake_case 直传约定。

#[derive(Debug, Clone, Serialize)]
pub struct OutboundOrder {
    pub id: i64,
    pub order_no: String,
    pub business_date: String,
    /// `sale` | `record`
    pub kind: String,
    /// `draft` | `done` | `voided` | `reversed`
    pub status: String,
    pub party_id: Option<i64>,
    pub party_name: Option<String>,
    /// 非档案领出方（部门/用途对象），自由文本，登记出库可只填这一栏
    pub counterparty_label: Option<String>,
    pub variety_id: Option<i64>,
    pub variety_name: Option<String>,
    pub grade: Option<String>,
    pub warehouse_id: i64,
    pub warehouse_name: String,
    pub slot_id: Option<i64>,
    pub slot_label: Option<String>,
    pub vehicle_no: Option<String>,
    pub net_weight_01kg: Option<i64>,
    /// `scale` | `manual`——[`capture`] 按「当前采用的那一捕是不是手录」写；没上过磅的单恒 manual（制单表单那一条路）
    pub weight_source: String,
    pub price_fen_per_ton: Option<i64>,
    pub goods_amount_fen: Option<i64>,
    pub payment_status: String,
    /// 超库存出库时服务端复算后自动写入的那句警示；NULL＝账面够用
    pub stock_warning: Option<String>,
    pub void_reason: Option<String>,
    pub remark: Option<String>,
    pub created_at: String,
    pub created_by: i64,
    pub created_name: String,
    pub completed_at: Option<String>,
    pub completed_by: Option<i64>,
    pub completed_name: Option<String>,
    /// 本单最后一次被改动的时间。作废没有专门的"作废时间"列（不为此加迁移），
    /// 但作废一定会写 `updated_at`，详情时间轴就取它——比不显示时间诚实，
    /// 也比拿 `created_at` 凑数诚实。
    pub updated_at: Option<String>,
    /// 毛重 / 皮重（0.1kg，当前采用值，与 §9.11 磅单同名同单位）。
    ///
    /// 挂在结构体**末尾**是刻意的：[`OUT_SELECT`] 的列与 [`map_row`] 的 `r.get(下标)` 按位置
    /// 对齐，中间插两列要重排后面 15 个下标，而错一个下标照样编译通过、类型相近的列
    /// （`Option<String>` 与 `Option<String>`）连 panic 都不会有——只会安静地读出错位的数。
    /// 追加在尾，已有下标一个不动。
    pub gross_weight_01kg: Option<i64>,
    pub tare_weight_01kg: Option<i64>,
    /// 司机名（0035，选填）：出库现场车来车走，管"车是谁开的"，与 vehicle_no 一起选填。
    /// 与毛/皮两列同一条纪律：追加在尾，[`OUT_SELECT`] 已有下标一个不动。
    pub driver_name: Option<String>,
    /// 计价模式（0066）：`weight` 称重（净重×元/吨，存量行与登记出库都落这一档）
    /// | `piece` 按件（件数×元/件，净重由 件数 × 每件折算重量 折算进库存账）。
    /// 追加在尾，[`OUT_SELECT`] 已有下标一个不动。
    pub sale_mode: String,
    /// 按件销售：件数（件）。称重档恒 NULL
    pub piece_count: Option<i64>,
    /// 按件销售：单价（分/件）。称重档恒 NULL
    pub price_fen_per_piece: Option<i64>,
    /// 按件销售：每件折算净重（0.1kg）——库存账按 件数 × 它 扣吨，一列都不多
    pub piece_weight_01kg: Option<i64>,
    /// 按袋计量（0067）：所选袋型 id；非按袋档恒 NULL。服务端按它取固定单袋重量写进
    /// `piece_weight_01kg`，袋数仍记 `piece_count`（与按件同构，库存账不分叉）。
    /// 追加在尾，[`OUT_SELECT`] 已有下标一个不动。
    pub bag_type_id: Option<i64>,
    /// 袋型名称快照（0067）：保存当时选中的袋型名，之后改名/停用不动历史票面
    pub bag_type_name: Option<String>,
    /// 人工费用合计（分）：fee_record 中该单已登记费用 amount_fen 之和（0064 费用引擎按 outbound+doc_id 汇总；
    /// 未结算行金额为 0，完成出库时按最终净重落定）。只读派生字段，不落 outbound_order 列；列表列与 CSV 导出都吃它。
    pub fee_total_fen: i64,
    /// 人工费用明细文本，与入站侧同口径（金额落定 项目 金额元（对象·承担方）；未结算 项目（对象·待结算））
    pub fee_detail: String,
    /// 本单每条人工费用记录的结构化摘要（0064）。与 `fee_detail` 同源，供打印模板按
    /// `fee:<费用项目 id>:amount|provider` 取「某一个费用项目」及其收款对象（工人）。
    /// 不在 `OUT_SELECT` 里：`map_row` 给空，只有详情（`detail`）挂载。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fee_lines: Vec<crate::fees::FeeLine>,
}

/// 详情页带的东西：这张单在库存账上留下的流水（出库那条 + 红冲补的对称入库那条），
/// 以及它的称重轨迹（0029 起两条单据链共用 `weigh_record`，按 `doc_kind` 只取本单那几条）。
#[derive(Debug, Clone, Serialize)]
pub struct OutboundDetail {
    #[serde(flatten)]
    pub order: OutboundOrder,
    pub movements: Vec<stock::MovementRow>,
    /// 空数组＝这一单没上过磅（纯手填净重），不是"读不到"。界面对这两种要分开说。
    pub records: Vec<crate::orders::WeighRecord>,
    /// 过磅抓拍墙（与磅单侧 `orders::build_capture_wall` 同一判据：`attachment` 按
    /// `biz_type='scale_capture'` 挂在各条称重轨迹上）。空数组＝没有已被采纳的轨迹挂图。
    pub photos: Vec<crate::orders::CapturePhoto>,
    /// 这张出库单打过的票（F11.7）。详情页据此显示「已打 N 张」并决定下一次算不算补打。
    ///
    /// 取 `outbound_order` + `outbound_voucher` 两种票的留痕（2026-11-25 合一：现场只印出库磅单，
    /// 从前那张码单就是同一张单的前一次出纸），但**按号 + 票种两个条件查而不是只按号**：
    /// 号面上没有票种字母（0026），同站同月的磅单与出库单会撞成同一串数字，
    /// 混了就等于把别人的打印次数记到这张单头上。
    pub prints: Vec<crate::orders::PrintLog>,
}

const OUT_SELECT: &str = "SELECT o.id, o.order_no, o.business_date, o.kind, o.status,
       o.party_id, p.name, o.counterparty_label,
       o.variety_id, v.name, o.grade,
       o.warehouse_id, w.name, o.slot_id, COALESCE(s.label, s.code),
       o.vehicle_no, o.net_weight_01kg, o.weight_source,
       o.price_fen_per_ton, o.goods_amount_fen, o.payment_status,
       o.stock_warning, o.void_reason, o.remark,
       o.created_at, o.created_by, COALESCE(cu.display_name, '—'),
       o.completed_at, o.completed_by, COALESCE(bu.display_name, '—'), o.updated_at,
        o.gross_weight_01kg, o.tare_weight_01kg, o.driver_name,
         o.sale_mode, o.piece_count, o.price_fen_per_piece, o.piece_weight_01kg,
         o.bag_type_id, o.bag_type_name,
          -- 未结算行按净重×单价给预估（出库一律按净重计费；按次计费单价即金额），与 fees::doc_lines 同口径
          COALESCE((SELECT SUM(CASE
                     WHEN fr.amount_fen > 0 THEN fr.amount_fen
                     WHEN fr.rate_fen IS NULL THEN 0
                     WHEN fr.weight_basis IS NULL THEN fr.rate_fen
                     WHEN COALESCE(o.net_weight_01kg, 0) <= 0 THEN 0
                     ELSE (o.net_weight_01kg * fr.rate_fen + 5000) / 10000
                   END) FROM fee_record fr
                     WHERE fr.doc_kind = 'outbound' AND fr.doc_id = o.id AND fr.status = 'recorded'), 0),
          COALESCE((SELECT group_concat(x.s, '；') FROM (
              SELECT fr.fee_item_name ||
                     CASE WHEN fr.amount_fen > 0
                          THEN ' ' || printf('%.2f', fr.amount_fen / 100.0) || '元（' ||
                               COALESCE(NULLIF(fr.provider_name, ''), '未指定对象') || '·' ||
                               CASE WHEN fr.payer = 'counterparty' THEN '对方承担' ELSE '粮站承担' END || '）'
                          WHEN fr.rate_fen IS NOT NULL
                           AND (fr.weight_basis IS NULL OR COALESCE(o.net_weight_01kg, 0) > 0)
                          THEN ' ' || printf('%.2f',
                                 (CASE WHEN fr.weight_basis IS NULL THEN fr.rate_fen
                                       ELSE (o.net_weight_01kg * fr.rate_fen + 5000) / 10000 END) / 100.0) || '元（' ||
                               COALESCE(NULLIF(fr.provider_name, ''), '未指定对象') || '·' ||
                               CASE WHEN fr.payer = 'counterparty' THEN '对方承担' ELSE '粮站承担' END || '·预估）'
                          ELSE '（' || COALESCE(NULLIF(fr.provider_name, ''), '未选对象') || '·待结算）' END AS s
                FROM fee_record fr
               WHERE fr.doc_kind = 'outbound' AND fr.doc_id = o.id
                 AND fr.status = 'recorded'
               ORDER BY fr.id
          ) x), '')
   FROM outbound_order o
  LEFT JOIN party p ON p.id = o.party_id
  LEFT JOIN grain_variety v ON v.id = o.variety_id
  LEFT JOIN warehouse w ON w.id = o.warehouse_id
  LEFT JOIN storage_slot s ON s.id = o.slot_id
  LEFT JOIN user_account cu ON cu.id = o.created_by
  LEFT JOIN user_account bu ON bu.id = o.completed_by";

fn map_row(r: &rusqlite::Row) -> rusqlite::Result<OutboundOrder> {
    Ok(OutboundOrder {
        id: r.get(0)?,
        order_no: r.get(1)?,
        business_date: r.get(2)?,
        kind: r.get(3)?,
        status: r.get(4)?,
        party_id: r.get(5)?,
        party_name: r.get(6)?,
        counterparty_label: r.get(7)?,
        variety_id: r.get(8)?,
        variety_name: r.get(9)?,
        grade: r.get(10)?,
        warehouse_id: r.get(11)?,
        warehouse_name: r.get(12)?,
        slot_id: r.get(13)?,
        slot_label: r.get(14)?,
        vehicle_no: r.get(15)?,
        net_weight_01kg: r.get(16)?,
        weight_source: r.get(17)?,
        price_fen_per_ton: r.get(18)?,
        goods_amount_fen: r.get(19)?,
        payment_status: r.get(20)?,
        stock_warning: r.get(21)?,
        void_reason: r.get(22)?,
        remark: r.get(23)?,
        created_at: r.get(24)?,
        created_by: r.get(25)?,
        created_name: r.get(26)?,
        completed_at: r.get(27)?,
        completed_by: r.get(28)?,
        completed_name: r.get(29)?,
        updated_at: r.get(30)?,
        gross_weight_01kg: r.get(31)?,
        tare_weight_01kg: r.get(32)?,
        driver_name: r.get(33)?,
        sale_mode: r.get(34)?,
        piece_count: r.get(35)?,
        price_fen_per_piece: r.get(36)?,
        piece_weight_01kg: r.get(37)?,
        bag_type_id: r.get(38)?,
        bag_type_name: r.get(39)?,
        fee_total_fen: r.get(40)?,
        fee_detail: r.get(41)?,
        fee_lines: Vec::new(),
    })
}

fn load_order(conn: &Connection, order_no: &str) -> Result<Option<OutboundOrder>, String> {
    conn.query_row(&format!("{OUT_SELECT} WHERE o.order_no = ?1"), params![order_no], map_row)
        .optional()
        .map_err(|e| format!("读取出库单失败：{e}"))
}

// ---------------------------------------------------------------------- 入参与校验

#[derive(Debug, Deserialize)]
pub struct OutboundSaveInput {
    /// 空＝新建；带单号＝改草稿
    #[serde(default)]
    pub order_no: Option<String>,
    /// `sale` | `record`
    pub kind: String,
    #[serde(default)]
    pub business_date: Option<String>,
    #[serde(default)]
    pub party_id: Option<i64>,
    #[serde(default)]
    pub counterparty_label: Option<String>,
    #[serde(default)]
    pub variety_id: Option<i64>,
    #[serde(default)]
    pub grade: Option<String>,
    pub warehouse_id: i64,
    #[serde(default)]
    pub slot_id: Option<i64>,
    #[serde(default)]
    pub vehicle_no: Option<String>,
    /// 司机名（0035，选填）：现场没有司机信息时留空照常出库
    #[serde(default)]
    pub driver_name: Option<String>,
    #[serde(default)]
    pub net_weight_01kg: Option<i64>,
    #[serde(default)]
    pub price_fen_per_ton: Option<i64>,
    /// 计价模式（0066）：`weight`（缺省，存量语义不变）| `piece`。仅销售单支持按件
    #[serde(default)]
    pub sale_mode: Option<String>,
    /// 按件销售：件数（件）
    #[serde(default)]
    pub piece_count: Option<i64>,
    /// 按件销售：单价（分/件）
    #[serde(default)]
    pub price_fen_per_piece: Option<i64>,
    /// 按件销售：每件折算净重（0.1kg）
    #[serde(default)]
    pub piece_weight_01kg: Option<i64>,
    /// 按袋计量（0067）：所选袋型 id。仅 `sale_mode='piece'` 时允许；
    /// 单袋固定重量与袋型名由服务端按本表取，不信前端传来的重量/名字
    #[serde(default)]
    pub bag_type_id: Option<i64>,
    #[serde(default)]
    pub remark: Option<String>,
    /// 制单时对各「建单必填」费用项目的选择（仅新建/改草稿时生效；
    /// 启用且适用的费用项目随建单同事务落记录）
    #[serde(default)]
    pub fees: Option<Vec<crate::fees::FeeCreateAssignment>>,
    /// 操作人以会话为准，此字段只为与 mock 签名对齐而存在
    #[serde(default)]
    #[allow(dead_code)]
    pub operator_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct OutboundCloseInput {
    pub order_no: String,
    /// 作废/红冲原因，≥ [`REASON_MIN`] 字
    pub reason: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub operator_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct OutboundCompleteInput {
    pub order_no: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub operator_id: Option<i64>,
}

fn clean(s: &Option<String>) -> Option<String> {
    s.as_deref().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string)
}

/// 制单/改单共同的校验与归一。`save` 据此整行落库，字段集与 [`Validated`] 一一对应。
///
/// 这里刻意**不**判「库存够不够」：草稿阶段数量还可能改，而且每改一次就查一次结存，
/// 会把「账面暂时不够」变成开不出单。超库存只在完成出库那一刻判一次、警示一次。
#[derive(Debug)]
struct Validated {
    warehouse_id: i64,
    slot_id: Option<i64>,
    grade: Option<String>,
    /// 落库净重：称重档取手填值（草稿可为空），按件档必为 件数 × 每件折算重量
    net_weight_01kg: Option<i64>,
    /// 落库单价：称重档为元/吨，按件档恒空（件价在 [`Validated::price_fen_per_piece`]）
    price_fen_per_ton: Option<i64>,
    goods_amount_fen: Option<i64>,
    /// `weight` | `piece`——值域与落库口径已在下面判齐
    sale_mode: &'static str,
    piece_count: Option<i64>,
    price_fen_per_piece: Option<i64>,
    piece_weight_01kg: Option<i64>,
    /// 按袋计量（0067）：所选袋型与名称快照；非按袋档恒 None
    bag_type_id: Option<i64>,
    bag_type_name: Option<String>,
}

/// 乘积用 i128 复核再收回 i64：件数与件价都是前端传来的 i64，
/// 直接相乘溢出会静默绕回负数，负货款进账比报错难看得多。
fn mul_i64(a: i64, b: i64, what: &str) -> Result<i64, String> {
    let n = a as i128 * b as i128;
    if n > i64::MAX as i128 || n < i64::MIN as i128 {
        return Err(format!("{what}超出可记账范围，请核对件数与每件重量是否填错"));
    }
    Ok(n as i64)
}

fn validate_save(conn: &Connection, i: &OutboundSaveInput) -> Result<Validated, String> {
    if !["sale", "record"].contains(&i.kind.as_str()) {
        return Err(format!(
            "单据类型「{}」不在值域内（sale 销售单 / record 登记出库单）",
            i.kind
        ));
    }
    let dest = resolve_destination(conn, Some(i.warehouse_id), i.slot_id)?;
    let warehouse_id = dest
        .warehouse_id
        .ok_or_else(|| "必须指定出仓仓房：粮从哪个仓出去，账就要从哪个仓扣".to_string())?;

    match i.variety_id {
        None => {
            return Err("必须指定品种：库存按 仓房 × 品种 记账，品种空的出库单结存对不上".into());
        }
        Some(vid) => {
            let ok: Option<String> = conn
                .query_row(
                    "SELECT name FROM grain_variety WHERE id = ?1 AND deleted_at IS NULL AND is_active = 1",
                    params![vid],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("检查品种失败：{e}"))?;
            if ok.is_none() {
                return Err("所选品种不存在或已停用，请改选在用品种".into());
            }
        }
    }
    let grade = clean(&i.grade);
    // 等级按品种字典校验（§9.29）：出库的 variety_id 上面已强制非空，故必走字典。
    if let Some(g) = grade.as_deref() {
        if let Some(names) = crate::masters::grade_names_for(conn, i.variety_id)? {
            if !names.iter().any(|n| n == g) {
                return Err(format!("等级「{g}」不属于该品种（当前可选：{}）", names.join(" / ")));
            }
        }
    }

    // ── 计量/计价模式（0066 按件；0067 扩展袋型与登记出库）──────────────
    // 空缺省＝weight：老前端不带这个字段，语义一字不变。
    // piece 一档现在对销售与登记出库都开放：销售可 按件[袋]价 或 按公斤计价（二选一），
    // 登记出库只按 件数（袋数） × 单件（袋）重量 折净重扣库存，不收任何价。
    let sale_mode: &'static str = match clean(&i.sale_mode).as_deref() {
        None | Some("weight") => "weight",
        Some("piece") => "piece",
        Some(other) => return Err(format!("计量方式「{other}」不在值域内（weight 称重 / piece 按件按袋）")),
    };
    let piece_filled = i.piece_count.is_some()
        || i.price_fen_per_piece.is_some()
        || i.piece_weight_01kg.is_some()
        || i.bag_type_id.is_some();
    if sale_mode == "weight" && piece_filled {
        return Err("称重计量不按件/按袋，件数（袋数）、袋型与件价请留空；要按件/按袋请在「计量方式」里选按件/按袋".into());
    }

    // 袋型（0067）：选了就从字典取固定单袋重量与名称快照，前端传的 `piece_weight_01kg`
    // 不作数——固定规格的袋子若能被前端改成任意重量，就不是固定规格了。
    let (bag_type_id, bag_type_name, bag_weight_01kg) = match i.bag_type_id {
        None => (None, None, None),
        Some(id) => {
            let row: Option<(String, i64)> = conn
                .query_row(
                    "SELECT name, weight_01kg FROM bag_type WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| format!("读取袋型失败：{e}"))?;
            let (name, w) = row
                .ok_or_else(|| "所选袋型不存在，请到「基础档案 › 袋型」新增或改选".to_string())?;
            (Some(id), Some(name), Some(w))
        }
    };

    let (piece_count, price_fen_per_piece, piece_weight_01kg, price_fen_per_ton) = if sale_mode == "piece" {
        let n = i
            .piece_count
            .ok_or_else(|| "按件/按袋出库必须填写件数（袋数）；拿不准多少件就走称重档过磅".to_string())?;
        if n <= 0 {
            return Err("件数（袋数）必须大于 0；一件（袋）没出就不要开单".into());
        }
        let pw = match bag_weight_01kg {
            Some(w) => w,
            None => {
                let pw = i.piece_weight_01kg.ok_or_else(|| {
                    "按件/按袋出库必须填写每件（每袋）折算重量：库存账按 0.1kg 扣，没有折算重量就对不上账"
                        .to_string()
                })?;
                if pw <= 0 {
                    return Err("每件（每袋）折算重量必须大于 0；照包装标注或抽样称量的数填".into());
                }
                pw
            }
        };
        if i.kind == "sale" {
            match (i.price_fen_per_piece, i.price_fen_per_ton) {
                (Some(pp), None) => {
                    if pp <= 0 {
                        return Err("件价（元/件、元/袋）必须大于 0；不收钱的出库请将单据类型改为登记出库单".into());
                    }
                    (Some(n), Some(pp), Some(pw), None)
                }
                (None, Some(pt)) => {
                    if pt <= 0 {
                        return Err("单价必须大于 0；不收钱的出库请将单据类型改为登记出库单并清空单价".into());
                    }
                    (Some(n), None, Some(pw), Some(pt))
                }
                (Some(_), Some(_)) => {
                    return Err("按件/按袋销售只能选一种计价方式：按件（元/件、元/袋）或按公斤，请清空另一格".into());
                }
                (None, None) => {
                    return Err("按件/按袋销售必须填写单价（按件/袋 或 按公斤），否则货款算不出来".into());
                }
            }
        } else {
            if i.price_fen_per_piece.is_some() || i.price_fen_per_ton.is_some() {
                return Err("登记出库不计价，单价请留空；如需计价，请将单据类型改为销售单".into());
            }
            (Some(n), None, Some(pw), None)
        }
    } else {
        (None, None, None, i.price_fen_per_ton)
    };

    match i.kind.as_str() {
        "sale" => {
            let pid = i
                .party_id
                .ok_or_else(|| "销售单必须选择客户档案，以便登记应收货款".to_string())?;
            let party: Option<(String, String)> = conn
                .query_row(
                    "SELECT name, status FROM party WHERE id = ?1 AND deleted_at IS NULL",
                    params![pid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| format!("检查领出方失败：{e}"))?;
            let (name, status) = party.ok_or_else(|| "客户档案不存在，请先新建客户档案".to_string())?;
            if status != "active" {
                return Err(format!("客户「{name}」档案已停用，不能开新销售单；确需出货请先启用该档案"));
            }
        }
        // 登记出库不计价。宁可当场拒绝，也不悄悄把用户填的单价丢掉——
        // 「我明明填了 2600 怎么没了」是查都查不出来的那种坑。
        _ => {
            if i.price_fen_per_ton.is_some() {
                return Err("登记出库不计价，单价请留空；如需计价，请将单据类型改为销售单".into());
            }
            if let Some(pid) = i.party_id {
                let known: Option<i64> = conn
                    .query_row(
                        "SELECT id FROM party WHERE id = ?1 AND deleted_at IS NULL",
                        params![pid],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("检查领出方失败：{e}"))?;
                if known.is_none() {
                    return Err("领出方档案不存在；不记账的出库可以直接填「领用方」那一栏".into());
                }
            }
        }
    }

    if let Some(pp) = i.price_fen_per_ton {
        if pp <= 0 {
            return Err("单价必须大于 0；不收钱的出库请将单据类型改为登记出库单并清空单价".into());
        }
    }

    // 落库净重与货款。按件/按袋档的净重由服务端现算，**不信任前端折好的数**——
    // 前端算错或传了别的值，库存账就扣在别人的数上。选了袋型则单袋重量也以字典为准。
    let (net_weight_01kg, goods_amount_fen) = if sale_mode == "piece" {
        let n = piece_count.unwrap();
        let pw = piece_weight_01kg.unwrap();
        let w = mul_i64(n, pw, "折算净重")?;
        if w <= 0 {
            return Err("出库净重必须大于 0；这一车什么都没出就直接作废本单".into());
        }
        let g = if i.kind == "sale" {
            Some(match (price_fen_per_piece, price_fen_per_ton) {
                (Some(pp), None) => mul_i64(n, pp, "货款")?,
                (None, Some(pt)) => amount_fen(w, pt),
                _ => unreachable!("按件/按袋档在上面已保证价格二选一"),
            })
        } else {
            None
        };
        (Some(w), g)
    } else {
        if let Some(w) = i.net_weight_01kg {
            if w <= 0 {
                return Err("出库净重必须大于 0；这一车什么都没出就直接作废本单".into());
            }
        }
        let g = match (i.net_weight_01kg, price_fen_per_ton) {
            (Some(w), Some(pp)) if i.kind == "sale" => Some(amount_fen(w, pp)),
            _ => None,
        };
        (i.net_weight_01kg, g)
    };

    Ok(Validated {
        warehouse_id,
        slot_id: dest.slot_id,
        grade,
        net_weight_01kg,
        price_fen_per_ton,
        goods_amount_fen,
        sale_mode,
        piece_count,
        price_fen_per_piece,
        piece_weight_01kg,
        bag_type_id,
        bag_type_name,
    })
}

// ------------------------------------------------------------------------- 写：制单/改单

/// 新建（无 `order_no`）或修改（带 `order_no`）一张草稿出库单。
///
/// 只有草稿能改：完成后单据就是库存账的凭据，要改只能走红冲再来一张。
/// 取号 CK 与插入同事务（§3.5），断电不重号；作废号占位不复用。
pub fn save(conn: &Connection, actor: &AuthProfile, input: OutboundSaveInput) -> Result<OutboundOrder, String> {
    let v = validate_save(conn, &input)?;
    let business_date = clean(&input.business_date).unwrap_or_else(today);
    // 结算/交班都按业务日归集，跨日补录不能把单据塞进未来
    if business_date > today() {
        return Err(format!("业务日期 {} 晚于今天，不能往未来记账", business_date));
    }
    let now = now_iso();

    match input.order_no.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => {
            // 人工费用「建单必填」：新建出库单前先校验适用出库的费用项目选择
            crate::fees::check_create_assignments(conn, "outbound", input.fees.as_deref())?;
            let order_no = next_no(conn, "CK")?;
            conn.execute(
                "INSERT INTO outbound_order (order_no, station_id, business_date, kind, status,
                        party_id, counterparty_label, variety_id, grade, warehouse_id, slot_id,
                        vehicle_no, driver_name, net_weight_01kg, weight_source, price_fen_per_ton, goods_amount_fen,
                        sale_mode, piece_count, price_fen_per_piece, piece_weight_01kg,
                        bag_type_id, bag_type_name,
                        payment_status, remark, created_at, created_by)
                 VALUES (?1, (SELECT id FROM station WHERE is_active = 1 ORDER BY id LIMIT 1),
                        ?2, ?3, 'draft', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'manual', ?13, ?14,
                        ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)",
                params![
                    order_no, business_date, input.kind,
                    input.party_id, clean(&input.counterparty_label), input.variety_id, v.grade,
                    v.warehouse_id, v.slot_id, clean(&input.vehicle_no), clean(&input.driver_name),
                    v.net_weight_01kg,
                    v.price_fen_per_ton, v.goods_amount_fen,
                    v.sale_mode, v.piece_count, v.price_fen_per_piece, v.piece_weight_01kg,
                    v.bag_type_id, v.bag_type_name,
                    // 草稿期一律 not_required：销售出库「成为一笔应收」这个动作发生在
                    // 完成出库那一刻（见 [`complete`]）。提前落 unpaid，会让一张还没出仓的
                    // 草稿凭空出现在挂账口径里。
                    "not_required",
                    clean(&input.remark), now, actor.id,
                ],
            )
            .map_err(|e| format!("建出库单失败：{e}"))?;
            let new_id: i64 = conn
                .query_row("SELECT id FROM outbound_order WHERE order_no = ?1", params![order_no], |r| r.get(0))
                .map_err(|e| format!("读取新出库单失败：{e}"))?;
            crate::fees::on_outbound_created(
                conn, actor, new_id, &order_no, &business_date, input.variety_id, input.fees.as_deref(), true,
            )?;
            audit(conn, actor, "outbound.create", "outbound_order", &order_no, None, None);
            load_order(conn, &order_no)?.ok_or_else(|| "建单后读回出库单失败".to_string())
        }
        Some(order_no) => {
            let cur = load_order(conn, &order_no)?.ok_or_else(|| "单据不存在，可能已被删除".to_string())?;
            if cur.status != "draft" {
                return Err(format!(
                    "本单已「{}」，不能再改；要更正请走红冲后另开一张",
                    status_label(&cur.status)
                ));
            }
            // **上过磅的单，净重不再接受手改**（0029）。理由不是"管住值仓的手"，而是这一格
            // 从此有了第二个写入口：捕获路径按 毛 − 皮 算它，表单这一格按人敲的数字写它。
            // 两边都能写 = 一张单上两份真相，而且秤取那份会被静默洗成手填、`weight_source`
            // 还留着"地磅"——那是迎检查出来最难看的一种不一致。
            // 手边没秤、仪表坏了、数字确实敲错了，走详情页称重区的「手录」那一条：
            // 它照样能改这个数，只是改完来源就标成手录，轨迹里也留得下这一捕。
            // 按件单不走地磅（[`capture`] 会拒），净重跟着件数走，这里照原值比对同样成立。
            if (cur.gross_weight_01kg.is_some() || cur.tare_weight_01kg.is_some())
                && input.net_weight_01kg != cur.net_weight_01kg
            {
                return Err(
                    "本单已过地磅，净重由毛重减皮重得出；要改重量请在详情页「地磅称重」里重新捕获（仪表离线可选手录）"
                        .into(),
                );
            }
            conn.execute(
                "UPDATE outbound_order SET business_date = ?2, kind = ?3, party_id = ?4,
                        counterparty_label = ?5, variety_id = ?6, grade = ?7, warehouse_id = ?8,
                        slot_id = ?9, vehicle_no = ?10, driver_name = ?11, net_weight_01kg = ?12,
                        price_fen_per_ton = ?13, goods_amount_fen = ?14,
                        sale_mode = ?15, piece_count = ?16, price_fen_per_piece = ?17, piece_weight_01kg = ?18,
                        bag_type_id = ?19, bag_type_name = ?20,
                        remark = ?21, updated_at = ?22, updated_by = ?23
                  WHERE order_no = ?1",
                params![
                    order_no, business_date, input.kind, input.party_id,
                    clean(&input.counterparty_label), input.variety_id, v.grade, v.warehouse_id, v.slot_id,
                    clean(&input.vehicle_no), clean(&input.driver_name), v.net_weight_01kg,
                    v.price_fen_per_ton, v.goods_amount_fen,
                    v.sale_mode, v.piece_count, v.price_fen_per_piece, v.piece_weight_01kg,
                    v.bag_type_id, v.bag_type_name,
                    clean(&input.remark), now, actor.id,
                ],
            )
            .map_err(|e| format!("修改出库单失败：{e}"))?;
            if input.variety_id != cur.variety_id {
                crate::fees::on_doc_variety_changed(conn, actor, "outbound", cur.id, &order_no)?;
            }
            if input.fees.is_some() {
                crate::fees::on_outbound_created(
                    conn, actor, cur.id, &order_no, &business_date, input.variety_id, input.fees.as_deref(), false,
                )?;
            }
            audit(
                conn,
                actor,
                "outbound.update",
                "outbound_order",
                &order_no,
                Some(&format!("改前 {} {}kg", cur.warehouse_name, cur.net_weight_01kg.unwrap_or(0))),
                None,
            );
            load_order(conn, &order_no)?.ok_or_else(|| "改单后读回出库单失败".to_string())
        }
    }
}

fn status_label(s: &str) -> &str {
    match s {
        "draft" => "草稿",
        "done" => "已出库",
        "voided" => "已作废",
        "reversed" => "已红冲",
        other => other,
    }
}

// --------------------------------------------------------------------- 写：完成出库

/// 完成出库：算货款 → 判超库存（只警示不拦） → 写 `out` 流水 → 单据转 `done`。
/// 全部一个事务：不能出现「单出了、库存没扣」或「库存扣了、单还没完成」。
pub fn complete(conn: &Connection, actor: &AuthProfile, input: OutboundCompleteInput) -> Result<OutboundOrder, String> {
    let cur = load_order(conn, &input.order_no)?.ok_or_else(|| "单据不存在，可能已被删除".to_string())?;
    match cur.status.as_str() {
        "draft" => {}
        "done" => return Err("本单已完成出库，库存已扣，无需重复操作".into()),
        other => return Err(format!("本单当前为「{}」，不能完成出库", status_label(other))),
    }
    let weight = cur
        .net_weight_01kg
        .filter(|w| *w > 0)
        .ok_or_else(|| "请先填写净重，再完成单据并扣减库存".to_string())?;
    let variety_id = cur
        .variety_id
        .ok_or_else(|| "本单还没有品种，无法按 仓房 × 品种 扣库存".to_string())?;
    // 人工费用：完成出库时按最终净重重算本单全部费用金额（元/吨按净重、元/车次直接计费）
    crate::fees::finalize_doc_fees(conn, actor, "outbound", cur.id, (Some(weight), None))?;
    if cur.kind == "sale" {
        if cur.party_id.is_none() {
            return Err("销售单必须选择客户，请先修改本单".into());
        }
        // 两种计价模式各查各的那一格（0066）：校验口径与 [`validate_save`] 一致，
        // 这里是过账前的最后一道闸——草稿改过的话货款必须还能算出来。
        let goods_ok = match cur.sale_mode.as_str() {
            // 按件/按袋：可 按件[袋]价 或 按公斤价，二选一（与 validate_save 同口径）
            "piece" => {
                cur.piece_count.unwrap_or(0) > 0
                    && (cur.price_fen_per_piece.unwrap_or(0) > 0 || cur.price_fen_per_ton.unwrap_or(0) > 0)
            }
            _ => cur.price_fen_per_ton.unwrap_or(0) > 0,
        };
        if !goods_ok {
            return Err("销售单必须有单价，否则货款算不出来，请先修改本单".into());
        }
    }

    // 按件单的货款 = 件数 × 件价（分/件）；称重单维持 净重 × 元/吨 那一条老算法。
    // 净重两档同格（按件档在制单时已折算落库），所以库存扣减、人工费用这些下游一行不改。
    let goods = if cur.kind == "sale" {
        Some(match cur.sale_mode.as_str() {
            "piece" => {
                if let Some(pp) = cur.price_fen_per_piece.filter(|p| *p > 0) {
                    mul_i64(cur.piece_count.unwrap_or(0), pp, "货款")?
                } else {
                    amount_fen(weight, cur.price_fen_per_ton.unwrap_or(0))
                }
            }
            _ => amount_fen(weight, cur.price_fen_per_ton.unwrap_or(0)),
        })
    } else {
        None
    };

    // 超库存：算给你看，但不拦你。结存口径是「已结算入库 − 已出库」，
    // 未结算的在途入库不算数（见 `stock::IN_QUALIFIED`），所以这里偏保守是设计意图。
    let avail = stock::available_01kg(conn, cur.warehouse_id, Some(variety_id))?;
    let warning = if avail < weight {
        Some(format!(
            "{} 账面结存 {:.2} 吨，本次出库 {:.2} 吨，超出 {:.2} 吨（未结算的入仓量不计入账面，出库照常放行）",
            cur.warehouse_name,
            avail as f64 / 10000.0,
            weight as f64 / 10000.0,
            (weight - avail) as f64 / 10000.0
        ))
    } else {
        None
    };

    let now = now_iso();
    conn.execute(
        "UPDATE outbound_order SET status = 'done', goods_amount_fen = ?2,
                payment_status = ?3, stock_warning = ?4,
                completed_at = ?5, completed_by = ?6, updated_at = ?5, updated_by = ?6
          WHERE order_no = ?1",
        params![
            cur.order_no, goods,
            // 销售出库到这一刻才成为一笔应收；登记出库永不进入资金流程
            if cur.kind == "sale" { "unpaid" } else { "not_required" },
            warning, now, actor.id,
        ],
    )
    .map_err(|e| format!("完成出库失败：{e}"))?;

    let amount = goods.unwrap_or(0);
    conn.execute(
        "INSERT INTO stock_movement (kind, outbound_id, party_id, variety_id, grade,
                from_warehouse_id, from_slot_id, weight_01kg, price_fen_per_ton, amount_fen,
                business_date, operated_at, operator_id, remark)
         VALUES ('out', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            cur.id, cur.party_id, Some(variety_id), cur.grade,
            cur.warehouse_id, cur.slot_id, weight, cur.price_fen_per_ton,
            if cur.kind == "sale" { Some(amount) } else { None },
            cur.business_date, now, actor.id,
            format!("{} {} 完成出库", if cur.kind == "sale" { "销售单" } else { "登记出库单" }, cur.order_no),
        ],
    )
    .map_err(|e| format!("写出库流水失败：{e}"))?;

    let mut detail = format!(
        "{} {} {}{:.2} 吨",
        if cur.kind == "sale" { "销售出库" } else { "登记出库" },
        cur.warehouse_name,
        cur.variety_name.as_deref().unwrap_or("未定品种"),
        weight as f64 / 10000.0
    );
    if cur.sale_mode == "piece" {
        if let Some(bag) = &cur.bag_type_name {
            detail.push_str(&format!(
                "（按袋 {} {} 袋 × 每袋 {:.1}kg）",
                bag,
                cur.piece_count.unwrap_or(0),
                cur.piece_weight_01kg.unwrap_or(0) as f64 / 10.0
            ));
        } else {
            detail.push_str(&format!(
                "（按件 {} 件 × 每件 {:.1}kg）",
                cur.piece_count.unwrap_or(0),
                cur.piece_weight_01kg.unwrap_or(0) as f64 / 10.0
            ));
        }
    }
    if let Some(g) = goods {
        detail.push_str(&format!("，货款 {:.2} 元", g as f64 / 100.0));
    }
    if let Some(w) = &warning {
        detail.push_str(&format!("；超库存警示：{w}"));
    }
    audit(conn, actor, "outbound.complete", "outbound_order", &cur.order_no, Some(&detail), None);
    load_order(conn, &cur.order_no)?.ok_or_else(|| "完成出库后读回失败".to_string())
}

// ----------------------------------------------------------------------- 写：作废

/// 作废只发生在过账前（草稿）——那时库存一行未动，作废干净，不需要冲销流水。
/// 已完成的单走 [`reverse`]，因为它的账已经落在库存里了。
pub fn void(conn: &Connection, actor: &AuthProfile, input: OutboundCloseInput) -> Result<Option<OutboundOrder>, String> {
    let reason = input.reason.trim().to_string();
    if reason.chars().count() < REASON_MIN {
        return Err(format!("作废原因不得少于 {REASON_MIN} 个字（迎检要看得懂为什么废）"));
    }
    let cur = match load_order(conn, &input.order_no)? {
        Some(o) => o,
        None => return Ok(None),
    };
    if cur.status != "draft" {
        return Err(if cur.status == "voided" {
            "本单已作废，无需重复操作".into()
        } else {
            format!("本单已「{}」，库存已扣，只能由站长或保管员走红冲更正", status_label(&cur.status))
        });
    }
    let now = now_iso();
    crate::fees::on_doc_void(conn, actor, "outbound", cur.id, &cur.order_no)?;
    conn.execute(
        "UPDATE outbound_order SET status = 'voided', void_reason = ?2, updated_at = ?3, updated_by = ?4 WHERE order_no = ?1",
        params![cur.order_no, reason, now, actor.id],
    )
    .map_err(|e| format!("作废失败：{e}"))?;
    audit(conn, actor, "outbound.void", "outbound_order", &cur.order_no, Some(&reason), None);
    load_order(conn, &cur.order_no)
}

// -------------------------------------------------------------------- 写：删除草稿

/// **真删行**，只允许还没上过磅的草稿。与 [`void`] 的分工：
///
///  - **作废**＝这张纸不算了，但单据行与它的号都留在库里（留痕给迎检看）；
///  - **删除**＝这张纸压根不该开出来（手滑多点了一颗「新建」、仓房品种选错重来），
///    留在队列里只会让磅员数不清手上到底压着几张纸。
///
/// 判据只有一条硬闸门：**`weigh_record` 一有行就拒绝**。那几行读数是计量证据
/// （哪台磅、原始帧、谁在什么时候按的），抓拍图就挂在这些行上——删掉等于销毁证据，
/// 这种单子只能作废并写明原因。**没上过磅就什么都没有**，一行都没动过库存账，
/// 删干净不留后患。
///
/// 号段**不回滚**：`seq_counter` 里那一格照旧占着，删掉的号不复用（复用会让
/// 已经打出去的那张纸上的号指向另一张单）。因此库里会出现一个对不上号的洞，
/// 这个洞由下面那一条审计自己解释——所以**先把这一张单当时的内容写成快照，再删行**，
/// 且两步在 `write_tx` 给的同一事务里：删失败时快照也不会单独留下来。
///
/// **原因选填、审计必填**（2026-11-25 定）：磅员手滑多点一颗「新建」，清掉它就是
/// 一个动作，硬逼他凑六个字只会逼出一句废话。留痕的下限由这条 `outbound.delete`
/// 审计兜住——动作名、单号、经办人、时间、这张单当时的全部内容都在快照里，
/// 有没有那句人话都不影响审计页能回答「这个号为什么没了」。
pub fn delete(conn: &Connection, actor: &AuthProfile, input: OutboundCloseInput) -> Result<Option<String>, String> {
    let reason = input.reason.trim().to_string();
    let cur = match load_order(conn, &input.order_no)? {
        Some(o) => o,
        None => return Ok(None),
    };
    if cur.status != "draft" {
        return Err(match cur.status.as_str() {
            "voided" => "本单已作废：作废行是留痕，不再删除".into(),
            "done" | "reversed" => format!("本单已「{}」，库存已扣，只能由站长或保管员走红冲更正", status_label(&cur.status)),
            other => format!("本单当前为「{}」，只有草稿能删除", status_label(other)),
        });
    }
    let records: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM weigh_record WHERE doc_kind = 'outbound_order' AND order_id = ?1",
            params![cur.id],
            |r| r.get(0),
        )
        .map_err(|e| format!("读取本单称重轨迹失败：{e}"))?;
    if records > 0 {
        return Err(format!(
            "本单已留下 {records} 次称重读数（过磅抓拍就挂在这些读数上），不能删除；这张纸不算了请作废并写明原因"
        ));
    }

    // 删掉之后这张单在库里只剩这一句话，所以把当时记着的内容逐个摊开。
    // 原因选填，空着就在快照里写「未填」——审计那条必须有字，否则看不出是漏填还是真没填。
    let reason_text = if reason.is_empty() { "未填" } else { &reason };
    let mut snapshot = format!(
        "删除出库草稿：{} {} · {} {} · 领出方 {} · 制单人 {} · 原因：{}",
        if cur.kind == "sale" { "销售出库" } else { "登记出库" },
        cur.warehouse_name,
        cur.variety_name.as_deref().unwrap_or("未定品种"),
        cur.grade.as_deref().unwrap_or("未定级"),
        cur.party_name.or(cur.counterparty_label.clone()).unwrap_or_else(|| "未填".into()),
        cur.created_name,
        reason_text,
    );
    if let Some(w) = cur.net_weight_01kg {
        if cur.sale_mode == "piece" {
            if let Some(bag) = &cur.bag_type_name {
                snapshot.push_str(&format!(
                    "；按袋 {} {} 袋 × 每袋 {:.1}kg，折净重 {:.1} kg",
                    bag,
                    cur.piece_count.unwrap_or(0),
                    cur.piece_weight_01kg.unwrap_or(0) as f64 / 10.0,
                    w as f64 / 10.0
                ));
            } else {
                snapshot.push_str(&format!(
                    "；按件 {} 件 × 每件 {:.1}kg，折净重 {:.1} kg",
                    cur.piece_count.unwrap_or(0),
                    cur.piece_weight_01kg.unwrap_or(0) as f64 / 10.0,
                    w as f64 / 10.0
                ));
            }
        } else {
            snapshot.push_str(&format!("；手填净重 {:.1} kg", w as f64 / 10.0));
        }
    }
    if let Some(r) = clean(&cur.remark) {
        snapshot.push_str(&format!("；备注：{r}"));
    }

    conn.execute(
        "DELETE FROM fee_record WHERE doc_kind='outbound' AND doc_id=?1 AND status='recorded' AND provider_id IS NULL AND amount_fen = 0",
        params![cur.id],
    ).map_err(|e| format!("清理出库费用草稿失败：{e}"))?;
    conn.execute("DELETE FROM outbound_order WHERE id = ?1", params![cur.id])
        .map_err(|e| format!("删除草稿失败：{e}"))?;
    audit(conn, actor, "outbound.delete", "outbound_order", &cur.order_no, Some(&snapshot), None);
    Ok(Some(cur.order_no))
}

// ----------------------------------------------------------------------- 写：红冲

/// 红冲已完成的出库单：原单置 `reversed`，**补一条对称入库流水**把货还回原来那个仓。
///
/// 原来的 `out` 行永不删改（库存流水是账本，账本不能涂改），靠 `reversal_of_id`
/// 与被冲那条互相指认。这与磅单红冲「原单不动、另立负向单」同一条原则，
/// 只是这里不另立单据——一张出库单的更正不需要两张纸，补对称流水就够还原库存。
pub fn reverse(conn: &Connection, actor: &AuthProfile, input: OutboundCloseInput) -> Result<Option<OutboundOrder>, String> {
    let reason = input.reason.trim().to_string();
    if reason.chars().count() < REASON_MIN {
        return Err(format!("红冲原因不得少于 {REASON_MIN} 个字（这张单为什么不算了，审计要看得懂）"));
    }
    let cur = match load_order(conn, &input.order_no)? {
        Some(o) => o,
        None => return Ok(None),
    };
    if cur.status == "reversed" {
        return Err("本单已红冲，不能再次红冲".into());
    }
    if cur.status != "done" {
        return Err(format!("本单当前为「{}」，未过账的单直接作废即可，无需红冲", status_label(&cur.status)));
    }
    // 被冲的那条出库流水必须存在——它是红冲的唯一依据；没有它说明账本身是坏的，
    // 宁可报错让人来查，也不能凭空造一条入库把结存抬高。
    let out_id: i64 = conn
        .query_row(
            "SELECT id FROM stock_movement WHERE kind = 'out' AND outbound_id = ?1",
            params![cur.id],
            |r| r.get(0),
        )
        .map_err(|_| "本单在库存账里没有出库流水，不能红冲；请先让站长核查数据".to_string())?;

    let now = now_iso();
    conn.execute(
        "UPDATE outbound_order SET status = 'reversed', void_reason = ?2, updated_at = ?3, updated_by = ?4 WHERE order_no = ?1",
        params![cur.order_no, reason, now, actor.id],
    )
    .map_err(|e| format!("红冲失败：{e}"))?;
    conn.execute(
        "INSERT INTO stock_movement (kind, outbound_id, reversal_of_id, party_id, variety_id, grade,
                to_warehouse_id, to_slot_id, weight_01kg, price_fen_per_ton, amount_fen,
                business_date, operated_at, operator_id, remark)
         SELECT 'in', ?1, m.id, m.party_id, m.variety_id, m.grade,
                m.from_warehouse_id, m.from_slot_id, m.weight_01kg, m.price_fen_per_ton, m.amount_fen,
                ?2, ?3, ?4, ?5
           FROM stock_movement m WHERE m.id = ?6",
        params![cur.id, today(), now, actor.id, format!("红冲{} {}：{reason}", if cur.kind == "sale" { "销售单" } else { "登记出库单" }, cur.order_no), out_id],
    )
    .map_err(|e| format!("写红冲流水失败：{e}"))?;

    audit(
        conn,
        actor,
        "outbound.reverse",
        "outbound_order",
        &cur.order_no,
        Some(&format!(
            "红冲 {} {}{:.2} 吨：{reason}",
            cur.warehouse_name,
            cur.variety_name.as_deref().unwrap_or("未定品种"),
            cur.net_weight_01kg.unwrap_or(0) as f64 / 10000.0
        )),
        None,
    );
    load_order(conn, &cur.order_no)
}

// ----------------------------------------------------------------- 写：过地磅（0029）

/// 出库侧的称重入参。与磅单侧 `orders::CaptureInput` 同形但**窄两处**：
/// 没有皮重容差（`tare_warning`）、也没有历史授权放行（`tare_override`）——那两个闸门
/// 一条都不该管出库（判据的来理由见模块头「与磅单侧刻意不同的三处」）。抓拍这一段
/// （`frames`/`has_photo`，本机摄像头帧 + IP 摄像机的在线声明）与磅单侧同构：用户点名的
/// 「过磅时摄像头抓拍」，两条链共用 `weigh_record` 与 `attachment`，挂图走同一条路。
#[derive(Debug, Deserialize)]
pub struct OutboundCaptureInput {
    pub order_no: String,
    /// `gross`（重车）| `tare`（空车）
    pub weigh_type: String,
    pub weight_01kg: i64,
    /// `scale`＝捕获仪表读数；`manual`＝人照着装磅显/小票敲的数字（迎检必查，永久标记）
    pub source: String,
    /// 仪表原始帧（迎检时对回仪表报文）。手录那一条路前端不传。
    #[serde(default)]
    pub raw_frame: Option<String>,
    /// 操作人以会话为准，此字段只为与 mock 签名对齐而存在
    #[serde(default)]
    #[allow(dead_code)]
    pub operator_id: Option<i64>,
    /// 抓拍开关的自我声明（当时摄像头在线），离线时不堵那几秒网络
    #[serde(default)]
    pub has_photo: Option<bool>,
    /// 本机 USB 摄像头的帧（前端就地取，空串逐条丢弃）；IP 摄像机由服务端自行 HTTP 抓图
    #[serde(default)]
    pub frames: Vec<crate::orders::CaptureFrame>,
}

/// 这一单当前**采用的**读数里有没有手录那一条 —— [`capture`] 判 `weight_source` 的唯一依据。
///
/// 磅单侧（`orders::capture`）用的是"列一旦写过 manual 就回不去"的粘滞口径，因为磅单的
/// 建表默认是 `scale`，粘滞只可能由一次真实手录触发。出库单不同：`outbound_order.weight_source`
/// 建表默认就是 `manual`（0020：波 1 只能手填），照抄粘滞口径会让**制单时先填了个大概净重、
/// 后来真上过磅的单永远洗不回 `scale`**——明明这一格现在两个数都是从秤上取的，却永久标成人敲的。
/// 那既是假话，也白瞎了接秤这一趟。
///
/// 所以改看证据本身：**采用中的那一捕是不是手录**。被复称替换掉的手录行还在轨迹里
/// （`is_adopted = 0`，一行都不删），审计看得见来路，但不再决定这一格现在这个数的性质。
fn adopted_has_manual(conn: &Connection, outbound_id: i64) -> Result<bool, String> {
    let n: i64 = conn
        .query_row(
            "SELECT COUNT(1) FROM weigh_record
              WHERE doc_kind = 'outbound_order' AND order_id = ?1 AND is_adopted = 1 AND source = 'manual'",
            params![outbound_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("判读重量来源失败：{e}"))?;
    Ok(n > 0)
}

/// 这一捕之后落在单据上的三个数：毛、皮、净。
///
/// 净重只在毛皮齐备时才是秤给的：缺一项就是 `None`，此时单据上的净重仍是此前那一份
/// （手填的那一格，或上一次凑齐毛皮时算出来的值）——**绝不拿半截读数冒充净重**。
fn adopted_after(
    cur: &OutboundOrder,
    weigh_type: &str,
    weight_01kg: i64,
) -> Result<(Option<i64>, Option<i64>, Option<i64>), String> {
    let gross = if weigh_type == "gross" { Some(weight_01kg) } else { cur.gross_weight_01kg };
    let tare = if weigh_type == "tare" { Some(weight_01kg) } else { cur.tare_weight_01kg };
    if let (Some(g), Some(t)) = (gross, tare) {
        if g <= t {
            return Err(format!(
                "毛重（{:.1}kg）不高于皮重（{:.1}kg），净重不为正，请核对称重类型或更正",
                g as f64 / 10.0,
                t as f64 / 10.0,
            ));
        }
    }
    let net = match (gross, tare) {
        (Some(g), Some(t)) => Some(g - t),
        _ => None,
    };
    Ok((gross, tare, net))
}

/// 出库单过地磅：落一条称重轨迹 + 把采用值写回单据。
///
/// 与 `orders::capture` 共用 `weigh_record`（0029 的 `doc_kind`），所以迎检查"这个数怎么来的"
/// 只需要跑一张表：哪台磅、原始帧、谁在什么时候按的、复称过几次、当前采用哪一次。
///
/// 三条判据与磅单同一口径，各有一条理由：
///  - **只有草稿能称**（`save` 同一句规矩）：完成出库的瞬间净重就成了库存账的凭据，
///    过账之后再上一磅改不了这张单，只能红冲重来。这里不静默丢弃这一次捕获，
///    回一句人话告诉磅员该走哪条路。
///  - **毛皮齐备则净重必须为正**：不取绝对值。把颠倒的毛皮洗成"合法"净重，
///    扣的是不该扣的库存、算的是不该算的货款。
///  - **来源看证据，不看粘滞**：`weight_source` 由"当前采用的那一捕是不是手录"决定，
///    而不是磅单侧那条"写过 manual 就回不去"。理由在 [`adopted_has_manual`] 上头写全了——
///    一句话版：出库单建表默认就是 manual（波 1 只能手填），照抄粘滞会让真上了磅的单永远洗不回 scale。
pub fn capture(conn: &Connection, actor: &AuthProfile, input: OutboundCaptureInput) -> Result<OutboundOrder, String> {
    if input.weigh_type != "gross" && input.weigh_type != "tare" {
        return Err(format!("称重类型「{}」不在值域内（gross 毛重 / tare 皮重）", input.weigh_type));
    }
    if input.source != "scale" && input.source != "manual" {
        return Err(format!("称重来源「{}」不在值域内", input.source));
    }
    if input.weight_01kg <= 0 {
        return Err("重量必须大于 0；空车没上磅就先别记这一笔".into());
    }
    let cur = load_order(conn, &input.order_no)?.ok_or_else(|| "单据不存在，可能已被删除".to_string())?;
    if cur.status != "draft" {
        return Err(format!(
            "本单已「{}」，不能再称重；过账后的重量要改只能走红冲后另开一张",
            status_label(&cur.status)
        ));
    }
    // 按件单不走地磅（0066）：净重由 件数 × 每件折算重量 折算并已在制单时落库，
    // 称重只会把两套口径洗成一套——毛皮减出来的净重盖掉折算值，货款与库存就对不上了。
    // 要改数请回表单改件数或每件重量，服务端会按件整体复算。
    if cur.sale_mode == "piece" {
        return Err("按件/按袋出库不走地磅：净重由 件数（袋数） × 每件（每袋）折算重量 得出，要改请回表单改件数或每件重量".into());
    }
    let (gross, tare, net) = adopted_after(&cur, &input.weigh_type, input.weight_01kg)?;

    // 单内序号：与磅单侧同一个算法（本单已有几条轨迹就是第几捕）。doc_kind 进 WHERE 是 0029
    // 之后必须的一步——两张单据链的 id 会重叠，不带就是拿别人家的行数给自己编号。
    let seq: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM weigh_record WHERE doc_kind = 'outbound_order' AND order_id = ?1",
            params![cur.id],
            |r| r.get(0),
        )
        .map_err(|e| format!("读取称重轨迹失败：{e}"))?;
    let device_id = if input.source == "scale" { crate::orders::default_scale_id(conn) } else { None };
    // 整量化与磅单侧同一个函数、同一条口径（04 §2.4 第 4 点）：两条链共用 `weigh_record`
    // 这张轨迹表，同一个现场、同一个读数在两张单据里算出两个整量化值是没有道理的。
    let aligned_01kg = crate::scale::capture_align(conn).apply(input.weight_01kg);
    let now = now_iso();
    conn.execute(
        "UPDATE weigh_record SET is_adopted = 0 WHERE doc_kind = 'outbound_order' AND order_id = ?1 AND weigh_type = ?2 AND is_adopted = 1",
        params![cur.id, input.weigh_type],
    )
    .map_err(|e| format!("归并称重轨迹失败：{e}"))?;
    conn.execute(
        "INSERT INTO weigh_record (doc_kind, order_id, seq, weigh_type, weight_01kg, aligned_weight_01kg, is_adopted, source, device_id, raw_frame, stable, captured_at, operator_id)
         VALUES ('outbound_order', ?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8, 1, ?9, ?10)",
        params![cur.id, seq + 1, input.weigh_type, input.weight_01kg, aligned_01kg, input.source, device_id, input.raw_frame, now, actor.id],
    )
    .map_err(|e| format!("写称重轨迹失败：{e}"))?;

    let manual = adopted_has_manual(conn, cur.id)?;
    // 净重与货款只在「这一捕把毛皮凑齐了」时才有新值（`net` 非空）。缺一项的时候
    // 单据上留的还是原来那一份——半截读数不冒充净重，货款也就不跟着乱跳。
    conn.execute(
        "UPDATE outbound_order SET gross_weight_01kg = ?2, tare_weight_01kg = ?3,
                net_weight_01kg   = CASE WHEN ?4 IS NULL THEN net_weight_01kg   ELSE ?4 END,
                goods_amount_fen = CASE WHEN ?4 IS NULL THEN goods_amount_fen ELSE ?6 END,
                weight_source = ?5, updated_at = ?7, updated_by = ?8
          WHERE order_no = ?1",
        params![
            cur.order_no, gross, tare, net,
            if manual { "manual" } else { "scale" },
            // 净重一旦由秤凑出来，货款就当场重算：留着表单里那份旧数，完成出库时
            // [`complete`] 会再算一遍没错，但屏上这一刻对不上账。
            match (net, cur.price_fen_per_ton) {
                (Some(w), Some(p)) if cur.kind == "sale" => Some(amount_fen(w, p)),
                _ => None,
            },
            now, actor.id,
        ],
    )
    .map_err(|e| format!("更新出库单重量失败：{e}"))?;

    audit(
        conn,
        actor,
        "outbound.capture",
        "outbound_order",
        &cur.order_no,
        Some(&format!(
            "{} {:.1}kg（{}，第 {} 捕）",
            if input.weigh_type == "gross" { "毛重" } else { "皮重" },
            input.weight_01kg as f64 / 10.0,
            if input.source == "scale" { "地磅" } else { "手录" },
            seq + 1,
        )),
        None,
    );
    // 回读的是**服务端算完之后的那一行**，不是入参回显：净重与货款都由这次捕获推出来，
    // 面板拿这个返回值直接把毛/皮/净与来源刷出来，不必再去查一遍。
    load_order(conn, &cur.order_no)?.ok_or_else(|| "捕获后读回出库单失败".to_string())
}

// ------------------------------------------------------------------------- 读：列表/详情

#[derive(Debug, Default, Deserialize)]
pub struct OutboundFilters {
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub warehouse_id: Option<i64>,
    #[serde(default)]
    pub variety_id: Option<i64>,
    /// 净重精确匹配：损耗弹窗「同日同量」查重改服务端过滤，不再截断在前 200 条（复查 §6）
    #[serde(default)]
    pub net_weight_01kg: Option<i64>,
    #[serde(default)]
    pub keyword: Option<String>,
    #[serde(default)]
    pub page: Option<i64>,
    #[serde(default)]
    pub page_size: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutboundSummary {
    pub count: i64,
    pub net_01kg: i64,
    pub goods_fen: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct OutboundPage {
    pub rows: Vec<OutboundOrder>,
    pub total: i64,
    /// 合计与行同一条 WHERE：分屏对不上数是最难发现的那种错
    pub summary: OutboundSummary,
}

pub fn list(conn: &Connection, f: &OutboundFilters) -> Result<OutboundPage, String> {
    let page = f.page.unwrap_or(1).max(1);
    let size = f.page_size.unwrap_or(50).clamp(1, 2000);
    let kw = f.keyword.as_deref().unwrap_or("").trim().to_lowercase();

    let mut where_sql = String::from(" WHERE 1 = 1");
    let mut args: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let mut n = 0usize;
    macro_rules! push {
        ($frag:expr, $val:expr) => {{
            n += 1;
            where_sql.push_str(&$frag.replace('#', &n.to_string()));
            args.push(Box::new($val));
        }};
    }
    if let Some(d) = f.date_from.clone().filter(|s| !s.is_empty()) {
        push!(" AND o.business_date >= ?#", d);
    }
    if let Some(d) = f.date_to.clone().filter(|s| !s.is_empty()) {
        push!(" AND o.business_date <= ?#", d);
    }
    if let Some(s) = f.status.clone().filter(|s| s != "all" && !s.is_empty()) {
        push!(" AND o.status = ?#", s);
    }
    if let Some(s) = f.kind.clone().filter(|s| s != "all" && !s.is_empty()) {
        push!(" AND o.kind = ?#", s);
    }
    if let Some(w) = f.warehouse_id {
        push!(" AND o.warehouse_id = ?#", w);
    }
    if let Some(v) = f.variety_id {
        push!(" AND o.variety_id = ?#", v);
    }
    if let Some(w) = f.net_weight_01kg {
        push!(" AND o.net_weight_01kg = ?#", w);
    }
    if !kw.is_empty() {
        n += 1;
        let p = format!("%{kw}%");
        where_sql.push_str(&format!(
            " AND (lower(o.order_no) LIKE ?{n} OR lower(COALESCE(p.name, '')) LIKE ?{n} \
               OR lower(COALESCE(o.counterparty_label, '')) LIKE ?{n} OR lower(COALESCE(o.vehicle_no, '')) LIKE ?{n} \
               OR lower(COALESCE(o.driver_name, '')) LIKE ?{n})"
        ));
        args.push(Box::new(p));
    }

    let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(1) FROM outbound_order o LEFT JOIN party p ON p.id = o.party_id{where_sql}"),
            rusqlite::params_from_iter(args.iter()),
            |r| r.get(0),
        )
        .map_err(|e| format!("统计出库单失败：{e}"))?;
    let summary: OutboundSummary = conn
        .query_row(
            &format!(
                "SELECT COUNT(1),
                        COALESCE(SUM(CASE WHEN o.status = 'done' THEN o.net_weight_01kg END), 0),
                        COALESCE(SUM(CASE WHEN o.status = 'done' AND o.kind = 'sale' THEN o.goods_amount_fen END), 0)
                   FROM outbound_order o LEFT JOIN party p ON p.id = o.party_id{where_sql}"
            ),
            rusqlite::params_from_iter(args.iter()),
            |r| {
                Ok(OutboundSummary {
                    count: r.get(0)?,
                    net_01kg: r.get(1)?,
                    goods_fen: r.get(2)?,
                })
            },
        )
        .map_err(|e| format!("汇总出库单失败：{e}"))?;

    n += 1;
    let l1 = n.to_string();
    n += 1;
    let l2 = n.to_string();
    args.push(Box::new(size));
    args.push(Box::new((page - 1) * size));
    let sql = format!("{OUT_SELECT}{where_sql} ORDER BY o.business_date DESC, o.id DESC LIMIT ?{l1} OFFSET ?{l2}");
    let mut stmt = conn.prepare(&sql).map_err(|e| format!("读取出库单失败：{e}"))?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), map_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取出库单失败：{e}"))?;
    Ok(OutboundPage { rows, total, summary })
}

pub fn detail(conn: &Connection, order_no: &str) -> Result<Option<OutboundDetail>, String> {
    let Some(mut order) = load_order(conn, order_no)? else { return Ok(None) };
    // 详情/出票另挂本单人工费用明细行：打印模板按项目取单笔金额与对应工人时读它
    order.fee_lines = crate::fees::doc_lines(conn, "outbound", order.id)?;
    let sql = format!("{} WHERE m.outbound_id = ?1 ORDER BY m.operated_at, m.id", stock::MOVE_SELECT);
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("读取出库流水失败：{e}"))?;
    let movements = stmt
        .query_map(params![order.id], stock::map_move_row)
        .and_then(|m| m.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取出库流水失败：{e}"))?;
    // 称重轨迹借磅单侧那一只取轨迹的函数（0029 起两条单据链共用 `weigh_record`）：
    // `doc_kind` 的判据写在 `orders::load_records` 一处，两侧都不许自己再拼一遍 SQL。
    let records = crate::orders::load_records(conn, "outbound_order", order.id)?;
    // 抓拍墙同借磅单侧那一只（判据同源：attachment 挂在 adopted 轨迹上）。
    let photos = crate::orders::build_capture_wall(conn, &records)?;
    // 打印留痕同理走 `orders::load_prints_of` 那一只口（0030）：按号 + 票种两个条件查，
    // 判据写一处，出库侧不再拼第二遍。出库码单与出库磅单（0036）都算这张单的留痕——
    // 详情页时间轴全展示，两枚按钮各自按自己的票种数「已打 N 张」。
    let prints = crate::orders::load_prints_of(conn, &["outbound_order", "outbound_voucher"], &order.order_no)?;
    Ok(Some(OutboundDetail { order, movements, records, photos, prints }))
}

// ==================================================================== Tauri 命令

#[tauri::command]
pub async fn outbound_list(app: AppHandle, input: OutboundFilters) -> Result<OutboundPage, String> {
    read_only(&app, move |conn| list(conn, &input), "出库单读取").await
}

#[tauri::command]
pub async fn outbound_get(app: AppHandle, no: String) -> Result<Option<OutboundDetail>, String> {
    read_only(&app, move |conn| detail(conn, &no), "出库单读取").await
}

#[tauri::command]
pub async fn outbound_save(app: AppHandle, input: OutboundSaveInput) -> Result<OutboundOrder, String> {
    let what = if input.order_no.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        "修改出库单"
    } else {
        "开出库单"
    };
    write_tx(&app, move |conn, actor| save(conn, actor, input), "outbound.create", what).await
}

#[tauri::command]
pub async fn outbound_complete(app: AppHandle, input: OutboundCompleteInput) -> Result<OutboundOrder, String> {
    write_tx(&app, move |conn, actor| complete(conn, actor, input), "outbound.create", "完成出库").await
}

#[tauri::command]
pub async fn outbound_void(app: AppHandle, input: OutboundCloseInput) -> Result<Option<OutboundOrder>, String> {
    write_tx(&app, move |conn, actor| void(conn, actor, input), "outbound.void", "作废出库单").await
}

#[tauri::command]
pub async fn outbound_reverse(app: AppHandle, input: OutboundCloseInput) -> Result<Option<OutboundOrder>, String> {
    write_tx(&app, move |conn, actor| reverse(conn, actor, input), "outbound.reverse", "红冲出库单").await
}

/// 删除草稿用 `outbound.create` 而不是 `outbound.void`/`outbound.reverse`：清的是**自己刚开错的那张空单**，
/// 上一秒还在磅房台上的人自己就能收掉，不必为一张什么都没发生的纸去够站长的账号。
/// 真正兜住风险的不是岗位而是 [`delete`] 里那两条判据（非草稿不许删、上过磅不许删）。
#[tauri::command]
pub async fn outbound_delete(app: AppHandle, input: OutboundCloseInput) -> Result<Option<String>, String> {
    write_tx(&app, move |conn, actor| delete(conn, actor, input), "outbound.create", "删除出库草稿").await
}

/// 出库单过地磅。用 `outbound.create`（含磅员）而不是 `outbound.void`/`outbound.reverse`：
/// 上一磅是**做这张单**的一部分动作，不是更正别人的账——磅员本来就是现场代做岗，
/// 接秤这件事正是给他留的（02 §M11 F11.1）。
#[tauri::command]
pub async fn outbound_capture(app: AppHandle, mut input: OutboundCaptureInput) -> Result<OutboundOrder, String> {
    // 与磅单侧 order_capture 同一套口径：has_photo 是"摄像头在线"的自我声明，本机帧前端就地取。
    let want_photo = input.has_photo.unwrap_or(false);
    let frames: Vec<crate::orders::CaptureFrame> = std::mem::take(&mut input.frames)
        .into_iter()
        .filter(|f| !f.b64.trim().is_empty())
        .collect();
    let order = write_tx(&app, move |conn, actor| capture(conn, actor, input), "outbound.create", "出库称重").await?;
    if want_photo || !frames.is_empty() {
        // capture() 已成功插入一条 adopted 轨迹（seq 最大），把它找出来挂图。
        let head = read_only(
            &app,
            move |conn| {
                conn.query_row(
                    "SELECT id, operator_id, weigh_type FROM weigh_record
                      WHERE doc_kind = 'outbound_order' AND order_id = ?1 AND is_adopted = 1
                      ORDER BY seq DESC, id DESC LIMIT 1",
                    params![order.id],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?)),
                )
                .optional()
                .map_err(|e| format!("读取出库称重轨迹失败：{e}"))
            },
            "出库抓拍挂图",
        )
        .await?;
        if let Some((record_id, operator_id, weigh_type)) = head {
            // 出库抓拍 `attachment.order_id` 传 None：那一列外键指向 weigh_order，写出库单 id 会
            // FK 失败或撞号错连。照片靠 record_id（= attachment.biz_id = weigh_record.id）关联出库轨迹。
            crate::orders::attach_capture_photos(&app, None, record_id, operator_id, &weigh_type, frames).await;
        }
    }
    Ok(order)
}
