/**
 * 粮食出库与库存账的演示层（02 §M11、03 §9.28 / §9.23）。
 *
 * 与 Rust 侧 `outbound.rs` / `stock.rs` 同语义，逐条对齐，不做「演示层可以随便糊」：
 *  1. **校验短句一字不差**——面板 `onError` 直接把这句话透传给用户，
 *     浏览器预览和桌面端必须听到同一句话，否则演示里过、现场红的。
 *  2. **超库存只警示不拦车**：账面结存不够时照常完成出库，写一句 `stock_warning`。
 *  3. **过账即落账**：完成出库同时留下出库流水；红冲补一条对称入库流水并把
 *     `reversal_of_id` 指回被冲那条，**原流水永不删改**。
 *  4. **结存照样按 Σ入 − Σ出 真算**：入这一腿从 mock 磅单派生（已结算及之后且登记了
 *     去向的那些），判据与 `stock::IN_QUALIFIED` / 迁移 0021 逐字相同。
 *     浏览器里那本账因此不是道具——它跟桌面端会给出同一个数。
 *
 * 造数走种子随机（`mulberry32`），刷新后所有数字完全一致，截图与验收清单可复现。
 */
import type {
  OutboundCaptureInput,
  OutboundCloseInput,
  OutboundCompleteInput,
  OutboundDetail,
  OutboundFilters,
  OutboundOrder,
  OutboundPage,
  OutboundSaveInput,
  MovementFilters,
  MovementPage,
  StockBalanceRow,
  StockMovementRow,
  StockTransferCreateInput,
  StockTransferDetail,
  StockTransferFilters,
  StockTransferPage,
  StockTransferReverseInput,
  StockTransferRow,
  StockCountCreateInput,
  StockCountDetail,
  StockCountFilters,
  StockCountPage,
  StockCountReverseInput,
  StockCountRow,
  StockLossCreateInput,
  StockLossDetail,
  StockLossFilters,
  StockLossPage,
  StockLossReverseInput,
  StockLossRow,
  StockSnapshot,
  ProcessingDetail,
  ProcessingFilters,
  ProcessingInputLine,
  ProcessingOrderRow,
  ProcessingOutputLine,
  ProcessingPage,
  ProcessingSaveInput,
  ProcessingConfirmInput,
  ProcessingVoidInput,
  ProcessingReverseInput,
  WeighRecord,
  CapturePhoto,
} from "./types";
import type { ProcessingOutputRole, StockLossCalcMode, StockLossType } from "@/lib/constants";
import { amountFen } from "@/lib/calc";
import type { Tone } from "@/lib/constants";
import { bagTypes, parties, users, varieties, warehouses, TODAY, int, pick, gradesForVariety, DEMO_ALIGN } from "./masters";
import { applyAlign } from "@/lib/scale-align";
import { orders, printLogs, captureCameras, auditLogs } from "./orders";
import { dateKey, isoOf, pad } from "./rng";
import {
  docFeeSummary, finalizeProcessingFees, processingFeeInfo, processingRateInfo, syncProcessingFees, voidProcessingFees,
} from "./fee-mock";

/** 站内经办人里能开出库单的那几位（值仓/站长/磅员/登记员）。 */
const KEEPERS = users.filter((u) =>
  ["station_master", "keeper", "weigher", "registrar"].includes(u.role),
);

/** 演示用的下游买家：`sale` 单要挂在档案上，取企业/经纪人类的两家。 */
function buyerPool() {
  const pool = parties.filter((p) => p.status === "active" && (p.party_type === "company" || p.party_type === "broker"));
  return pool.length ? pool : parties.filter((p) => p.status === "active").slice(0, 3);
}

/* ---------------------------------------------------------------- 出库流水（出腿） */

/**
 * 出库侧流水。与真库一样 append-only：完成出库加一条 `out`，红冲加一条对称 `in`，
 * 谁都不许改历史行。入库侧不在这里存——那是磅单的投影，每次现算（见 `inMovements`）。
 */
interface OutLegMove {
  id: number;
  kind: "in" | "out";
  outbound_id: number;
  /** 红冲的对称入库行指回被它冲掉的那条出库行 id */
  reversal_of_id: number | null;
  party_id: number | null;
  variety_id: number | null;
  grade: string | null;
  /** 出库扣在 from，红冲的对称行还回 to */
  from_warehouse_id: number | null;
  from_slot_id: number | null;
  to_warehouse_id: number | null;
  to_slot_id: number | null;
  weight_01kg: number;
  price_fen_per_ton: number | null;
  amount_fen: number | null;
  business_date: string;
  operated_at: string;
  operator_id: number;
  operator_name: string;
  remark: string | null;
}

let moveSeq = 1;
const outLeg: OutLegMove[] = [];

/** 与 `stock::IN_QUALIFIED` 逐字同口径：只认已结算及之后、且登记了去向、不是红冲单的磅单。 */
function inQualified() {
  return orders.filter(
    (o) =>
      o.warehouse_id != null &&
      o.settlement_weight_01kg != null &&
      ["settled", "paid", "archived"].includes(o.status) &&
      o.reversed_order_id == null,
  );
}

/** 已称完、去向已定、但还没结算（数量未定）的那部分——单列一栏，不静默消失。 */
function pendingInByCell() {
  const map = new Map<string, number>();
  for (const o of orders) {
    if (
      o.warehouse_id == null ||
      o.net_weight_01kg == null ||
      o.reversed_order_id != null ||
      !["gross_weighed", "tare_weighed", "reweigh", "to_settle"].includes(o.status)
    )
      continue;
    const key = `${o.warehouse_id}|${o.variety_id ?? 0}`;
    map.set(key, (map.get(key) ?? 0) + o.net_weight_01kg);
  }
  return map;
}

/** 入库侧投影：每次现算，真相在磅单上（与真库的 `sync_in_movement` 同一套判据）。 */
function inMovements(): StockMovementRow[] {
  return inQualified().map((o) => ({
    id: -o.id, // 负数：派生行没有自己的库 id，别让它与出库流水的 id 撞上
    kind: "in" as const,
    signed_01kg: o.settlement_weight_01kg ?? 0,
    weight_01kg: o.settlement_weight_01kg ?? 0,
    order_id: o.id,
    order_no: o.order_no,
    outbound_id: null,
    outbound_no: null,
    party_id: o.party_id,
    party_name: o.party_name,
    variety_id: o.variety_id,
    variety_name: o.variety_name,
    grade: o.grade,
    warehouse_id: o.warehouse_id,
    warehouse_name: o.warehouse_name,
    from_warehouse_id: null,
    from_warehouse_name: null,
    to_warehouse_id: o.warehouse_id,
    to_warehouse_name: o.warehouse_name,
    amount_fen: o.goods_amount_fen,
    business_date: o.business_date,
    operated_at: o.settled_at ?? o.created_at,
    operator_name: "由磅单派生",
    reversal_of_id: null,
    remark: "入仓投影（去向已定，数量以结算重量为准）",
    transfer_id: null,
    transfer_no: null,
    count_id: null,
    count_no: null,
    loss_id: null,
    loss_no: null,
    processing_id: null,
    processing_no: null,
    reversal_of_kind: null,
  }));
}

function outLegRows(): StockMovementRow[] {
  const whName = (id: number | null) => warehouses.find((w) => w.id === id)?.name ?? null;
  const pName = (id: number | null) => parties.find((p) => p.id === id)?.name ?? null;
  const vName = (id: number | null) => varieties.find((v) => v.id === id)?.name ?? null;
  return outLeg.map((m) => ({
    id: m.id,
    kind: m.kind,
    signed_01kg: m.kind === "in" ? m.weight_01kg : -m.weight_01kg,
    weight_01kg: m.weight_01kg,
    order_id: null,
    order_no: null,
    outbound_id: m.outbound_id,
    outbound_no: docs.find((d) => d.id === m.outbound_id)?.order_no ?? null,
    party_id: m.party_id,
    party_name: pName(m.party_id),
    variety_id: m.variety_id,
    variety_name: vName(m.variety_id),
    grade: m.grade,
    warehouse_id: m.kind === "in" ? m.to_warehouse_id : m.from_warehouse_id,
    warehouse_name: whName(m.kind === "in" ? m.to_warehouse_id : m.from_warehouse_id),
    from_warehouse_id: m.from_warehouse_id,
    from_warehouse_name: whName(m.from_warehouse_id),
    to_warehouse_id: m.to_warehouse_id,
    to_warehouse_name: whName(m.to_warehouse_id),
    amount_fen: m.amount_fen,
    business_date: m.business_date,
    operated_at: m.operated_at,
    operator_name: m.operator_name,
    reversal_of_id: m.reversal_of_id,
    remark: m.remark,
    transfer_id: null,
    transfer_no: null,
    count_id: null,
    count_no: null,
    loss_id: null,
    loss_no: null,
    processing_id: null,
    processing_no: null,
    // 出库红冲的对称 in 行指回的原始行恒为 out（本模块 outLeg 只有这一种红冲关系）
    reversal_of_kind: m.reversal_of_id != null ? "out" : null,
  }));
}

/**
 * 期初建账行（0022）：真库里它是 `stock_movement` 的一条 `kind='in'` 流水，mock 也不把它
 * 躺在档案列上——每次现算成流水形状，`stockBalance()` 与 `available01kg()` 才会一起吃进去，
 * 浏览器里那本账与桌面端才会给出同一个数。
 * id 取 `-1_000_000 - warehouse_id`：派生行没有自己的库 id，与 `inMovements` 的负数约定同一段，
 * 但要避开磅单派生行（`-order_id`）与出库流水（正 id）已经占用的号位。
 */
function openingMoves(): StockMovementRow[] {
  return warehouses
    .filter((w) => w.opening_01kg != null)
    .map((w) => ({
      id: -1_000_000 - w.id,
      kind: "in" as const,
      signed_01kg: w.opening_01kg ?? 0,
      weight_01kg: w.opening_01kg ?? 0,
      order_id: null,
      order_no: null,
      outbound_id: null,
      outbound_no: null,
      party_id: null,
      party_name: null,
      variety_id: w.opening_variety_id,
      variety_name: vName(w.opening_variety_id),
      grade: null,
      warehouse_id: w.id,
      warehouse_name: w.name,
      from_warehouse_id: null,
      from_warehouse_name: null,
      to_warehouse_id: w.id,
      to_warehouse_name: w.name,
      amount_fen: null,
      business_date: dateKey(TODAY),
      operated_at: isoOf(TODAY),
      operator_name: "由仓房档案派生",
      reversal_of_id: null,
      remark: "期初建账（仓房档案录入，不来自磅单/出库单）",
      transfer_id: null,
      transfer_no: null,
      count_id: null,
      count_no: null,
      loss_id: null,
      loss_no: null,
      processing_id: null,
      processing_no: null,
      reversal_of_kind: null,
    }));
}

const allMoves = () => [...inMovements(), ...openingMoves(), ...outLegRows(), ...transferMoves(), ...countMoves(), ...lossMoves(), ...processingMoves()];

/* --------------------------------------------------------------------- 结存与流水 */

/**
 * 仓房粒度的汇总（跨商品合并），与 `stock::warehouse_totals` 同口径：判据一律复用本模块
 * 的 `allMoves()` 与 `pendingInByCell()`，这里只换聚合粒度，不另写一套「仓里有多少粮」。
 */
export function warehouseTotals(): Map<
  number,
  { opening_01kg: number | null; opening_variety_id: number | null; balance_01kg: number; pending_in_01kg: number }
> {
  const map = new Map<
    number,
    { opening_01kg: number | null; opening_variety_id: number | null; balance_01kg: number; pending_in_01kg: number }
  >();
  const touch = (whId: number) => {
    let t = map.get(whId);
    if (!t) {
      const seed = warehouses.find((w) => w.id === whId);
      t = {
        opening_01kg: seed?.opening_01kg ?? null,
        opening_variety_id: seed?.opening_variety_id ?? null,
        balance_01kg: 0,
        pending_in_01kg: 0,
      };
      map.set(whId, t);
    }
    return t;
  };
  for (const w of warehouses) touch(w.id);
  for (const m of allMoves()) {
    if (m.warehouse_id == null) continue; // 与真库一致：归不到仓房的流水不参与容量
    touch(m.warehouse_id).balance_01kg += m.signed_01kg;
  }
  // 待入账的键是 `仓房|商品`，这里只要仓房那一截
  for (const [key, qty] of pendingInByCell()) {
    const whId = Number(key.split("|")[0]);
    if (Number.isFinite(whId)) touch(whId).pending_in_01kg += qty;
  }
  return map;
}

/** 账面结存（0.1kg）：入库为正、出库为负。与 `stock::available_01kg` 同式。 */
function available01kg(warehouseId: number, varietyId: number | null): number {
  return allMoves()
    .filter((m) => m.warehouse_id === warehouseId && (m.variety_id ?? null) === (varietyId ?? null))
    .reduce((s, m) => s + m.signed_01kg, 0);
}

export function stockBalance(): StockBalanceRow[] {
  const cells = new Map<string, StockBalanceRow>();
  const touch = (whId: number | null, varId: number | null): StockBalanceRow | null => {
    if (whId == null) return null; // 结存按仓房聚合，无仓流水不体现在矩阵里
    const key = `${whId}|${varId ?? 0}`;
    let row = cells.get(key);
    if (!row) {
      const wh = warehouses.find((w) => w.id === whId);
      const v = varieties.find((x) => x.id === varId);
      row = {
        warehouse_id: whId,
        warehouse_code: wh?.code ?? "—",
        warehouse_name: wh?.name ?? "未知仓房",
        variety_id: varId,
        variety_code: v?.code ?? null,
        variety_name: v?.name ?? null,
        balance_01kg: 0,
        in_01kg: 0,
        out_01kg: 0,
        pending_in_01kg: 0,
        last_move_at: null,
      };
      cells.set(key, row);
    }
    return row;
  };
  for (const m of allMoves()) {
    const row = touch(m.warehouse_id, m.variety_id);
    if (!row) continue;
    if (m.kind === "in") row.in_01kg += m.weight_01kg;
    else row.out_01kg += m.weight_01kg;
    if (!row.last_move_at || m.operated_at > row.last_move_at) row.last_move_at = m.operated_at;
    row.balance_01kg = row.in_01kg - row.out_01kg;
  }
  // 只有待入账、还没有任何流水的组合也要补一行：那几吨粮不能凭空消失
  const pending = pendingInByCell();
  for (const [key, qty] of pending) {
    const [whId, varId] = key.split("|").map(Number);
    const row = touch(whId, varId === 0 ? null : varId);
    if (row) row.pending_in_01kg = qty;
  }
  return [...cells.values()].sort(
    (a, b) => a.warehouse_code.localeCompare(b.warehouse_code) || (a.variety_code ?? "").localeCompare(b.variety_code ?? ""),
  );
}

export function stockMovements(f: MovementFilters = {}): MovementPage {
  const rows = allMoves()
    .filter((m) => (f.warehouse_id ? m.warehouse_id === f.warehouse_id : true))
    .filter((m) => (f.variety_id ? m.variety_id === f.variety_id : true))
    .filter((m) => (f.kind && f.kind !== "all" ? m.kind === f.kind : true))
    .filter((m) => (f.date_from ? m.business_date >= f.date_from! : true))
    .filter((m) => (f.date_to ? m.business_date <= f.date_to! : true))
    .sort((a, b) => (a.operated_at < b.operated_at ? 1 : a.operated_at > b.operated_at ? -1 : b.id - a.id));
  // 带符号净变动是**全筛选范围**口径，与真库 MovementPage.net_01kg 同式（复查 §6：首页求和冒充全部是错的）
  const net_01kg = rows.reduce((s, m) => s + m.signed_01kg, 0);
  const page = f.page ?? 1;
  const size = f.page_size ?? 50;
  return { rows: rows.slice((page - 1) * size, page * size), total: rows.length, net_01kg };
}

/* --------------------------------------------------------------------- 库存调拨（0061）
 *
 * 与 `stock_transfer.rs` 同语义：一张单调一个商品、两仓等量转移，确认即生效。
 * 结存参与与真库同口径——调拨流水每次现算进 `allMoves()`，`stockBalance()` 与
 * `available01kg()` 自动吃进去，浏览器里那本账与桌面端给出同一个数。
 * 流水 id 取负号段（4M/5M 起）：派生行没有自己的库 id，避开磅单/期初/出库已占的号位。
 */

interface TransferRow extends StockTransferRow {
  /** 幂等键（真库存库不外发，演示层自己留着做重试对账） */
  request_id: string;
  reverse_request_id: string | null;
}

let transferSeq = 1;
const transfers: TransferRow[] = [];

function nextTransferNo(businessDate: string): string {
  const ym = businessDate.slice(0, 7).replace("-", "");
  return `01${ym}${pad(transferSeq++, 6)}`;
}

/** 吨位话术：常规 3 位小数，存在第 4 位有效数字时显示 4 位（与 `stock_transfer.rs::ton_text` 同式）。 */
function tonText(w: number): string {
  return w % 10 === 0 ? (w / 10000).toFixed(3) : (w / 10000).toFixed(4);
}

/** 一张调拨单在库存账上的流水：确认两条，红冲再补两条反向行（派生，不落存储）。 */
function transferMoves(): StockMovementRow[] {
  const whName = (id: number | null) => warehouses.find((w) => w.id === id)?.name ?? null;
  const vName = (id: number | null) => varieties.find((v) => v.id === id)?.name ?? null;
  const rows: StockMovementRow[] = [];
  for (const t of transfers) {
    const base = {
      party_id: null,
      party_name: null,
      variety_id: t.variety_id,
      variety_name: vName(t.variety_id),
      grade: null,
      amount_fen: null,
      business_date: t.business_date,
      operated_at: t.operated_at,
      operator_name: t.operator_name,
      reversal_of_id: null,
      transfer_id: t.id,
      transfer_no: t.transfer_no,
      count_id: null,
      count_no: null,
      loss_id: null,
      loss_no: null,
      processing_id: null,
      processing_no: null,
      reversal_of_kind: null,
    };
    rows.push({
      ...base,
      id: -(4_000_000 + t.id * 2),
      kind: "out",
      signed_01kg: -t.weight_01kg,
      weight_01kg: t.weight_01kg,
      order_id: null,
      order_no: null,
      outbound_id: null,
      outbound_no: null,
      warehouse_id: t.from_warehouse_id,
      warehouse_name: whName(t.from_warehouse_id),
      from_warehouse_id: t.from_warehouse_id,
      from_warehouse_name: whName(t.from_warehouse_id),
      to_warehouse_id: null,
      to_warehouse_name: null,
      remark: `库存调拨 ${t.transfer_no}：调出`,
    });
    rows.push({
      ...base,
      id: -(4_000_000 + t.id * 2 + 1),
      kind: "in",
      signed_01kg: t.weight_01kg,
      weight_01kg: t.weight_01kg,
      order_id: null,
      order_no: null,
      outbound_id: null,
      outbound_no: null,
      warehouse_id: t.to_warehouse_id,
      warehouse_name: whName(t.to_warehouse_id),
      from_warehouse_id: null,
      from_warehouse_name: null,
      to_warehouse_id: t.to_warehouse_id,
      to_warehouse_name: whName(t.to_warehouse_id),
      remark: `库存调拨 ${t.transfer_no}：调入`,
    });
    if (t.status !== "reversed") continue;
    const revDate = t.reversed_at?.slice(0, 10) ?? t.business_date;
    rows.push({
      ...base,
      id: -(5_000_000 + t.id * 2),
      kind: "out",
      signed_01kg: -t.weight_01kg,
      weight_01kg: t.weight_01kg,
      order_id: null,
      order_no: null,
      outbound_id: null,
      outbound_no: null,
      warehouse_id: t.to_warehouse_id,
      warehouse_name: whName(t.to_warehouse_id),
      from_warehouse_id: t.to_warehouse_id,
      from_warehouse_name: whName(t.to_warehouse_id),
      to_warehouse_id: null,
      to_warehouse_name: null,
      business_date: revDate,
      operated_at: t.reversed_at ?? t.operated_at,
      operator_name: t.reversed_by_name ?? t.operator_name,
      reversal_of_id: -(4_000_000 + t.id * 2 + 1),
      remark: `红冲调拨 ${t.transfer_no}：冲销调入`,
      reversal_of_kind: "in",
    });
    rows.push({
      ...base,
      id: -(5_000_000 + t.id * 2 + 1),
      kind: "in",
      signed_01kg: t.weight_01kg,
      weight_01kg: t.weight_01kg,
      order_id: null,
      order_no: null,
      outbound_id: null,
      outbound_no: null,
      warehouse_id: t.from_warehouse_id,
      warehouse_name: whName(t.from_warehouse_id),
      from_warehouse_id: null,
      from_warehouse_name: null,
      to_warehouse_id: t.from_warehouse_id,
      to_warehouse_name: whName(t.from_warehouse_id),
      business_date: revDate,
      operated_at: t.reversed_at ?? t.operated_at,
      operator_name: t.reversed_by_name ?? t.operator_name,
      reversal_of_id: -(4_000_000 + t.id * 2),
      remark: `红冲调拨 ${t.transfer_no}：冲销调出`,
      reversal_of_kind: "out",
    });
  }
  return rows;
}

function transferSnapshot(t: TransferRow): StockTransferDetail {
  return {
    ...t,
    movements: transferMoves().filter((m) => m.transfer_id === t.id).sort((a, b) => a.id - b.id),
  };
}

function requireActiveWarehouse(id: number, side: string): string {
  const wh = warehouses.find((w) => w.id === id);
  if (!wh) throw new Error(`${side}仓房不存在，请重新选择`);
  if (wh.is_active !== 1) throw new Error(`${side}仓房「${wh.name}」已停用，不能参与调拨`);
  return wh.name;
}

/** 真实日历校验：2025-02-30 这类不存在的日期必须拒（与 `stock_transfer.rs` 的 chrono 解析同口径）。 */
function isValidDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(y, mo - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

export function createStockTransfer(i: StockTransferCreateInput): StockTransferDetail {
  const requestId = i.request_id.trim();
  if (!requestId) throw new Error("请求标识缺失，请关闭弹窗重新打开后再试");
  const businessDate = i.business_date.trim();
  if (!isValidDate(businessDate)) throw new Error("调拨日期无效，格式应为 YYYY-MM-DD 且是真实存在的日期");
  if (businessDate > dateKey(TODAY)) throw new Error(`调拨日期 ${businessDate} 晚于今天，不能往未来记账`);
  if (i.from_warehouse_id === i.to_warehouse_id) throw new Error("调出仓房与调入仓房不能相同");
  if (i.weight_01kg <= 0) throw new Error("调拨重量必须大于 0");
  const fromName = requireActiveWarehouse(i.from_warehouse_id, "调出");
  const toName = requireActiveWarehouse(i.to_warehouse_id, "调入");
  const v = varieties.find((x) => x.id === i.variety_id);
  if (!v) throw new Error("调拨商品不存在，请重新选择");
  if (v.is_active !== 1) throw new Error(`商品「${v.name}」已停用，不能参与调拨`);

  // 幂等：先按请求标识找已成功操作，与 `stock_transfer.rs::create` 同口径
  const prior = transfers.find((t) => t.request_id === requestId);
  if (prior) {
    const same =
      prior.business_date === businessDate &&
      prior.from_warehouse_id === i.from_warehouse_id &&
      prior.to_warehouse_id === i.to_warehouse_id &&
      prior.variety_id === i.variety_id &&
      prior.weight_01kg === i.weight_01kg &&
      (prior.remark ?? "") === (i.remark?.trim() ?? "");
    if (same) return transferSnapshot(prior);
    throw new Error(
      `请求标识已用于调拨单 ${prior.transfer_no}（${prior.from_warehouse_name} ${tonText(prior.weight_01kg)} 吨），不能用它提交另一张内容不同的单；请重新打开弹窗生成新请求`,
    );
  }

  const available = available01kg(i.from_warehouse_id, i.variety_id);
  if (available < i.weight_01kg) {
    throw new Error(
      `${fromName}${v.name}当前可用 ${tonText(Math.max(available, 0))} 吨，无法调出 ${tonText(i.weight_01kg)} 吨`,
    );
  }

  const keeper = KEEPERS[0] ?? users[0];
  const now = isoOf(new Date());
  const row: TransferRow = {
    id: transferSeq + 100000,
    request_id: requestId,
    transfer_no: nextTransferNo(businessDate),
    business_date: businessDate,
    from_warehouse_id: i.from_warehouse_id,
    from_warehouse_name: fromName,
    to_warehouse_id: i.to_warehouse_id,
    to_warehouse_name: toName,
    variety_id: i.variety_id,
    variety_name: v.name,
    weight_01kg: i.weight_01kg,
    status: "done",
    remark: i.remark?.trim() || null,
    operator_id: keeper.id,
    operator_name: keeper.display_name,
    operated_at: now,
    reverse_reason: null,
    reversed_by: null,
    reversed_by_name: null,
    reversed_at: null,
    reverse_request_id: null,
  };
  transfers.push(row);
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "stock.transfer.create",
    entity: "stock_transfer",
    entity_no: row.transfer_no,
    reason: `从 ${fromName} 调出 ${v.name} ${tonText(i.weight_01kg)} 吨至 ${toName}（${businessDate}）`,
    authorized_by: null,
    result: "ok",
  });
  return transferSnapshot(row);
}

export function listStockTransfers(f: StockTransferFilters = {}): StockTransferPage {
  const rows = transfers
    .filter((t) => (f.warehouse_id ? t.from_warehouse_id === f.warehouse_id || t.to_warehouse_id === f.warehouse_id : true))
    .filter((t) => (f.variety_id ? t.variety_id === f.variety_id : true))
    .filter((t) => (f.date_from ? t.business_date >= f.date_from! : true))
    .filter((t) => (f.date_to ? t.business_date <= f.date_to! : true))
    .sort((a, b) => (a.operated_at < b.operated_at ? 1 : a.operated_at > b.operated_at ? -1 : b.id - a.id));
  const page = f.page ?? 1;
  const size = f.page_size ?? 50;
  return { rows: rows.slice((page - 1) * size, page * size), total: rows.length };
}

export function getStockTransfer(id: number): StockTransferDetail | null {
  const t = transfers.find((x) => x.id === id);
  return t ? transferSnapshot(t) : null;
}

export function reverseStockTransfer(i: StockTransferReverseInput): StockTransferDetail {
  const requestId = i.request_id.trim();
  if (!requestId) throw new Error("请求标识缺失，请关闭弹窗重新打开后再试");
  const reason = i.reason.trim();
  if (!reason) throw new Error("红冲原因必须填写，这张单为什么不算了，审计要看得懂");
  const t = transfers.find((x) => x.id === i.transfer_id);
  if (!t) throw new Error("调拨单不存在");

  // 幂等先于状态闸门：同请求重试（单已 reversed）走这里取回结果，而不是被"已红冲"拦下。
  // 跨单检索 reverse_request_id（与 `stock_transfer.rs::reverse` 的按标识回查同口径）：
  // 原因一致才取回；换原因/别的单 → 拒。
  const byReq = transfers.find((x) => x.reverse_request_id === requestId);
  if (byReq) {
    if (byReq.id !== t.id) {
      throw new Error("请求标识已用于另一张调拨单的红冲，不能复用；请重新打开弹窗生成新请求");
    }
    if ((byReq.reverse_reason ?? "") !== reason) {
      throw new Error("请求标识已用于本单红冲，但原因与已落账的不一致，不能复用；请重新打开弹窗生成新请求");
    }
    return transferSnapshot(byReq);
  }
  if (t.status === "reversed") throw new Error("本单已红冲，不能再次红冲");

  const available = available01kg(t.to_warehouse_id, t.variety_id);
  if (available < t.weight_01kg) {
    const gap = t.weight_01kg - Math.max(available, 0);
    throw new Error(
      `${t.to_warehouse_name}${t.variety_name}当前可用 ${tonText(Math.max(available, 0))} 吨，无法红冲调出 ${tonText(t.weight_01kg)} 吨（缺口 ${tonText(gap)} 吨）`,
    );
  }

  const keeper = KEEPERS[0] ?? users[0];
  const now = isoOf(new Date());
  Object.assign(t, {
    status: "reversed" as const,
    reverse_request_id: requestId,
    reverse_reason: reason,
    reversed_by: keeper.id,
    reversed_by_name: keeper.display_name,
    reversed_at: now,
  });
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "stock.transfer.reverse",
    entity: "stock_transfer",
    entity_no: t.transfer_no,
    reason: `红冲 ${t.transfer_no} ${t.variety_name}：从 ${t.to_warehouse_name} 冲回 ${tonText(t.weight_01kg)} 吨至 ${t.from_warehouse_name}；原因：${reason}`,
    authorized_by: null,
    result: "ok",
  });
  return transferSnapshot(t);
}

/* ------------------------------------------------------------------ 库存盘点与损耗（0062）
 *
 * 与 `stock_count.rs` / `stock_loss.rs` 同语义、同短句：
 *  · 盘点只记差额（盘盈 in / 盘亏 out / 账平零条流水），确认日期恒为系统当天；
 *  · 损耗一张单一条 out，`before_after` 的损耗量由「前重 − 后重」现算；
 *  · 库存版本（revision）从 mock 自己的流水/待入账/单据状态派生，规则与真库指纹
 *    一致：流水增改删、待入账变化、同格盘点/损耗单据都会掀动它，旧弹窗过不了闸。
 * 派生流水 id 取负号段（6M/8M），避开磅单/期初/出库/调拨已占的号位。
 */

interface CountRow extends StockCountRow {
  request_id: string;
  reverse_request_id: string | null;
  revision: string;
}

interface LossRow extends StockLossRow {
  request_id: string;
  reverse_request_id: string | null;
  revision: string;
}

let countSeq = 1;
const counts: CountRow[] = [];
let lossSeq = 1;
const losses: LossRow[] = [];

/** 独立取号（与调拨同款号面：站码+年月+流水），盘点 PD、损耗 SH 各自计数。 */
const nextCountNo = (d: string) => `01${d.slice(0, 7).replace("-", "")}${pad(3000 + countSeq++, 6)}`;
const nextLossNo = (d: string) => `01${d.slice(0, 7).replace("-", "")}${pad(4000 + lossSeq++, 6)}`;

const LOSS_TYPE_LABEL: Record<StockLossType, string> = {
  drying: "烘干损耗",
  sunning: "晾晒损耗",
  screening: "筛选除杂",
  natural: "自然损耗",
  mold: "霉变报损",
  transport: "运输损耗",
  other: "其他损耗",
};

/** 与 `stock::inventory_revision` 同构的版本指纹（真库按库内聚合，这里按 mock 状态现算）。
 *  rv2 起单据分量并入 MAX(reversed_at)：账平盘点红冲不动流水、不动制单时间，
 *  少了这个分量，红冲前打开的旧盘点弹窗仍能按旧版本过账（复查 §6.3）。 */
function mockRevision(wh: number, varId: number): string {
  const cell = allMoves().filter((m) => m.warehouse_id === wh && m.variety_id === varId);
  const sum = cell.reduce((s, m) => s + m.signed_01kg, 0);
  const maxAt = cell.reduce((a, m) => (m.operated_at > a ? m.operated_at : a), "");
  const pend = orders.filter(
    (o) =>
      o.warehouse_id === wh &&
      o.variety_id === varId &&
      o.reversed_order_id == null &&
      o.net_weight_01kg != null &&
      ["gross_weighed", "tare_weighed", "reweigh", "to_settle"].includes(o.status),
  );
  const pendSum = pend.reduce((s, o) => s + (o.net_weight_01kg ?? 0), 0);
  const cs = counts.filter((c) => c.warehouse_id === wh && c.variety_id === varId);
  const ls = losses.filter((l) => l.warehouse_id === wh && l.variety_id === varId);
  const maxId = (rows: { id: number }[]) => rows.reduce((a, r) => Math.max(a, r.id), 0);
  const maxStr = (xs: (string | null | undefined)[]) => xs.reduce<string>((a, x) => (x != null && x > a ? x : a), "");
  // 第四分量用 |id| 之和（mock 派生行是负 id）：删除再补回也能掀动指纹，与真库 MAX(id) 同效
  const idMix = cell.reduce((s, m) => s + Math.abs(m.id), 0);
  return (
    `rv2:${cell.length}:${sum}:${idMix}:${maxAt}` +
    `|p:${pend.length}:${pendSum}:${maxId(pend)}` +
    `|c:${cs.length}:${maxId(cs)}:${maxStr(cs.map((c) => c.operated_at))}:${maxStr(cs.map((c) => c.reversed_at))}` +
    `|l:${ls.length}:${maxId(ls)}:${maxStr(ls.map((l) => l.operated_at))}:${maxStr(ls.map((l) => l.reversed_at))}`
  );
}

export function stockSnapshot(warehouseId: number, varietyId: number): StockSnapshot {
  return {
    warehouse_id: warehouseId,
    variety_id: varietyId,
    balance_01kg: available01kg(warehouseId, varietyId),
    pending_in_01kg: pendingInByCell().get(`${warehouseId}|${varietyId}`) ?? 0,
    revision: mockRevision(warehouseId, varietyId),
    fetched_at: isoOf(new Date()),
  };
}

/** 盘点派生流水：有差额一条原行，红冲再补一条反向行。 */
function countMoves(): StockMovementRow[] {
  const whName = (id: number) => warehouses.find((w) => w.id === id)?.name ?? null;
  const rows: StockMovementRow[] = [];
  for (const c of counts) {
    if (c.diff_01kg === 0) continue;
    const base = {
      order_id: null,
      order_no: null,
      outbound_id: null,
      outbound_no: null,
      party_id: null,
      party_name: null,
      variety_id: c.variety_id,
      variety_name: c.variety_name,
      grade: null,
      amount_fen: null,
      warehouse_id: c.warehouse_id,
      warehouse_name: whName(c.warehouse_id),
      from_warehouse_id: null as number | null,
      from_warehouse_name: null as string | null,
      to_warehouse_id: null as number | null,
      to_warehouse_name: null as string | null,
      transfer_id: null,
      transfer_no: null,
      count_id: c.id,
      count_no: c.count_no,
      loss_id: null,
      loss_no: null,
      processing_id: null,
      processing_no: null,
      reversal_of_kind: null,
    };
    if (c.diff_01kg > 0) {
      rows.push({
        ...base,
        id: -(6_000_000 + c.id),
        kind: "in",
        signed_01kg: c.diff_01kg,
        weight_01kg: c.diff_01kg,
        to_warehouse_id: c.warehouse_id,
        to_warehouse_name: whName(c.warehouse_id),
        business_date: c.business_date,
        operated_at: c.operated_at,
        operator_name: c.operator_name,
        reversal_of_id: null,
        remark: `库存盘点 ${c.count_no}：盘盈`,
      });
    } else {
      rows.push({
        ...base,
        id: -(6_000_000 + c.id),
        kind: "out",
        signed_01kg: c.diff_01kg,
        weight_01kg: -c.diff_01kg,
        from_warehouse_id: c.warehouse_id,
        from_warehouse_name: whName(c.warehouse_id),
        business_date: c.business_date,
        operated_at: c.operated_at,
        operator_name: c.operator_name,
        reversal_of_id: null,
        remark: `库存盘点 ${c.count_no}：盘亏`,
      });
    }
    if (c.status !== "reversed") continue;
    const revDate = c.reversed_at?.slice(0, 10) ?? c.business_date;
    if (c.diff_01kg > 0) {
      rows.push({
        ...base,
        id: -(6_500_000 + c.id),
        kind: "out",
        signed_01kg: -c.diff_01kg,
        weight_01kg: c.diff_01kg,
        from_warehouse_id: c.warehouse_id,
        from_warehouse_name: whName(c.warehouse_id),
        business_date: revDate,
        operated_at: c.reversed_at ?? c.operated_at,
        operator_name: c.reversed_by_name ?? c.operator_name,
        reversal_of_id: -(6_000_000 + c.id),
        remark: `红冲盘点 ${c.count_no}：冲销盘盈`,
        reversal_of_kind: "in",
      });
    } else {
      rows.push({
        ...base,
        id: -(6_500_000 + c.id),
        kind: "in",
        signed_01kg: -c.diff_01kg,
        weight_01kg: -c.diff_01kg,
        to_warehouse_id: c.warehouse_id,
        to_warehouse_name: whName(c.warehouse_id),
        business_date: revDate,
        operated_at: c.reversed_at ?? c.operated_at,
        operator_name: c.reversed_by_name ?? c.operator_name,
        reversal_of_id: -(6_000_000 + c.id),
        remark: `红冲盘点 ${c.count_no}：冲销盘亏`,
        reversal_of_kind: "out",
      });
    }
  }
  return rows;
}

/** 损耗派生流水：确认一条 out，红冲一条 in。 */
function lossMoves(): StockMovementRow[] {
  const whName = (id: number) => warehouses.find((w) => w.id === id)?.name ?? null;
  const rows: StockMovementRow[] = [];
  for (const l of losses) {
    const base = {
      order_id: null,
      order_no: null,
      outbound_id: null,
      outbound_no: null,
      party_id: null,
      party_name: null,
      variety_id: l.variety_id,
      variety_name: l.variety_name,
      grade: null,
      amount_fen: null,
      warehouse_id: l.warehouse_id,
      warehouse_name: whName(l.warehouse_id),
      from_warehouse_id: null as number | null,
      from_warehouse_name: null as string | null,
      to_warehouse_id: null as number | null,
      to_warehouse_name: null as string | null,
      transfer_id: null,
      transfer_no: null,
      count_id: null,
      count_no: null,
      loss_id: l.id,
      loss_no: l.loss_no,
      processing_id: null,
      processing_no: null,
      reversal_of_kind: null,
    };
    rows.push({
      ...base,
      id: -(8_000_000 + l.id),
      kind: "out",
      signed_01kg: -l.loss_01kg,
      weight_01kg: l.loss_01kg,
      from_warehouse_id: l.warehouse_id,
      from_warehouse_name: whName(l.warehouse_id),
      business_date: l.business_date,
      operated_at: l.operated_at,
      operator_name: l.operator_name,
      reversal_of_id: null,
      remark: `库存损耗 ${l.loss_no}：${LOSS_TYPE_LABEL[l.loss_type]}`,
    });
    if (l.status !== "reversed") continue;
    rows.push({
      ...base,
      id: -(8_500_000 + l.id),
      kind: "in",
      signed_01kg: l.loss_01kg,
      weight_01kg: l.loss_01kg,
      to_warehouse_id: l.warehouse_id,
      to_warehouse_name: whName(l.warehouse_id),
      business_date: l.reversed_at?.slice(0, 10) ?? l.business_date,
      operated_at: l.reversed_at ?? l.operated_at,
      operator_name: l.reversed_by_name ?? l.operator_name,
      reversal_of_id: -(8_000_000 + l.id),
      remark: `红冲损耗 ${l.loss_no}：损耗回仓`,
      reversal_of_kind: "out",
    });
  }
  return rows;
}

function countSnapshot(c: CountRow): StockCountDetail {
  return { ...c, movements: countMoves().filter((m) => m.count_id === c.id).sort((a, b) => a.id - b.id) };
}

function lossSnapshot(l: LossRow): StockLossDetail {
  return { ...l, movements: lossMoves().filter((m) => m.loss_id === l.id).sort((a, b) => a.id - b.id) };
}

function requireCountableWarehouse(id: number): string {
  const wh = warehouses.find((w) => w.id === id);
  if (!wh) throw new Error("仓房不存在，请重新选择");
  if (wh.is_active !== 1) throw new Error(`仓房「${wh.name}」已停用，不能盘点；如需处理其历史库存请先让站长核查`);
  return wh.name;
}

function requireCountableVariety(id: number): string {
  const v = varieties.find((x) => x.id === id);
  if (!v) throw new Error("商品不存在，请重新选择");
  if (v.is_active !== 1) throw new Error(`商品「${v.name}」已停用，不能盘点`);
  return v.name;
}

export function createStockCount(i: StockCountCreateInput): StockCountDetail {
  const requestId = i.request_id.trim();
  if (!requestId) throw new Error("请求标识缺失，请关闭弹窗重新打开后再试");
  if (i.counted_01kg < 0) throw new Error("实盘重量不能为负数；这一仓这个商品什么都没盘到就填 0");
  const whName = requireCountableWarehouse(i.warehouse_id);
  const varName = requireCountableVariety(i.variety_id);

  const prior = counts.find((c) => c.request_id === requestId);
  if (prior) {
    const same =
      prior.warehouse_id === i.warehouse_id &&
      prior.variety_id === i.variety_id &&
      prior.counted_01kg === i.counted_01kg &&
      prior.pending_excluded === (i.pending_excluded ? 1 : 0) &&
      (prior.diff_reason ?? "") === (i.diff_reason?.trim() ?? "") &&
      (prior.remark ?? "") === (i.remark?.trim() ?? "");
    if (same) return countSnapshot(prior);
    throw new Error(
      `请求标识已用于盘点单 ${prior.count_no}（${prior.warehouse_name} ${prior.variety_name} 实盘 ${tonText(prior.counted_01kg)} 吨），不能用它提交另一张内容不同的单；请重新打开弹窗生成新请求`,
    );
  }

  const snap = stockSnapshot(i.warehouse_id, i.variety_id);
  if (!i.revision) throw new Error("缺少库存版本，弹窗取数可能失败；请关闭后重新打开");
  if (i.revision !== snap.revision) {
    throw new Error(`库存自取数后已变化，当前账面 ${tonText(snap.balance_01kg)} 吨，不能沿用旧实盘数过账；请重新核对库存并重新填写实盘重量`);
  }
  const book = snap.balance_01kg;
  const pending = snap.pending_in_01kg;
  if (pending > 0 && !i.pending_excluded) {
    throw new Error(
      `该仓该商品还有 ${tonText(pending)} 吨待入账：实盘重量请排除这部分，或勾选「实盘已排除待入账粮食」再确认；无法分开称量时先完成入账再盘点`,
    );
  }
  const diff = i.counted_01kg - book;
  const reason = i.diff_reason?.trim() || null;
  if (diff !== 0 && !reason) {
    throw new Error(diff > 0 ? "盘盈必须填写差异原因：多出来的粮从哪来的，审计要看得懂" : "盘亏必须填写差异原因：少掉的粮去哪了，审计要看得懂");
  }
  // 演示登录是站长（`station_master`），负账面只需核查说明；权限口径与真库同短句
  if (book < 0 && !reason) {
    throw new Error(`账面为负时必须填写核查说明：这格负数是怎么核实出来的`);
  }

  const biz = dateKey(TODAY); // 盘点日期恒为系统当天（§6.1）
  const now = isoOf(new Date());
  const keeper = KEEPERS[0] ?? users[0];
  const row: CountRow = {
    id: 100000 + countSeq,
    request_id: requestId,
    reverse_request_id: null,
    revision: snap.revision,
    count_no: nextCountNo(biz),
    business_date: biz,
    warehouse_id: i.warehouse_id,
    warehouse_name: whName,
    variety_id: i.variety_id,
    variety_name: varName,
    book_01kg: book,
    pending_in_01kg: pending,
    pending_excluded: i.pending_excluded ? 1 : 0,
    counted_01kg: i.counted_01kg,
    diff_01kg: diff,
    diff_reason: reason,
    status: "done",
    remark: i.remark?.trim() || null,
    operator_id: keeper.id,
    operator_name: keeper.display_name,
    operated_at: now,
    reverse_reason: null,
    reversed_by: null,
    reversed_by_name: null,
    reversed_at: null,
  };
  counts.push(row);
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "stock.count.create",
    entity: "stock_count",
    entity_no: row.count_no,
    reason:
      `盘点 ${whName} ${varName}：账面 ${tonText(book)} 吨，实盘 ${tonText(i.counted_01kg)} 吨，` +
      (diff > 0 ? `盘盈 ${tonText(diff)} 吨` : diff < 0 ? `盘亏 ${tonText(-diff)} 吨` : "账实相符") +
      `（${biz}）`,
    authorized_by: null,
    result: "ok",
  });
  return countSnapshot(row);
}

export function listStockCounts(f: StockCountFilters = {}): StockCountPage {
  const rows = counts
    .filter((c) => (f.warehouse_id ? c.warehouse_id === f.warehouse_id : true))
    .filter((c) => (f.variety_id ? c.variety_id === f.variety_id : true))
    .filter((c) => (f.date_from ? c.business_date >= f.date_from! : true))
    .filter((c) => (f.date_to ? c.business_date <= f.date_to! : true))
    .filter((c) => {
      const r = f.result;
      if (!r || r === "all") return true;
      if (r === "gain") return c.diff_01kg > 0;
      if (r === "loss") return c.diff_01kg < 0;
      return c.diff_01kg === 0;
    })
    .filter((c) => (f.status && f.status !== "all" ? c.status === f.status : true))
    .filter((c) => (f.diff_abs_01kg != null ? Math.abs(c.diff_01kg) === f.diff_abs_01kg : true))
    .sort((a, b) => (a.operated_at < b.operated_at ? 1 : a.operated_at > b.operated_at ? -1 : b.id - a.id));
  const active = rows.filter((c) => c.status === "done");
  const page = f.page ?? 1;
  const size = f.page_size ?? 50;
  return {
    rows: rows.slice((page - 1) * size, page * size),
    total: rows.length,
    gain_01kg: active.reduce((s, c) => s + Math.max(c.diff_01kg, 0), 0),
    loss_01kg: active.reduce((s, c) => s + Math.max(-c.diff_01kg, 0), 0),
  };
}

export function getStockCount(id: number): StockCountDetail | null {
  const c = counts.find((x) => x.id === id);
  return c ? countSnapshot(c) : null;
}

export function reverseStockCount(i: StockCountReverseInput): StockCountDetail {
  const requestId = i.request_id.trim();
  if (!requestId) throw new Error("请求标识缺失，请关闭弹窗重新打开后再试");
  const reason = i.reason.trim();
  if (!reason) throw new Error("红冲原因必须填写，这张盘点为什么不算了，审计要看得懂");
  const c = counts.find((x) => x.id === i.count_id);
  if (!c) throw new Error("盘点单不存在");
  // 幂等先于状态闸门：同请求重试（单已 reversed）取回原结果；同标识换原因或挪给他单要拒。
  // 顺序与 `stock_count.rs::reverse` 一致（复查 §6：先按 reverse_request_id 找回，再拦已红冲）
  const byReq = counts.find((x) => x.reverse_request_id === requestId);
  if (byReq) {
    if (byReq.id !== c.id) {
      throw new Error("请求标识已用于另一张盘点单的红冲，不能复用；请重新打开弹窗生成新请求");
    }
    if ((byReq.reverse_reason ?? "") !== reason) {
      throw new Error("请求标识已用于本单红冲，但原因与已落账的不一致，不能复用；请重新打开弹窗生成新请求");
    }
    return countSnapshot(byReq);
  }
  if (c.status === "reversed") throw new Error("本单已红冲，不能再次红冲");
  const later = counts
    .filter((x) => x.id !== c.id && x.warehouse_id === c.warehouse_id && x.variety_id === c.variety_id && x.status === "done" && (x.operated_at > c.operated_at || (x.operated_at === c.operated_at && x.id > c.id)))
    .sort((a, b) => (a.operated_at < b.operated_at ? 1 : -1))[0];
  if (later) {
    throw new Error(`${c.warehouse_name} ${c.variety_name}后面已有更新的盘点单 ${later.count_no}：先红冲最近的那张，不能拆掉它的基准`);
  }
  if (c.diff_01kg > 0) {
    const available = available01kg(c.warehouse_id, c.variety_id);
    if (available < c.diff_01kg) {
      const gap = c.diff_01kg - Math.max(available, 0);
      throw new Error(
        `${c.warehouse_name}${c.variety_name}当前可用 ${tonText(Math.max(available, 0))} 吨，无法冲回盘盈 ${tonText(c.diff_01kg)} 吨（缺口 ${tonText(gap)} 吨）`,
      );
    }
  }
  const keeper = KEEPERS[0] ?? users[0];
  const now = isoOf(new Date());
  Object.assign(c, {
    status: "reversed" as const,
    reverse_request_id: requestId,
    reverse_reason: reason,
    reversed_by: keeper.id,
    reversed_by_name: keeper.display_name,
    reversed_at: now,
  });
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "stock.count.reverse",
    entity: "stock_count",
    entity_no: c.count_no,
    reason: `红冲盘点 ${c.count_no}：${c.warehouse_name} ${c.variety_name}（账面 ${tonText(c.book_01kg)} 吨，实盘 ${tonText(c.counted_01kg)} 吨）；原因：${reason}`,
    authorized_by: null,
    result: "ok",
  });
  return countSnapshot(c);
}

/* --------------------------------------------------------------------- 损耗单（0062） */

function requireLossWarehouse(id: number): string {
  const wh = warehouses.find((w) => w.id === id);
  if (!wh) throw new Error("仓房不存在，请重新选择");
  if (wh.is_active !== 1) throw new Error(`仓房「${wh.name}」已停用，不能登记损耗`);
  return wh.name;
}

function requireLossVariety(id: number): string {
  const v = varieties.find((x) => x.id === id);
  if (!v) throw new Error("商品不存在，请重新选择");
  if (v.is_active !== 1) throw new Error(`商品「${v.name}」已停用，不能登记损耗`);
  return v.name;
}

const isLossType = (t: string): t is StockLossType => t in LOSS_TYPE_LABEL;
const isLossMode = (m: string): m is StockLossCalcMode => m === "before_after" || m === "direct";

export function createStockLoss(i: StockLossCreateInput): StockLossDetail {
  const requestId = i.request_id.trim();
  if (!requestId) throw new Error("请求标识缺失，请关闭弹窗重新打开后再试");
  const biz = i.business_date.trim();
  if (!isValidDate(biz)) throw new Error("业务日期无效，格式应为 YYYY-MM-DD 且是真实存在的日期");
  if (biz > dateKey(TODAY)) throw new Error(`业务日期 ${biz} 晚于今天，不能往未来记账`);
  const whName = requireLossWarehouse(i.warehouse_id);
  const varName = requireLossVariety(i.variety_id);
  if (!isLossType(i.loss_type)) throw new Error("损耗类型不在值域内，请重新选择");
  if (!isLossMode(i.calc_mode)) throw new Error("计算方式不在值域内，请重新选择");

  const prior = losses.find((l) => l.request_id === requestId);
  if (prior) {
    // direct 模式的载荷就是损耗量本身——漏比它，同号「2 吨改 3 吨」会被当成同内容取回原单（与真库 same_content 同式）
    const same =
      prior.business_date === biz &&
      prior.warehouse_id === i.warehouse_id &&
      prior.variety_id === i.variety_id &&
      prior.loss_type === i.loss_type &&
      prior.calc_mode === i.calc_mode &&
      (prior.calc_mode !== "direct" || prior.loss_01kg === (i.loss_01kg ?? null)) &&
      prior.before_weight_01kg === (i.before_weight_01kg ?? null) &&
      prior.after_weight_01kg === (i.after_weight_01kg ?? null) &&
      prior.moisture_before === (i.moisture_before ?? null) &&
      prior.moisture_after === (i.moisture_after ?? null) &&
      (prior.remark ?? "") === (i.remark?.trim() ?? "");
    if (same) return lossSnapshot(prior);
    throw new Error(
      `请求标识已用于损耗单 ${prior.loss_no}（${prior.warehouse_name} ${prior.variety_name} 损耗 ${tonText(prior.loss_01kg)} 吨），不能用它提交另一张内容不同的单；请重新打开弹窗生成新请求`,
    );
  }

  const remark = i.remark?.trim() || null;
  if (i.loss_type === "other" && !remark) throw new Error("损耗类型选「其他」时必须填写说明：这次损耗到底是什么");

  let before: number | null = null;
  let after: number | null = null;
  let loss: number;
  if (i.calc_mode === "before_after") {
    if (i.before_weight_01kg == null) throw new Error("前后重量计算必须填作业前重量");
    if (i.after_weight_01kg == null) throw new Error("前后重量计算必须填作业后重量");
    if (i.before_weight_01kg <= 0) throw new Error("作业前重量必须大于 0；什么都没作业就不要登记损耗");
    if (i.after_weight_01kg < 0) throw new Error("作业后重量不能为负");
    if (i.after_weight_01kg >= i.before_weight_01kg) throw new Error("作业后重量必须小于作业前重量；没有减少就没有损耗，请先核查是否填反");
    before = i.before_weight_01kg;
    after = i.after_weight_01kg;
    loss = before - after;
  } else {
    if (i.loss_01kg == null) throw new Error("直接登记损耗量时必须填写损耗重量");
    if (i.loss_01kg <= 0) throw new Error("损耗重量必须大于 0；没有损耗就不要登记");
    loss = i.loss_01kg;
  }
  const moistureGate = (m: number | null | undefined, side: string): number | null => {
    if (m == null) return null;
    if (i.loss_type !== "drying" && i.loss_type !== "sunning") throw new Error(`只有烘干、晾晒可以记录${side}水分；其他类型请直接清空`);
    if (m < 0 || m > 100 || !Number.isFinite(m)) throw new Error(`${side}水分必须在 0% 到 100% 之间`);
    return m;
  };
  const moBefore = moistureGate(i.moisture_before, "作业前");
  const moAfter = moistureGate(i.moisture_after, "作业后");

  const snap = stockSnapshot(i.warehouse_id, i.variety_id);
  if (!i.revision) throw new Error("缺少库存版本，弹窗取数可能失败；请关闭后重新打开");
  if (i.revision !== snap.revision) {
    throw new Error(`库存自取数后已变化，当前账面 ${tonText(snap.balance_01kg)} 吨，无法按旧数值扣减；请重新核对库存并重新确认`);
  }
  const available = snap.balance_01kg;
  if (available <= 0) {
    throw new Error(`${whName}${varName}当前可用 ${tonText(Math.max(available, 0))} 吨，没有已入账库存可以扣减；请先核实账面`);
  }
  if (before != null && before > available) {
    throw new Error(`${whName}${varName}当前可用 ${tonText(available)} 吨，作业前重量 ${tonText(before)} 吨超过了它；38 吨这类数字是本次作业后的产出重量，不是整仓库存`);
  }
  if (loss > available) {
    throw new Error(`${whName}${varName}当前可用 ${tonText(available)} 吨，无法扣减损耗 ${tonText(loss)} 吨`);
  }
  if (loss === available && !i.confirm_full) {
    throw new Error(`本次将扣光 ${whName}${varName} 全部 ${tonText(available)} 吨库存，请核对无误后勾选「确认全部损耗」再提交`);
  }

  const now = isoOf(new Date());
  const keeper = KEEPERS[0] ?? users[0];
  const row: LossRow = {
    id: 100000 + lossSeq,
    request_id: requestId,
    reverse_request_id: null,
    revision: snap.revision,
    loss_no: nextLossNo(biz),
    business_date: biz,
    warehouse_id: i.warehouse_id,
    warehouse_name: whName,
    variety_id: i.variety_id,
    variety_name: varName,
    loss_type: i.loss_type,
    calc_mode: i.calc_mode,
    before_weight_01kg: before,
    after_weight_01kg: after,
    loss_01kg: loss,
    moisture_before: moBefore,
    moisture_after: moAfter,
    balance_before_01kg: available,
    balance_after_01kg: available - loss,
    status: "done",
    remark,
    operator_id: keeper.id,
    operator_name: keeper.display_name,
    operated_at: now,
    reverse_reason: null,
    reversed_by: null,
    reversed_by_name: null,
    reversed_at: null,
  };
  losses.push(row);
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "stock.loss.create",
    entity: "stock_loss",
    entity_no: row.loss_no,
    reason: `登记${LOSS_TYPE_LABEL[i.loss_type]}：${whName} ${varName} 损耗 ${tonText(loss)} 吨（扣减后 ${tonText(available - loss)} 吨，${biz}）`,
    authorized_by: null,
    result: "ok",
  });
  return lossSnapshot(row);
}

export function listStockLosses(f: StockLossFilters = {}): StockLossPage {
  const rows = losses
    .filter((l) => (f.warehouse_id ? l.warehouse_id === f.warehouse_id : true))
    .filter((l) => (f.variety_id ? l.variety_id === f.variety_id : true))
    .filter((l) => (f.date_from ? l.business_date >= f.date_from! : true))
    .filter((l) => (f.date_to ? l.business_date <= f.date_to! : true))
    .filter((l) => (f.loss_type && f.loss_type !== "all" ? l.loss_type === f.loss_type : true))
    .filter((l) => (f.status && f.status !== "all" ? l.status === f.status : true))
    .filter((l) => (f.loss_01kg != null ? l.loss_01kg === f.loss_01kg : true))
    .sort((a, b) => (a.operated_at < b.operated_at ? 1 : a.operated_at > b.operated_at ? -1 : b.id - a.id));
  const page = f.page ?? 1;
  const size = f.page_size ?? 50;
  return {
    rows: rows.slice((page - 1) * size, page * size),
    total: rows.length,
    loss_sum_01kg: rows.filter((l) => l.status === "done").reduce((s, l) => s + l.loss_01kg, 0),
  };
}

export function getStockLoss(id: number): StockLossDetail | null {
  const l = losses.find((x) => x.id === id);
  return l ? lossSnapshot(l) : null;
}

export function reverseStockLoss(i: StockLossReverseInput): StockLossDetail {
  const requestId = i.request_id.trim();
  if (!requestId) throw new Error("请求标识缺失，请关闭弹窗重新打开后再试");
  const reason = i.reason.trim();
  if (!reason) throw new Error("红冲原因必须填写，这次损耗为什么不算了，审计要看得懂");
  const l = losses.find((x) => x.id === i.loss_id);
  if (!l) throw new Error("损耗单不存在");
  // 幂等先于状态闸门，顺序与 `stock_loss.rs::reverse` 一致（复查 §6）
  const byReq = losses.find((x) => x.reverse_request_id === requestId);
  if (byReq) {
    if (byReq.id !== l.id) {
      throw new Error("请求标识已用于另一张损耗单的红冲，不能复用；请重新打开弹窗生成新请求");
    }
    if ((byReq.reverse_reason ?? "") !== reason) {
      throw new Error("请求标识已用于本单红冲，但原因与已落账的不一致，不能复用；请重新打开弹窗生成新请求");
    }
    return lossSnapshot(byReq);
  }
  if (l.status === "reversed") throw new Error("本单已红冲，不能再次红冲");
  // 盘点与损耗是两本独立账，自增 id 互相不可比：同毫秒保守拦截（与真库 `operated_at >=` 同口径）
  const later = counts
    .filter((c) => c.warehouse_id === l.warehouse_id && c.variety_id === l.variety_id && c.status === "done" && c.operated_at >= l.operated_at)
    .sort((a, b) => (a.operated_at < b.operated_at ? 1 : a.operated_at > b.operated_at ? -1 : b.id - a.id))[0];
  if (later) {
    throw new Error(`${l.warehouse_name} ${l.variety_name}在这次损耗之后已有有效盘点单 ${later.count_no}：请先核实并红冲最近那张盘点，再冲这张损耗（按时间倒序处理）`);
  }
  const keeper = KEEPERS[0] ?? users[0];
  const now = isoOf(new Date());
  Object.assign(l, {
    status: "reversed" as const,
    reverse_request_id: requestId,
    reverse_reason: reason,
    reversed_by: keeper.id,
    reversed_by_name: keeper.display_name,
    reversed_at: now,
  });
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "stock.loss.reverse",
    entity: "stock_loss",
    entity_no: l.loss_no,
    reason: `红冲损耗 ${l.loss_no}：${l.warehouse_name} ${l.variety_name} 冲回 ${tonText(l.loss_01kg)} 吨；原因：${reason}`,
    authorized_by: null,
    result: "ok",
  });
  return lossSnapshot(l);
}

/* --------------------------------------------------------------------- 出库单据 */

let docSeq = 1;
const docs: OutboundOrder[] = [];
// 加工单存储（本节实现在文件末尾「加工业务 0065」）：声明必须前置到这里——
// seedDocs() 的警示判定会走 allMoves → processingMoves，const 若留在 seedDocs()
// 调用之后，模块求值期直接踩 TDZ（bun 冒烟逮到：ReferenceError: procs）。
let procSeq = 0;
let procLineSeq = 1;
const procs: ProcRow[] = [];

function nextNo(businessDate: string): string {
  const ym = businessDate.slice(0, 7).replace("-", "");
  return `CK01${ym}${pad(docSeq++, 6)}`;
}

const whName = (id: number) => warehouses.find((w) => w.id === id)?.name ?? "未知仓房";
const slotLabel = (id: number | null) =>
  id == null ? null : warehouses.flatMap((w) => w.slots).find((s) => s.id === id)?.label ?? null;
const vName = (id: number | null) => varieties.find((v) => v.id === id)?.name ?? null;
const pName = (id: number | null) => parties.find((p) => p.id === id)?.name ?? null;

function snapshot(d: OutboundOrder): OutboundOrder {
  return {
    ...d,
    warehouse_name: whName(d.warehouse_id),
    slot_label: slotLabel(d.slot_id),
    variety_name: vName(d.variety_id),
    party_name: pName(d.party_id),
  };
}

/** 制单/改单共同的校验，短句与 `outbound.rs::validate_save` 逐字一致。 */
function validate(i: OutboundSaveInput): {
  slot_id: number | null;
  grade: string | null;
  goods: number | null;
  net_weight_01kg: number | null;
  sale_mode: "weight" | "piece";
  piece_count: number | null;
  price_fen_per_piece: number | null;
  price_fen_per_ton: number | null;
  piece_weight_01kg: number | null;
  bag_type_id: number | null;
  bag_type_name: string | null;
} {
  if (!["sale", "record"].includes(i.kind)) {
    throw new Error(`单据类型「${i.kind}」不在值域内（sale 销售单 / record 登记出库单）`);
  }
  const wh = warehouses.find((w) => w.id === i.warehouse_id && w.is_active === 1);
  if (!wh) throw new Error("入库仓房不存在或已停用");
  let slotId: number | null = i.slot_id ?? null;
  if (slotId != null && !wh.slots.some((s) => s.id === slotId && s.is_active === 1)) {
    throw new Error("货位不存在或已停用，或不属于所选仓房");
  }
  if (i.variety_id == null) {
    throw new Error("必须指定商品：库存按 仓房 × 商品 记账，商品空的出库单结存对不上");
  }
  if (!varieties.some((v) => v.id === i.variety_id && v.is_active === 1)) {
    throw new Error("所选商品不存在或已停用，请改选在用商品");
  }
  const grade = i.grade?.trim() || null;
  if (grade) {
    const names = gradesForVariety(i.variety_id);
    if (!names.some((g) => g === grade)) {
      throw new Error(`等级「${grade}」不属于该商品（当前可选：${names.join(" / ")}）`);
    }
  }
  if (i.kind === "sale") {
    if (i.party_id == null) throw new Error("销售单必须选择客户档案，以便登记应收货款");
    const p = parties.find((x) => x.id === i.party_id);
    if (!p) throw new Error("客户档案不存在，请先新建客户档案");
    if (p.status !== "active") {
      throw new Error(`客户「${p.name}」档案已停用，不能开新销售单；确需出货请先启用该档案`);
    }
  }
  // 计量/计价模式（0066；0067 扩展袋型与登记出库）：weight 称重（缺省）| piece 按件/按袋。
  const sale_mode: "weight" | "piece" = i.sale_mode === "piece" ? "piece" : "weight";
  const piece_filled =
    i.piece_count != null || i.price_fen_per_piece != null || i.piece_weight_01kg != null || i.bag_type_id != null;
  if (sale_mode === "weight" && piece_filled) {
    throw new Error("称重计量不按件/按袋，件数（袋数）、袋型与件价请留空；要按件/按袋请在「计量方式」里选按件/按袋");
  }
  // 袋型：选了就按字典的固定单袋重量折算，前端传的 piece_weight_01kg 不作数
  const bag = i.bag_type_id != null ? bagTypes.find((b) => b.id === i.bag_type_id) : null;
  if (i.bag_type_id != null && !bag) {
    throw new Error("所选袋型不存在，请到「基础档案 › 袋型」新增或改选");
  }
  let piece_count: number | null = null;
  let price_fen_per_piece: number | null = null;
  let price_fen_per_ton: number | null = null;
  let piece_weight_01kg: number | null = null;
  if (sale_mode === "piece") {
    if (i.piece_count == null || i.piece_count <= 0) {
      throw new Error("按件/按袋出库必须填写件数（袋数）；拿不准多少件就走称重档过磅");
    }
    piece_count = i.piece_count;
    piece_weight_01kg = bag ? bag.weight_01kg : (i.piece_weight_01kg ?? null);
    if (piece_weight_01kg == null) {
      throw new Error("按件/按袋出库必须填写每件（每袋）折算重量：库存账按 0.1kg 扣，没有折算重量就对不上账");
    }
    if (piece_weight_01kg <= 0) {
      throw new Error("每件（每袋）折算重量必须大于 0；照包装标注或抽样称量的数填");
    }
    if (i.kind === "sale") {
      const hasP = i.price_fen_per_piece != null;
      const hasT = i.price_fen_per_ton != null;
      if (hasP && hasT) {
        throw new Error("按件/按袋销售只能选一种计价方式：按件（元/件、元/袋）或按公斤，请清空另一格");
      }
      if (!hasP && !hasT) {
        throw new Error("按件/按袋销售必须填写单价（按件/袋 或 按公斤），否则货款算不出来");
      }
      if (hasP) {
        if (i.price_fen_per_piece! <= 0) {
          throw new Error("件价（元/件、元/袋）必须大于 0；不收钱的出库请将单据类型改为登记出库单");
        }
        price_fen_per_piece = i.price_fen_per_piece!;
      } else {
        if (i.price_fen_per_ton! <= 0) {
          throw new Error("单价必须大于 0；不收钱的出库请将单据类型改为登记出库单并清空单价");
        }
        price_fen_per_ton = i.price_fen_per_ton!;
      }
    } else if (i.price_fen_per_piece != null || i.price_fen_per_ton != null) {
      throw new Error("登记出库不计价，单价请留空；如需计价，请将单据类型改为销售单");
    }
  } else {
    if (i.kind !== "sale" && i.price_fen_per_ton != null) {
      throw new Error("登记出库不计价，单价请留空；如需计价，请将单据类型改为销售单");
    }
    price_fen_per_ton = i.price_fen_per_ton ?? null;
  }
  // 按件/按袋档净重不收手填：由 件数（袋数） × 每件（每袋）折算重量 折算（后端同一段复算），库存账不分叉
  const net_weight_01kg =
    sale_mode === "piece" ? (piece_count as number) * (piece_weight_01kg as number) : (i.net_weight_01kg ?? null);
  if (net_weight_01kg != null && net_weight_01kg <= 0) {
    throw new Error("出库净重必须大于 0；这一车什么都没出就直接作废本单");
  }
  if (price_fen_per_ton != null && price_fen_per_ton <= 0) {
    throw new Error("单价必须大于 0；不收钱的出库请将单据类型改为登记出库单并清空单价");
  }
  const goods =
    i.kind === "sale"
      ? sale_mode === "piece"
        ? price_fen_per_piece != null
          ? (piece_count as number) * price_fen_per_piece
          : amountFen(net_weight_01kg as number, price_fen_per_ton as number)
        : net_weight_01kg != null && price_fen_per_ton != null
          ? amountFen(net_weight_01kg, price_fen_per_ton)
          : null
      : null;
  return {
    slot_id: slotId,
    grade,
    goods,
    net_weight_01kg,
    sale_mode,
    piece_count,
    price_fen_per_piece,
    price_fen_per_ton,
    piece_weight_01kg,
    bag_type_id: bag?.id ?? null,
    bag_type_name: bag?.name ?? null,
  };
}

/** 库存侧警示：账面不够也放行，只把算给你看的那句话留下。 */
function warningOf(warehouseId: number, varietyId: number | null, weight: number): string | null {
  const avail = available01kg(warehouseId, varietyId);
  if (avail >= weight) return null;
  return `${whName(warehouseId)} 账面结存 ${(avail / 10000).toFixed(2)} 吨，本次出库 ${(weight / 10000).toFixed(2)} 吨，超出 ${((weight - avail) / 10000).toFixed(2)} 吨（未结算的入仓量不计入账面，出库照常放行）`;
}

export function saveOutbound(i: OutboundSaveInput): OutboundOrder {
  const {
    slot_id,
    grade,
    goods,
    net_weight_01kg,
    sale_mode,
    piece_count,
    price_fen_per_piece,
    price_fen_per_ton,
    piece_weight_01kg,
    bag_type_id,
    bag_type_name,
  } = validate(i);
  const businessDate = i.business_date?.trim() || dateKey(TODAY);
  if (businessDate > dateKey(TODAY)) throw new Error(`业务日期 ${businessDate} 晚于今天，不能往未来记账`);
  const now = isoOf(new Date());
  const editor = i.order_no?.trim();
  if (!editor) {
    const keeper = KEEPERS[0] ?? users[0];
    const doc: OutboundOrder = {
      id: docSeq + 1000,
      order_no: nextNo(businessDate),
      business_date: businessDate,
      kind: i.kind,
      status: "draft",
      party_id: i.party_id ?? null,
      party_name: null,
      counterparty_label: i.counterparty_label?.trim() || null,
      variety_id: i.variety_id ?? null,
      variety_name: null,
      grade: grade as OutboundOrder["grade"],
      warehouse_id: i.warehouse_id,
      warehouse_name: "",
      slot_id,
      slot_label: null,
      vehicle_no: i.vehicle_no?.trim() || null,
      driver_name: i.driver_name?.trim() || null,
      net_weight_01kg,
      sale_mode,
      piece_count,
      price_fen_per_piece,
      piece_weight_01kg,
      bag_type_id,
      bag_type_name,
      weight_source: "manual",
      // 新建一律没上过磅：这两个字段只有称重捕获那条路会写（见 `captureOutbound`）
      gross_weight_01kg: null,
      tare_weight_01kg: null,
      price_fen_per_ton,
      goods_amount_fen: goods,
      // 草稿期一律 not_required：成为一笔应收发生在完成出库那一刻
      payment_status: "not_required",
      stock_warning: null,
      void_reason: null,
      remark: i.remark?.trim() || null,
      created_at: now,
      created_by: keeper.id,
      created_name: keeper.display_name,
      completed_at: null,
      completed_by: null,
      completed_name: null,
      updated_at: null,
    };
    docs.push(snapshot(doc));
    return doc;
  }
  const cur = docs.find((d) => d.order_no === editor);
  if (!cur) throw new Error("单据不存在，可能已被删除");
  if (cur.status !== "draft") {
    throw new Error(`本单已「${STATUS_LABEL[cur.status]}」，不能再改；要更正请走红冲后另开一张`);
  }
  // 与 `outbound.rs::save` 逐字同短句：上过磅的单，净重那一格不再接受手改（一份数只有一个来源）。
  if ((cur.gross_weight_01kg != null || cur.tare_weight_01kg != null) && i.net_weight_01kg !== cur.net_weight_01kg) {
    throw new Error("本单已过地磅，净重由毛重减皮重得出；要改重量请在详情页「地磅称重」里重新捕获（仪表离线可选手录）");
  }
  Object.assign(cur, {
    business_date: businessDate,
    kind: i.kind,
    party_id: i.party_id ?? null,
    counterparty_label: i.counterparty_label?.trim() || null,
    variety_id: i.variety_id ?? null,
    grade: grade as OutboundOrder["grade"],
    warehouse_id: i.warehouse_id,
    slot_id,
    vehicle_no: i.vehicle_no?.trim() || null,
    driver_name: i.driver_name?.trim() || null,
    net_weight_01kg,
    sale_mode,
    piece_count,
    price_fen_per_piece,
    piece_weight_01kg,
    bag_type_id,
    bag_type_name,
    price_fen_per_ton,
    goods_amount_fen: goods,
    remark: i.remark?.trim() || null,
    updated_at: now,
  });
  // 先算快照再落位：`docs[indexOf(cur)] = snapshot(cur)` 之后 `cur` 已经不在数组里了，
  // 紧接着再 `indexOf(cur)` 得到 -1，`docs[-1]` 是 undefined——`onSuccess` 里取
  // `row.order_no` 当场 TypeError，现象是"点保存修改没反应、弹一句英文报错"。
  // 桌面端走 `outbound_save`（Rust 回读整行）不受影响，所以这条只在浏览器预览里露。
  const saved = snapshot(cur);
  docs[docs.indexOf(cur)] = saved;
  return saved;
}

const STATUS_LABEL: Record<OutboundOrder["status"], string> = {
  draft: "草稿",
  done: "已出库",
  voided: "已作废",
  reversed: "已红冲",
};

export function completeOutbound(i: OutboundCompleteInput): OutboundOrder {
  const cur = docs.find((d) => d.order_no === i.order_no);
  if (!cur) throw new Error("单据不存在，可能已被删除");
  if (cur.status === "done") throw new Error("本单已完成出库，库存已扣，无需重复操作");
  if (cur.status !== "draft") {
    throw new Error(`本单当前为「${STATUS_LABEL[cur.status]}」，不能完成出库`);
  }
  const weight = cur.net_weight_01kg;
  if (weight == null || weight <= 0) throw new Error("请先填写净重，再完成单据并扣减库存");
  if (cur.variety_id == null) throw new Error("本单还没有商品，无法按 仓房 × 商品 扣库存");
  if (cur.kind === "sale") {
    if (cur.party_id == null) throw new Error("销售单必须选择客户，请先修改本单");
    // 按件/按袋可 按件[袋]价 或 按公斤价（二选一），与 `outbound.rs::complete` 同判据
    const goodsOk =
      cur.sale_mode === "piece"
        ? (cur.piece_count ?? 0) > 0 && ((cur.price_fen_per_piece ?? 0) > 0 || (cur.price_fen_per_ton ?? 0) > 0)
        : (cur.price_fen_per_ton ?? 0) > 0;
    if (!goodsOk) throw new Error("销售单必须有单价，否则货款算不出来，请先修改本单");
  }
  // 按件/按袋单：按件[袋]价则 件数 × 件价，按公斤价则 折算净重 × 元/吨；称重单维持老算法
  const goods =
    cur.kind === "sale"
      ? cur.sale_mode === "piece"
        ? cur.price_fen_per_piece != null
          ? (cur.piece_count as number) * cur.price_fen_per_piece
          : amountFen(weight, cur.price_fen_per_ton ?? 0)
        : amountFen(weight, cur.price_fen_per_ton ?? 0)
      : null;
  const now = isoOf(new Date());
  const keeper = KEEPERS[0] ?? users[0];
  cur.status = "done";
  cur.goods_amount_fen = goods;
  // 销售出库到这一刻才成为一笔应收；登记出库永不进入资金流程
  cur.payment_status = cur.kind === "sale" ? "unpaid" : "not_required";
  cur.stock_warning = warningOf(cur.warehouse_id, cur.variety_id, weight);
  cur.completed_at = now;
  cur.completed_by = keeper.id;
  cur.completed_name = keeper.display_name;
  cur.updated_at = now;
  outLeg.push({
    id: moveSeq++,
    kind: "out",
    outbound_id: cur.id,
    reversal_of_id: null,
    party_id: cur.party_id,
    variety_id: cur.variety_id,
    grade: cur.grade,
    from_warehouse_id: cur.warehouse_id,
    from_slot_id: cur.slot_id,
    to_warehouse_id: null,
    to_slot_id: null,
    weight_01kg: weight,
    price_fen_per_ton: cur.price_fen_per_ton,
    amount_fen: goods,
    business_date: cur.business_date,
    operated_at: now,
    operator_id: keeper.id,
    operator_name: keeper.display_name,
    remark: `${cur.kind === "sale" ? "销售单" : "登记出库单"} ${cur.order_no} 完成出库`,
  });
  return snapshot(docs[docs.indexOf(cur)]);
}

export function voidOutbound(i: OutboundCloseInput): OutboundOrder {
  const reason = i.reason.trim();
  if ([...reason].length < 6) throw new Error("作废原因不得少于 6 个字（迎检要看得懂为什么废）");
  const cur = docs.find((d) => d.order_no === i.order_no);
  if (!cur) throw new Error("单据不存在，可能已被删除");
  if (cur.status === "voided") throw new Error("本单已作废，无需重复操作");
  if (cur.status !== "draft") {
    throw new Error(`本单已「${STATUS_LABEL[cur.status]}」，库存已扣，只能由站长或保管员走红冲更正`);
  }
  cur.status = "voided";
  cur.void_reason = reason;
  cur.updated_at = isoOf(new Date());
  return snapshot(cur);
}

/**
 * 真删一张草稿出库单（与 Rust `outbound::delete` 同判据）：只有**还没上过磅的草稿**能删。
 * 删的是演示档里那一行本身，队列当场少一张；`seq_counter` 那个号不回滚，
 * 与真库同一对动作——先往 `auditLogs` 写一条 `outbound.delete` 快照，再删行，
 * 「系统 → 操作审计」那一行就是号段空洞唯一的解释（演示档的库存在 localStorage，删完也留痕）。
 * **原因选填**（2026-11-25 定）：硬凑六个字只会得到一句废话，留痕的下限在那条审计快照上。
 * 单号查不到返回 `null`（页面据此提示「这张单已经不在了」），其余不符一律抛人话。
 */
export function deleteOutbound(i: OutboundCloseInput): string | null {
  const at = docs.findIndex((d) => d.order_no === i.order_no);
  if (at < 0) return null;
  const cur = docs[at];
  if (cur.status === "voided") throw new Error("本单已作废：作废行是留痕，不再删除");
  if (cur.status !== "draft") {
    throw new Error(`本单已「${STATUS_LABEL[cur.status]}」，库存已扣，只能由站长或保管员走红冲更正`);
  }
  const weighed = trail.filter((t) => t.outbound_id === cur.id).length;
  if (weighed > 0) {
    throw new Error(
      `本单已留下 ${weighed} 次称重读数（过磅抓拍就挂在这些读数上），不能删除；这张纸不算了请作废并写明原因`,
    );
  }
  // 与 Rust 同一对动作、同一个顺序：**先写审计快照，再删行**。删完这张单在演示档里
  // 就只剩「系统 → 操作审计」这一行能说明它当时记的是什么，快照字段逐字对齐 `outbound.rs`。
  const actor = users.find((u) => u.id === i.operator_id);
  const snapshot =
    `删除出库草稿：${cur.kind === "sale" ? "销售出库" : "登记出库"} ${cur.warehouse_name} · ` +
    `${cur.variety_name ?? "未定商品"} ${cur.grade ?? "未定级"} · ` +
    `领出方 ${cur.party_name ?? cur.counterparty_label ?? "未填"} · 制单人 ${cur.created_name} · ` +
    `原因：${i.reason.trim() || "未填"}` +
    (cur.net_weight_01kg != null
      ? cur.sale_mode === "piece"
        ? cur.bag_type_name
          ? `；按袋 ${cur.bag_type_name} ${cur.piece_count ?? 0} 袋 × 每袋 ${((cur.piece_weight_01kg ?? 0) / 10).toFixed(1)} kg，折净重 ${(cur.net_weight_01kg / 10).toFixed(1)} kg`
          : `；按件 ${cur.piece_count ?? 0} 件 × 每件 ${((cur.piece_weight_01kg ?? 0) / 10).toFixed(1)} kg，折净重 ${(cur.net_weight_01kg / 10).toFixed(1)} kg`
        : `；手填净重 ${(cur.net_weight_01kg / 10).toFixed(1)} kg`
      : "") +
    (cur.remark?.trim() ? `；备注：${cur.remark.trim()}` : "");
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: isoOf(new Date()),
    actor_id: i.operator_id ?? 0,
    actor_name: actor?.display_name ?? "—",
    action: "outbound.delete",
    entity: "outbound_order",
    entity_no: cur.order_no,
    reason: snapshot,
    authorized_by: null,
    result: "ok",
  });
  docs.splice(at, 1);
  return cur.order_no;
}

export function reverseOutbound(i: OutboundCloseInput): OutboundOrder {
  const reason = i.reason.trim();
  if ([...reason].length < 6) {
    throw new Error("红冲原因不得少于 6 个字（这张单为什么不算了，审计要看得懂）");
  }
  const cur = docs.find((d) => d.order_no === i.order_no);
  if (!cur) throw new Error("单据不存在，可能已被删除");
  if (cur.status === "reversed") throw new Error("本单已红冲，不能再次红冲");
  if (cur.status !== "done") {
    throw new Error(`本单当前为「${STATUS_LABEL[cur.status]}」，未过账的单直接作废即可，无需红冲`);
  }
  const target = outLeg.find((m) => m.kind === "out" && m.outbound_id === cur.id);
  if (!target) throw new Error("本单在库存账里没有出库流水，不能红冲；请先让站长核查数据");
  const now = isoOf(new Date());
  const keeper = KEEPERS[0] ?? users[0];
  cur.status = "reversed";
  cur.void_reason = reason;
  cur.updated_at = now;
  // 对称入库：粮还回原来那个仓，被冲的那条出库行原地不动、由 reversal_of_id 互相指认
  outLeg.push({
    id: moveSeq++,
    kind: "in",
    outbound_id: cur.id,
    reversal_of_id: target.id,
    party_id: target.party_id,
    variety_id: target.variety_id,
    grade: target.grade,
    from_warehouse_id: null,
    from_slot_id: null,
    to_warehouse_id: target.from_warehouse_id,
    to_slot_id: target.from_slot_id,
    weight_01kg: target.weight_01kg,
    price_fen_per_ton: target.price_fen_per_ton,
    amount_fen: target.amount_fen,
    business_date: dateKey(TODAY),
    operated_at: now,
    operator_id: keeper.id,
    operator_name: keeper.display_name,
    remark: `红冲${cur.kind === "sale" ? "销售单" : "登记出库单"} ${cur.order_no}：${reason}`,
  });
  return snapshot(cur);
}

export function listOutbound(f: OutboundFilters = {}): OutboundPage {
  const kw = (f.keyword ?? "").trim().toLowerCase();
  const rows = docs
    .filter((d) => (f.date_from ? d.business_date >= f.date_from : true))
    .filter((d) => (f.date_to ? d.business_date <= f.date_to : true))
    .filter((d) => (f.status && f.status !== "all" ? d.status === f.status : true))
    .filter((d) => (f.kind && f.kind !== "all" ? d.kind === f.kind : true))
    .filter((d) => (f.warehouse_id ? d.warehouse_id === f.warehouse_id : true))
    .filter((d) => (f.variety_id ? d.variety_id === f.variety_id : true))
    .filter((d) => (f.net_weight_01kg != null ? d.net_weight_01kg === f.net_weight_01kg : true))
    .filter((d) =>
      kw
        ? [d.order_no, d.party_name, d.counterparty_label, d.vehicle_no, d.driver_name].some((s) =>
            (s ?? "").toLowerCase().includes(kw),
          )
        : true,
    )
    .sort((a, b) => (a.business_date < b.business_date ? 1 : a.business_date > b.business_date ? -1 : b.id - a.id));
  // 合计与行同一条筛选：分屏对不上数是最难发现的那种错
  const summary = rows.reduce(
    (s, d) => ({
      count: s.count + 1,
      net_01kg: s.net_01kg + (d.status === "done" ? d.net_weight_01kg ?? 0 : 0),
      goods_fen: s.goods_fen + (d.status === "done" && d.kind === "sale" ? d.goods_amount_fen ?? 0 : 0),
    }),
    { count: 0, net_01kg: 0, goods_fen: 0 },
  );
  const page = f.page ?? 1;
  const size = f.page_size ?? 50;
  // 人工费用派生摘要与 Rust 侧 OUT_SELECT 同口径；列表与 CSV 导出直接取，不必再逐单查费用面板。
  const withFee = (d: OutboundOrder): OutboundOrder => {
    const fee = docFeeSummary("outbound", d.id);
    return { ...d, fee_total_fen: fee.total_fen, fee_detail: fee.detail };
  };
  return { rows: rows.slice((page - 1) * size, page * size).map(withFee), total: rows.length, summary };
}

/* --------------------------------------------------------------- 称重轨迹（0029） */

/**
 * 出库侧的称重轨迹。真库里这些行与磅单的轨迹**同表**（`weigh_record` + `doc_kind`，见迁移 0029），
 * 演示层没有那张表，就单列一份；但三条要紧的语义照抄：append-only、复称只把同类型旧行摘掉
 * "采用"标记而不删行、当前采用值同时只有一条。
 */
const trail: { outbound_id: number; rec: WeighRecord }[] = [];
let trailSeq = 1;

/** 与 `outbound.rs::capture` 同一套短句与同一条落库顺序，演示里点错也要听到同一句话。 */
export function captureOutbound(i: OutboundCaptureInput): OutboundOrder {
  if (i.weigh_type !== "gross" && i.weigh_type !== "tare") {
    throw new Error(`称重类型「${i.weigh_type}」不在值域内（gross 毛重 / tare 皮重）`);
  }
  if (i.source !== "scale" && i.source !== "manual") {
    throw new Error(`称重来源「${i.source}」不在值域内`);
  }
  if (i.weight_01kg <= 0) throw new Error("重量必须大于 0；空车没上磅就先别记这一笔");
  const cur = docs.find((d) => d.order_no === i.order_no);
  if (!cur) throw new Error("单据不存在，可能已被删除");
  if (cur.status !== "draft") {
    throw new Error(`本单已「${STATUS_LABEL[cur.status]}」，不能再称重；过账后的重量要改只能走红冲后另开一张`);
  }
  // 按件/按袋单不走地磅（0066/0067），与 `outbound.rs::capture` 同一句拒绝
  if (cur.sale_mode === "piece") {
    throw new Error("按件/按袋出库不走地磅：净重由 件数（袋数） × 每件（每袋）折算重量 得出，要改请回表单改件数或每件重量");
  }
  const gross = i.weigh_type === "gross" ? i.weight_01kg : cur.gross_weight_01kg;
  const tare = i.weigh_type === "tare" ? i.weight_01kg : cur.tare_weight_01kg;
  if (gross != null && tare != null && gross <= tare) {
    throw new Error(
      `毛重（${(gross / 10).toFixed(1)}kg）不高于皮重（${(tare / 10).toFixed(1)}kg），净重不为正，请核对称重类型或更正`,
    );
  }
  // 半截读数不冒充净重：缺一项时单据上留的还是原来那一份
  const net = gross != null && tare != null ? gross - tare : null;

  const at = isoOf(new Date());
  const keeper = KEEPERS[0] ?? users[0];
  const mine = trail.filter((t) => t.outbound_id === cur.id);
  for (const t of mine) if (t.rec.weigh_type === i.weigh_type) t.rec.is_adopted = 0;
  trail.push({
    outbound_id: cur.id,
    rec: {
      id: trailSeq++,
      seq: mine.length + 1,
      weigh_type: i.weigh_type,
      weight_01kg: i.weight_01kg,
      // 与磅单侧同一个口径：`outbound.rs` 与 `orders.rs` 共用 `scale::capture_align`，
      // 演示侧也共用 `DEMO_ALIGN`。同一个现场、同一个读数在两张单据里算出两个整量化值没有道理。
      aligned_weight_01kg: applyAlign(i.weight_01kg, DEMO_ALIGN),
      is_adopted: 1,
      adopt_reason: null,
      source: i.source,
      // 与 `mock/api.ts` 的 capture 同口径：手录没有设备归属
      device_code: i.source === "scale" ? "scale1" : "—",
      raw_frame: i.raw_frame ?? null,
      stable: 1,
      captured_at: at,
      operator_id: keeper.id,
      // 与磅单侧同口径：has_photo（IP 摄像机在线声明）或带了本机帧，都算这一捕挂了图
      has_photo: !!(i.has_photo || (i.frames?.length ?? 0) > 0),
    },
  });

  // 与 `outbound.rs::adopted_has_manual` 同一判据：**当前采用的**那一捕里有手录才算手录。
  // 上面已经把同类型旧行摘掉了采用标记，所以这里数一遍即可（被复称换掉的手录行不再决定性质）。
  const manual = trail.some((t) => t.outbound_id === cur.id && t.rec.is_adopted === 1 && t.rec.source === "manual");
  Object.assign(cur, {
    gross_weight_01kg: gross,
    tare_weight_01kg: tare,
    net_weight_01kg: net ?? cur.net_weight_01kg,
    // 净重一旦由秤凑出来，货款当场重算：留着表单里那份旧数，屏上这一刻就对不上账
    goods_amount_fen:
      net != null && cur.kind === "sale" && cur.price_fen_per_ton != null
        ? amountFen(net, cur.price_fen_per_ton)
        : (cur.goods_amount_fen ?? null),
    weight_source: manual ? "manual" : "scale",
    updated_at: at,
  });
  return snapshot(docs[docs.indexOf(cur)]);
}

/**
 * 出库侧的抓拍墙：与 `mock/orders.ts::photosOf` 同判据（adopted 轨迹 × 参与抓拍的相机），
 * 只把入口从磅单换成出库轨迹。一条被采纳的轨迹一张都没有才补「无抓拍」占位。
 */
export function photosOfOutbound(trailRows: WeighRecord[]): CapturePhoto[] {
  const cams = captureCameras();
  const out: CapturePhoto[] = [];
  for (const r of trailRows) {
    if (r.is_adopted !== 1) continue;
    const label = r.weigh_type === "gross" ? "毛重抓拍" : "皮重抓拍";
    if (r.has_photo && cams.length > 0) {
      cams.forEach((c, i) =>
        out.push({
          id: r.id * 100 + (i + 1),
          biz_type: "scale_capture" as const,
          label,
          weigh_type: r.weigh_type,
          device_label: c.name,
          tone: "info" as Tone,
          captured_at: r.captured_at,
          missing: false,
        }),
      );
    } else {
      out.push({
        id: -r.id,
        biz_type: "scale_capture" as const,
        label,
        weigh_type: r.weigh_type,
        device_label: null,
        tone: "danger" as Tone,
        captured_at: r.captured_at,
        missing: true,
      });
    }
  }
  return out;
}

export function getOutbound(no: string): OutboundDetail | null {
  const d = docs.find((x) => x.order_no === no);
  if (!d) return null;
  const records = trail.filter((t) => t.outbound_id === d.id).map((t) => ({ ...t.rec }));
  const fee = docFeeSummary("outbound", d.id);
  return {
    ...d,
    fee_total_fen: fee.total_fen,
    fee_detail: fee.detail,
    fee_lines: fee.lines,
    movements: outLegRows().filter((m) => m.outbound_id === d.id).sort((a, b) => (a.operated_at < b.operated_at ? -1 : 1)),
    records,
    photos: photosOfOutbound(records),
    // 与真库 `orders::load_prints_of` 同一条判据：**号 + 票种两个条件**一起查。
    // 只按号查会把同站同月那张同号磅单的打印算到这张出库单头上（0026 之后号面上没有票种字母）。
    // 出库码单与出库磅单两种票都算这张单的打印留痕（时间轴全展示，按钮各自按票种数数）。
    prints: printLogs.filter((p) => (p.doc_type === "outbound_order" || p.doc_type === "outbound_voucher") && p.doc_no === d.order_no).map((p) => ({ ...p })),
  };
}

/* ------------------------------------------------------------------ 演示数据 */

/**
 * 造几张已经走完流程的出库单：先入账（有货可出），再出库，最后来一张红冲，
 * 让结存页与流水页一打开就有账可对。种子固定，刷新后数字完全一致。
 */
function seedDocs() {
  const keepers = KEEPERS.length ? KEEPERS : users.slice(0, 1);
  const buyers = buyerPool();
  // 加工演示专用仓（0065）不进销售出库种子池：那三个仓房的结存账只讲加工这条故事，
  // 被随机卖粮搅了数字，浏览器预览里「投入 10 吨领料」就对不回 20 吨结存了。
  const activeWh = warehouses.filter((w) => w.is_active === 1 && !["R01", "G01", "F01"].includes(w.code));
  const plan: { day: number; kind: "sale" | "record"; done: boolean; weighed?: boolean }[] = [
    { day: -6, kind: "sale", done: true },
    { day: -5, kind: "sale", done: true },
    { day: -4, kind: "record", done: true },
    { day: -3, kind: "sale", done: true },
    { day: -2, kind: "sale", done: false },
    { day: -1, kind: "record", done: true },
    // 今天这张刻意走**地磅**：浏览器预览里点开就能看到毛/皮两个采用值、一条复称轨迹、
    // 重量来源「地磅」长什么样，不必等非得有台磅不可（0029）。
    { day: 0, kind: "sale", done: false, weighed: true },
  ];
  for (const p of plan) {
    const date = dateKey(new Date(TODAY.getTime() + p.day * 86400000));
    const wh = pick(activeWh);
    const v = pick(varieties.filter((x) => x.is_active === 1));
    const keeper = pick(keepers);
    const buyer = p.kind === "sale" ? pick(buyers) : null;
    const weight = int(50, 180) * 1000; // 5–18 吨，0.1kg 单位
    // 过地磅那一张：皮重是一辆常见空车（3.5–8 吨），毛重 = 净 + 皮，两个都是秤上取的
    const tare = p.weighed ? int(35, 80) * 1000 : null;
    const gross = tare != null ? weight + tare : null;
    const price = p.kind === "sale" ? int(2300, 2900) * 100 : null; // 2300–2900 元/吨，分/吨
    const created = new Date(TODAY.getTime() + p.day * 86400000);
    created.setHours(9 + int(0, 6), int(0, 59), 0, 0);
    const doc: OutboundOrder = {
      id: docSeq + 1000,
      order_no: nextNo(date),
      business_date: date,
      kind: p.kind,
      status: p.done ? "done" : "draft",
      party_id: buyer?.id ?? null,
      party_name: buyer?.name ?? null,
      counterparty_label: p.kind === "record" ? pick(["饲喂用粮", "职工食堂", "本站种子库"]) : null,
      variety_id: v.id,
      variety_name: v.name,
      grade: pick(gradesForVariety(v.id)) as OutboundOrder["grade"],
      warehouse_id: wh.id,
      warehouse_name: wh.name,
      slot_id: wh.slots.length ? pick(wh.slots).id : null,
      slot_label: null,
      vehicle_no: null,
      driver_name: null,
      net_weight_01kg: weight,
      // 演示档种子一律称重档（0066）：按件单的货款/库存口径要靠表单现场走，种子不掺两套算法
      sale_mode: "weight",
      piece_count: null,
      price_fen_per_piece: null,
      piece_weight_01kg: null,
      bag_type_id: null,
      bag_type_name: null,
      weight_source: p.weighed ? "scale" : "manual",
      gross_weight_01kg: gross,
      tare_weight_01kg: tare,
      price_fen_per_ton: price,
      goods_amount_fen: price != null ? amountFen(weight, price) : null,
      payment_status: p.done && p.kind === "sale" ? "unpaid" : "not_required",
      stock_warning: null,
      void_reason: null,
      remark: null,
      created_at: isoOf(created),
      created_by: keeper.id,
      created_name: keeper.display_name,
      completed_at: p.done ? isoOf(created) : null,
      completed_by: p.done ? keeper.id : null,
      completed_name: p.done ? keeper.display_name : null,
      updated_at: p.done ? isoOf(created) : null,
    };
    doc.slot_label = slotLabel(doc.slot_id);
    docs.push(doc);
    if (p.weighed) {
      // 三条轨迹：空车先上一磅 → 装完货再上一捕（复称，摘掉上一条的"采用"标记）。
      // 刻意留下那条被替换的旧行而不是只有一条：详情页的轨迹栏要能演示"复称不删行"，
      // 这正是 0029 复用 `weigh_record` 换来的东西。
      const cap = (
        type: "gross" | "tare",
        w: number,
        adopted: 0 | 1,
        minuteOffset: number,
        frame: string,
      ): WeighRecord => ({
        id: trailSeq++,
        // 单内序号在 push 时才定：三条一起构造时 `trail.length` 还没变，写在这儿会全是 1
        seq: 0,
        weigh_type: type,
        weight_01kg: w,
        aligned_weight_01kg: applyAlign(w, DEMO_ALIGN),
        is_adopted: adopted,
        adopt_reason: null,
        source: "scale",
        device_code: "scale1",
        raw_frame: frame,
        stable: 1,
        captured_at: isoOf(new Date(created.getTime() + minuteOffset * 60000)),
        operator_id: keeper.id,
        // 被采用的那一捕挂图（勾了抓拍的相机各一张），被复称摘掉的那条按无抓拍——
        // 与真库同判据：墙只认 adopted 轨迹
        has_photo: adopted === 1,
      });
      const t = tare ?? 0;
      const g = gross ?? 0;
      for (const rec of [
        cap("tare", t - 1000, 0, 0, "=W-0000350.0 T ST"),
        cap("tare", t, 1, 6, "=W-0000362.5 T ST"),
        cap("gross", g, 1, 42, "=W-0001250.0 T ST"),
      ]) {
        rec.seq = trail.filter((x) => x.outbound_id === doc.id).length + 1;
        trail.push({ outbound_id: doc.id, rec });
      }
    }
    if (p.done) {
      outLeg.push({
        id: moveSeq++,
        kind: "out",
        outbound_id: doc.id,
        reversal_of_id: null,
        party_id: doc.party_id,
        variety_id: doc.variety_id,
        grade: doc.grade,
        from_warehouse_id: doc.warehouse_id,
        from_slot_id: doc.slot_id,
        to_warehouse_id: null,
        to_slot_id: null,
        weight_01kg: weight,
        price_fen_per_ton: price,
        amount_fen: doc.goods_amount_fen,
        business_date: date,
        operated_at: doc.created_at,
        operator_id: keeper.id,
        operator_name: keeper.display_name,
        remark: `出库单 ${doc.order_no} 完成出库`,
      });
    }
  }
  // 最后过账那张补一次警示判定，演示「超库存不拦车」这条口径看得见
  for (const d of docs.filter((x) => x.status === "done")) {
    d.stock_warning = warningOf(d.warehouse_id, d.variety_id, d.net_weight_01kg ?? 0);
  }
}
seedDocs();

/* --------------------------------------------------------------------- 加工业务（0065）
 *
 * 与 `processing.rs` 同语义、同短句：草稿整单替换明细、完工逐条落 in/out 真方向流水
 * （「加工」语义由 processing_id 反查，不扩 kind 值域）、超库存领料只警示不拦、
 * 红冲按原行补反向行且产出冲回前硬核成品仓可用量。流水 id 取负号段 9M/9.1M/9.5M/9.6M，
 * 派生规则与调拨/盘点/损耗同一族写法（不存 mov id，按单据与行序现算，刷新可复现）。
 */

const PROC_T = 10_000; // 1 吨 = 10000 个 0.1kg

interface StoredProcInput {
  id: number;
  warehouse_id: number;
  variety_id: number;
  grade: string | null;
  weight_01kg: number;
  sort_order: number;
  /** 0072 投料行价格档 */
  fee_rate_id?: number | null;
}
interface StoredProcOutput extends StoredProcInput {
  output_role: ProcessingOutputRole;
  yield_001pct: number;
}
interface ProcDoc {
  seq: number;
  request_id: string | null;
  reverse_request_id: string | null;
  inputs: StoredProcInput[];
  outputs: StoredProcOutput[];
  /** 0072 人工费用分配（收款对象 / 免收）；改草稿时沿用 */
  fee_assignments: import("@/lib/fee-types").FeeCreateAssignment[] | null;
}
interface ProcRow extends ProcessingOrderRow {
  /** 与主表一起存内部行序：流水负 id 由它派生（见上方注释） */
  proc: ProcDoc;
}

// procSeq / procLineSeq / procs 已随 seedDocs 求值顺序上移到「出库种子」段附近声明，此处不再重复。

function nextProcNo(businessDate: string): string {
  const ym = businessDate.slice(0, 7).replace("-", "");
  return `01${ym}${pad(++procSeq, 6)}`;
}

/** 出成率（万分比），与 `processing.rs::yield_001pct` 同式；投入为 0 时给 0。 */
const procYield = (weight: number, total: number): number => (total > 0 ? Math.floor((weight * 10000) / total) : 0);

/** 一条明细派生的原始流水（完工 out/in 与红冲反向行共用形状）。 */
function procMoveOf(
  p: ProcRow,
  line: StoredProcInput | StoredProcOutput,
  kind: "in" | "out",
  seqBase: number,
  idx: number,
  reversal: boolean,
): StockMovementRow {
  const whId = line.warehouse_id; // 投入行＝领料仓，产出行＝入库仓：本端仓房永远就是行上的仓房
  const base = -(seqBase + p.proc.seq * 100 + idx);
  return {
    id: reversal ? -(seqBase + 5_000_000 + p.proc.seq * 100 + idx) : base,
    kind,
    signed_01kg: kind === "in" ? line.weight_01kg : -line.weight_01kg,
    weight_01kg: line.weight_01kg,
    order_id: null,
    order_no: null,
    outbound_id: null,
    outbound_no: null,
    party_id: null,
    party_name: null,
    variety_id: line.variety_id,
    variety_name: vName(line.variety_id),
    grade: line.grade,
    warehouse_id: whId,
    warehouse_name: whName(whId),
    from_warehouse_id: kind === "out" ? whId : null,
    from_warehouse_name: kind === "out" ? whName(whId) : null,
    to_warehouse_id: kind === "in" ? whId : null,
    to_warehouse_name: kind === "in" ? whName(whId) : null,
    amount_fen: null,
    business_date: reversal ? (p.reversed_at ?? p.business_date).slice(0, 10) : p.business_date,
    operated_at: reversal ? (p.reversed_at ?? p.created_at) : (p.confirmed_at ?? p.created_at),
    operator_name: reversal ? (p.reversed_by_name ?? p.operator_name) : p.operator_name,
    reversal_of_id: reversal ? base : null,
    remark: reversal
      ? kind === "in"
        ? `红冲加工单 ${p.processing_no}：领料回仓`
        : `红冲加工单 ${p.processing_no}：产出冲回`
      : kind === "out"
        ? `加工领料 ${p.processing_no}：${vName(line.variety_id) ?? ""}`
        : `加工产出 ${p.processing_no}：${vName(line.variety_id) ?? ""}`,
    transfer_id: null,
    transfer_no: null,
    count_id: null,
    count_no: null,
    loss_id: null,
    loss_no: null,
    processing_id: p.id,
    processing_no: p.processing_no,
    reversal_of_kind: reversal ? (kind === "in" ? "out" : "in") : null,
  };
}

/** 已完工/已红冲的加工单在库存账上的全部流水（派生，不落存储）。 */
export function processingMoves(): StockMovementRow[] {
  const rows: StockMovementRow[] = [];
  for (const p of procs) {
    if (p.status !== "done" && p.status !== "reversed") continue;
    p.proc.inputs.forEach((line, idx) => rows.push(procMoveOf(p, line, "out", 9_000_000, idx, false)));
    p.proc.outputs.forEach((line, idx) => rows.push(procMoveOf(p, line, "in", 9_100_000, idx, false)));
    if (p.status !== "reversed") continue;
    p.proc.inputs.forEach((line, idx) => rows.push(procMoveOf(p, line, "in", 9_000_000, idx, true)));
    p.proc.outputs.forEach((line, idx) => rows.push(procMoveOf(p, line, "out", 9_100_000, idx, true)));
  }
  return rows;
}

function procDetail(p: ProcRow): ProcessingDetail {
  const ins = p.proc.inputs
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((l) => ({
      id: l.id,
      warehouse_id: l.warehouse_id,
      warehouse_name: whName(l.warehouse_id) ?? "未知仓房",
      variety_id: l.variety_id,
      variety_name: vName(l.variety_id) ?? "未知商品",
      grade: l.grade,
      weight_01kg: l.weight_01kg,
      fee_rate_id: l.fee_rate_id ?? null,
      fee_rate_name: processingRateInfo(l.fee_rate_id ?? null).name,
      fee_rate_fen: processingRateInfo(l.fee_rate_id ?? null).rate_fen,
    }));
  const outs = p.proc.outputs
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((l) => ({
      id: l.id,
      warehouse_id: l.warehouse_id,
      warehouse_name: whName(l.warehouse_id) ?? "未知仓房",
      variety_id: l.variety_id,
      variety_name: vName(l.variety_id) ?? "未知商品",
      grade: l.grade,
      output_role: l.output_role,
      weight_01kg: l.weight_01kg,
      yield_001pct: l.yield_001pct,
    }));
  const { proc: _proc, ...order } = p;
  void _proc;
  return {
    ...order,
    inputs: ins,
    outputs: outs,
    movements: processingMoves().filter((m) => m.processing_id === p.id).sort((a, b) => Math.abs(a.id) - Math.abs(b.id)),
    fee_lines: processingFeeInfo(p.id).lines,
  };
}

const procWarn = (avail: number, weight: number): string | null =>
  avail < weight
    ? `账面结存 ${tonText(Math.max(avail, 0))} 吨，本次领用 ${tonText(weight)} 吨，超出 ${tonText(weight - avail)} 吨（未结算入仓量不计入账面，加工照常过账）`
    : null;

function procStockWarning(lines: StoredProcInput[]): string | null {
  // 与 processing.rs::build_stock_warning 同步：先按 仓房 × 商品 汇总再比结存——
  // 同仓同商品拆两行各领 4 吨、账面 6 吨时逐行比对两边都不超，警示会漏报
  const need = new Map<string, { wh: number; var: number; sum: number }>();
  for (const l of lines) {
    const k = `${l.warehouse_id}|${l.variety_id}`;
    const n = need.get(k);
    if (n) n.sum += l.weight_01kg;
    else need.set(k, { wh: l.warehouse_id, var: l.variety_id, sum: l.weight_01kg });
  }
  const parts: string[] = [];
  for (const n of need.values()) {
    const w = procWarn(available01kg(n.wh, n.var), n.sum);
    if (w) parts.push(`${whName(n.wh) ?? "未知仓房"} ${vName(n.var) ?? "未知商品"} ${w}`);
  }
  return parts.length ? parts.join("；") : null;
}

function procRequireWarehouse(id: number, side: string): string {
  const wh = warehouses.find((w) => w.id === id);
  if (!wh) throw new Error(`${side}仓房不存在，请重新选择`);
  if (wh.is_active !== 1) throw new Error(`${side}仓房「${wh.name}」已停用，不能参与加工`);
  return wh.name;
}
function procRequireVariety(id: number, side: string): string {
  const v = varieties.find((x) => x.id === id);
  if (!v) throw new Error(`${side}商品不存在，请重新选择`);
  if (v.is_active !== 1) throw new Error(`${side}商品「${v.name}」已停用，不能参与加工`);
  return v.name;
}

function procValidate(lines: ProcessingInputLine[], outs: ProcessingOutputLine[]): void {
  if (lines.length === 0) throw new Error("至少填一条投入原料：领了什么料、从哪个仓领，加工单才立得住");
  if (outs.length === 0) throw new Error("至少填一条产出：这次加工产出了什么、入哪个仓，请补上");
  lines.forEach((l, i) => {
    if (!(l.weight_01kg > 0)) throw new Error(`投入第 ${i + 1} 行重量必须大于 0`);
    procRequireWarehouse(l.warehouse_id, "投料");
    procRequireVariety(l.variety_id, "投料");
  });
  outs.forEach((l, i) => {
    if (!(l.weight_01kg > 0)) throw new Error(`产出第 ${i + 1} 行重量必须大于 0`);
    if (l.output_role !== "main" && l.output_role !== "byproduct") {
      throw new Error(`产出第 ${i + 1} 行的产品角色不在值域内（main 主产品 / byproduct 副产品）`);
    }
    procRequireWarehouse(l.warehouse_id, "入库");
    procRequireVariety(l.variety_id, "入库");
  });
}

export function listProcessing(f: ProcessingFilters = {}): ProcessingPage {
  const kw = (f.keyword ?? "").trim().toLowerCase();
  const rows = procs
    .filter((p) => (f.status && f.status !== "all" ? p.status === f.status : true))
    .filter((p) => (f.date_from ? p.business_date >= f.date_from : true))
    .filter((p) => (f.date_to ? p.business_date <= f.date_to : true))
    .filter((p) =>
      kw
        ? [p.processing_no, p.batch_no ?? "", p.workshop ?? ""].some((s) => s.toLowerCase().includes(kw))
        : true,
    )
    .sort((a, b) => b.business_date.localeCompare(a.business_date) || b.id - a.id);
  const done = rows.filter((p) => p.status === "done");
  const page = f.page ?? 1;
  const size = f.page_size ?? 50;
  return {
    rows: rows.slice((page - 1) * size, page * size).map(({ proc: _p, ...rest }) => ({ ...rest, fee_total_fen: processingFeeInfo(rest.id).total_fen })),
    total: rows.length,
    total_input_01kg: done.reduce((s, p) => s + p.total_input_01kg, 0),
    total_output_01kg: done.reduce((s, p) => s + p.total_output_01kg, 0),
    total_loss_01kg: done.reduce((s, p) => s + p.loss_01kg, 0),
    total_fee_fen: done.reduce((s, p) => s + processingFeeInfo(p.id).total_fen, 0),
  };
}

export function getProcessing(id: number): ProcessingDetail | null {
  const p = procs.find((x) => x.id === id);
  return p ? procDetail(p) : null;
}

export function saveProcessing(i: ProcessingSaveInput): ProcessingDetail {
  const biz = (i.business_date ?? "").trim();
  if (!isValidDate(biz)) throw new Error("业务日期无效，格式应为 YYYY-MM-DD 且是真实存在的日期");
  if (biz > dateKey(TODAY)) throw new Error(`业务日期 ${biz} 晚于今天，不能往未来记账`);
  procValidate(i.inputs ?? [], i.outputs ?? []);
  const totalInput = (i.inputs ?? []).reduce((s, l) => s + l.weight_01kg, 0);
  const totalOutput = (i.outputs ?? []).reduce((s, l) => s + l.weight_01kg, 0);
  const now = isoOf(new Date());
  const keeper = KEEPERS[0] ?? users[0];
  const packInputs = (i.inputs ?? []).map((l, idx): StoredProcInput => ({
    id: procLineSeq++,
    warehouse_id: l.warehouse_id,
    variety_id: l.variety_id,
    grade: l.grade?.trim() || null,
    weight_01kg: l.weight_01kg,
    sort_order: idx,
    fee_rate_id: l.fee_rate_id ?? null,
  }));
  const packOutputs = (i.outputs ?? []).map(
    (l, idx): StoredProcOutput => ({
      id: procLineSeq++,
      warehouse_id: l.warehouse_id,
      variety_id: l.variety_id,
      grade: l.grade?.trim() || null,
      output_role: l.output_role,
      weight_01kg: l.weight_01kg,
      yield_001pct: procYield(l.weight_01kg, totalInput),
      sort_order: idx,
    }),
  );
  if (i.id == null) {
    const row: ProcRow = {
      id: 300_000 + procs.length + 1,
      proc: { seq: procSeq, request_id: null, reverse_request_id: null, inputs: packInputs, outputs: packOutputs, fee_assignments: i.fee_assignments ?? null },
      processing_no: nextProcNo(biz),
      business_date: biz,
      batch_no: i.batch_no?.trim() || null,
      workshop: i.workshop?.trim() || null,
      status: "draft",
      total_input_01kg: totalInput,
      total_output_01kg: totalOutput,
      loss_01kg: totalInput - totalOutput,
      stock_warning: null,
      remark: i.remark?.trim() || null,
      operator_id: keeper.id,
      operator_name: keeper.display_name,
      created_at: now,
      updated_at: now,
      confirmed_by_name: null,
      confirmed_at: null,
      void_reason: null,
      voided_by_name: null,
      voided_at: null,
      reverse_reason: null,
      reversed_by_name: null,
      reversed_at: null,
      fee_total_fen: 0,
    };
    procs.push(row);
    if (i.fee_assignments != null) syncProcessingFees(row, packInputs, i.fee_assignments);
    return procDetail(row);
  }
  const p = procs.find((x) => x.id === i.id);
  if (!p) throw new Error("加工单不存在，可能已被删除");
  if (p.status !== "draft") {
    throw new Error(`本单已「${PROC_STATUS_LABEL[p.status]}」，不能再改；要更正请走红冲后另开一张`);
  }
  p.business_date = biz;
  p.batch_no = i.batch_no?.trim() || null;
  p.workshop = i.workshop?.trim() || null;
  p.remark = i.remark?.trim() || null;
  p.total_input_01kg = totalInput;
  p.total_output_01kg = totalOutput;
  p.loss_01kg = totalInput - totalOutput;
  p.updated_at = now;
  p.proc.inputs = packInputs;
  p.proc.outputs = packOutputs;
  if (i.fee_assignments != null) {
    if (processingFeeInfo(p.id).total_fen > 0) throw new Error("人工费用金额已随完工落定，不能再改草稿；要更正请走红冲后另开一张");
    p.proc.fee_assignments = i.fee_assignments;
    syncProcessingFees(p, packInputs, i.fee_assignments);
  }
  return procDetail(p);
}

const PROC_STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  done: "已完工",
  voided: "已作废",
  reversed: "已红冲",
};

export function confirmProcessing(i: ProcessingConfirmInput): ProcessingDetail {
  const reqId = (i.request_id ?? "").trim();
  if (!reqId) throw new Error("请求标识缺失，请关闭弹窗重新打开后再试");
  const prior = procs.find((x) => x.proc.request_id === reqId);
  if (prior) {
    if (prior.id !== i.id) throw new Error("请求标识已用于另一张加工单的完工过账，不能复用；请重新打开弹窗生成新请求");
    return procDetail(prior);
  }
  const p = procs.find((x) => x.id === i.id);
  if (!p) throw new Error("加工单不存在，可能已被删除");
  if (p.status !== "draft") throw new Error(`本单当前为「${PROC_STATUS_LABEL[p.status]}」，只有草稿能完工过账`);
  if (p.proc.inputs.length === 0) throw new Error("投入明细为空或有零重量行，无法过账；请先补全明细");
  if (p.proc.outputs.length === 0) throw new Error("产出明细为空或有零重量行，无法过账；请先补全明细");
  // 过账前复核档案启用（与 processing.rs::confirm 同步）：草稿放几天后仓房/商品可能已停用
  for (const l of p.proc.inputs) { procRequireWarehouse(l.warehouse_id, "投料"); procRequireVariety(l.variety_id, "投料"); }
  for (const l of p.proc.outputs) { procRequireWarehouse(l.warehouse_id, "入库"); procRequireVariety(l.variety_id, "入库"); }
  const keeper = KEEPERS[0] ?? users[0];
  const now = isoOf(new Date());
  p.status = "done";
  p.proc.request_id = reqId;
  p.total_input_01kg = p.proc.inputs.reduce((s, l) => s + l.weight_01kg, 0);
  p.total_output_01kg = p.proc.outputs.reduce((s, l) => s + l.weight_01kg, 0);
  p.loss_01kg = p.total_input_01kg - p.total_output_01kg;
  p.stock_warning = procStockWarning(p.proc.inputs);
  p.confirmed_by_name = keeper.display_name;
  p.confirmed_at = now;
  p.updated_at = now;
  finalizeProcessingFees(p.id);
  p.fee_total_fen = processingFeeInfo(p.id).total_fen;
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "processing.confirm",
    entity: "processing_order",
    entity_no: p.processing_no,
    reason: `加工完工过账：投入 ${tonText(p.total_input_01kg)} 吨、产出 ${tonText(p.total_output_01kg)} 吨、损耗 ${tonText(Math.max(p.loss_01kg, 0))} 吨（${p.business_date}）${p.fee_total_fen > 0 ? `、人工费用 ${(p.fee_total_fen / 100).toFixed(2)} 元` : ""}`,
    authorized_by: null,
    result: "ok",
  });
  return procDetail(p);
}

export function voidProcessing(i: ProcessingVoidInput): ProcessingDetail {
  const reason = (i.reason ?? "").trim();
  if (reason.length < 6) throw new Error("作废原因不得少于 6 个字（迎检要看得懂为什么废）");
  const p = procs.find((x) => x.id === i.id);
  if (!p) throw new Error("加工单不存在，可能已被删除");
  if (p.status !== "draft") {
    throw new Error(
      p.status === "voided" ? "本单已作废，无需重复操作" : `本单已「${PROC_STATUS_LABEL[p.status]}」，库存已过账，只能由站长走红冲更正`,
    );
  }
  const keeper = KEEPERS[0] ?? users[0];
  const now = isoOf(new Date());
  p.status = "voided";
  p.void_reason = reason;
  p.voided_by_name = keeper.display_name;
  p.voided_at = now;
  p.updated_at = now;
  voidProcessingFees(p.id);
  p.fee_total_fen = 0;
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "processing.void",
    entity: "processing_order",
    entity_no: p.processing_no,
    reason,
    authorized_by: null,
    result: "ok",
  });
  return procDetail(p);
}

export function reverseProcessing(i: ProcessingReverseInput): ProcessingDetail {
  const reqId = (i.request_id ?? "").trim();
  if (!reqId) throw new Error("请求标识缺失，请关闭弹窗重新打开后再试");
  const reason = (i.reason ?? "").trim();
  if (reason.length < 6) throw new Error("红冲原因不得少于 6 个字（这次加工为什么不算了，审计要看得懂）");
  const prior = procs.find((x) => x.proc.reverse_request_id === reqId);
  if (prior) {
    if (prior.id !== i.id) throw new Error("请求标识已用于另一张加工单的红冲，不能复用；请重新打开弹窗生成新请求");
    if ((prior.reverse_reason ?? "") !== reason) {
      throw new Error("请求标识已用于本单红冲，但原因与已落账的不一致，不能复用；请重新打开弹窗生成新请求");
    }
    return procDetail(prior);
  }
  const p = procs.find((x) => x.id === i.id);
  if (!p) throw new Error("加工单不存在，可能已被删除");
  if (p.status !== "done") {
    throw new Error(
      p.status === "reversed" ? "本单已红冲，不能再次红冲" : `本单当前为「${PROC_STATUS_LABEL[p.status]}」，只有已完工的加工单能红冲`,
    );
  }
  // 产出冲回硬闸：按 仓房×商品 汇总核对成品仓可用量（与 Rust reverse 同短句）
  const need = new Map<string, { wh: number; var: number; sum: number }>();
  for (const o of p.proc.outputs) {
    const key = `${o.warehouse_id}|${o.variety_id}`;
    const hit = need.get(key);
    if (hit) hit.sum += o.weight_01kg;
    else need.set(key, { wh: o.warehouse_id, var: o.variety_id, sum: o.weight_01kg });
  }
  for (const n of need.values()) {
    const avail = available01kg(n.wh, n.var);
    if (avail < n.sum) {
      throw new Error(
        `${whName(n.wh) ?? "未知仓房"} ${vName(n.var) ?? "未知商品"} 当前账面结存 ${tonText(Math.max(avail, 0))} 吨，不足冲回本单产出 ${tonText(n.sum)} 吨（缺口 ${tonText(n.sum - avail)} 吨）；成品可能已售出，请先红冲相关销售单再红冲本加工单`,
      );
    }
  }
  const keeper = KEEPERS[0] ?? users[0];
  const now = isoOf(new Date());
  p.status = "reversed";
  p.proc.reverse_request_id = reqId;
  p.reverse_reason = reason;
  p.reversed_by_name = keeper.display_name;
  p.reversed_at = now;
  p.updated_at = now;
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: now,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "processing.reverse",
    entity: "processing_order",
    entity_no: p.processing_no,
    reason: `红冲加工单 ${p.processing_no}：投入 ${tonText(p.total_input_01kg)} 吨回原料仓、产出 ${tonText(p.total_output_01kg)} 吨冲回；原因：${reason}`,
    authorized_by: null,
    result: "ok",
  });
  return procDetail(p);
}

/** 浏览器预览的种子：一张已完工的大豆榨油单（10t 大豆 → 1.8t 油 + 7.8t 饼 + 0.2t 渣，损耗 0.2t），
 *  与验收用例 P1 同数——预览里销售出库、库存台账立刻能接到这条链。 */
function seedProcDemo(): void {
  const biz = dateKey(TODAY);
  const keeper = users.find((u) => u.role === "keeper") ?? KEEPERS[0] ?? users[0];
  const t = new Date(TODAY);
  t.setHours(16, 30, 0, 0);
  const iso = isoOf(t);
  const mk = (
    warehouse_id: number,
    variety_id: number,
    weight: number,
    extra?: Partial<StoredProcOutput>,
  ): StoredProcOutput & StoredProcInput => ({
    id: procLineSeq++,
    warehouse_id,
    variety_id,
    grade: null,
    weight_01kg: Math.round(weight * PROC_T),
    sort_order: 0,
    output_role: "main",
    yield_001pct: 0,
    ...extra,
  });
  const inputs = [mk(5, 4, 10)];
  const outputs = [
    mk(6, 5, 1.8, { output_role: "main" }),
    mk(7, 6, 7.8, { output_role: "byproduct" }),
    mk(7, 7, 0.2, { output_role: "byproduct" }),
  ];
  const totalIn = inputs.reduce((s, l) => s + l.weight_01kg, 0);
  outputs.forEach((o) => (o.yield_001pct = procYield(o.weight_01kg, totalIn)));
  const row: ProcRow = {
    id: 300_000 + procs.length + 1,
    proc: { seq: procSeq, request_id: "demo-jg-1", reverse_request_id: null, inputs, outputs, fee_assignments: null },
    processing_no: nextProcNo(biz),
    business_date: biz,
    batch_no: "D2601",
    workshop: "榨油一班",
    status: "done",
    total_input_01kg: totalIn,
    total_output_01kg: outputs.reduce((s, l) => s + l.weight_01kg, 0),
    loss_01kg: totalIn - outputs.reduce((s, l) => s + l.weight_01kg, 0),
    stock_warning: procStockWarning(inputs),
    remark: "演示：大豆压榨出油",
    operator_id: keeper.id,
    operator_name: keeper.display_name,
    created_at: iso,
    updated_at: iso,
    confirmed_by_name: keeper.display_name,
    confirmed_at: iso,
    void_reason: null,
    voided_by_name: null,
    voided_at: null,
    reverse_reason: null,
    reversed_by_name: null,
    reversed_at: null,
    fee_total_fen: 0,
  };
  procs.push(row);
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: iso,
    actor_id: keeper.id,
    actor_name: keeper.display_name,
    action: "processing.confirm",
    entity: "processing_order",
    entity_no: row.processing_no,
    reason: `加工完工过账：投入 ${tonText(row.total_input_01kg)} 吨、产出 ${tonText(row.total_output_01kg)} 吨、损耗 ${tonText(row.loss_01kg)} 吨（${biz}）`,
    authorized_by: null,
    result: "ok",
  });
}
seedProcDemo();
