/**
 * Mock API：与未来 `src/lib/api.ts`（invoke 出口）同签名的异步函数集。
 *
 * 换成真实实现时：把本文件整体删除，`src/lib/api.ts` 改为
 *   import { invoke } from "@tauri-apps/api/core"
 *   export const api = { orders: (f) => invoke<PageResult<WeighOrder>>("order_list", { f }) , ... }
 * 页面与组件一行不改（05 §8）。
 */

/* ------------------------------------------------------------------ 卸货（浏览器演示内部账）
 * 卸货业务已统一为费用引擎（src-tauri/src/fees.rs，演示走 fee-mock.ts）；
 * 这里只保留磅单登记/结算流程内部共用的取价与扣款演算，不再对外提供 unload* 接口。
 */
const unloadCfg: UnloadConfig = {
  enabled: false,
  default_bearer: "station",
  weight_basis: "net",
  default_rate_fen_per_ton: null,
  worker_required: false,
  updated_at: null,
};
const unloadWorkers: UnloadWorker[] = [];
const unloadRates: UnloadRate[] = [];
const unloadRecords: UnloadRecord[] = [];
const unloadPayments: UnloadPaymentRow[] = [];
const unloadDetails: UnloadPaymentDetailRow[] = [];
let unloadSeq = 1;

function uAmountFen(weight01kg: number, rateFenPerTon: number): number {
  return Math.floor((weight01kg * rateFenPerTon + 5000) / 10000);
}

function uNow(): string {
  return new Date().toISOString();
}

// 取价不再区分人工/机械：只按 工人专属价 → 商品通用价 → 站点默认价
function uResolveRate(workerId: number | null, varietyId: number | null, overrideRate?: number | null, overrideReason?: string | null): RateDecision {
  if (overrideRate != null) {
    if (overrideRate <= 0 || !(overrideReason ?? "").trim()) throw new Error("授权改价必须大于 0 且填写改价原因");
    return { rate_fen_per_ton: overrideRate, weight_basis: unloadCfg.weight_basis, rate_source: "override", rate_id: null, override_reason: overrideReason!.trim(), message: null };
  }
  const hit = (wid: number | null) => unloadRates.find((r) => r.enabled === 1 && r.variety_id === varietyId && r.worker_id === wid);
  if (workerId != null && varietyId != null) {
    const wr = hit(workerId);
    if (wr) return { rate_fen_per_ton: wr.rate_fen_per_ton, weight_basis: wr.weight_basis, rate_source: "worker_rate", rate_id: wr.id, override_reason: null, message: null };
  }
  const gr = varietyId != null ? hit(null) : undefined;
  if (gr) return { rate_fen_per_ton: gr.rate_fen_per_ton, weight_basis: gr.weight_basis, rate_source: "variety_rate", rate_id: gr.id, override_reason: null, message: null };
  if (unloadCfg.default_rate_fen_per_ton) return { rate_fen_per_ton: unloadCfg.default_rate_fen_per_ton, weight_basis: unloadCfg.weight_basis, rate_source: "station_default", rate_id: null, override_reason: null, message: null };
  return { rate_fen_per_ton: null, weight_basis: unloadCfg.weight_basis, rate_source: null, rate_id: null, override_reason: null, message: "未设置卸货单价，请联系站长" };
}

function uPaidOf(recordId: number): number {
  return unloadDetails
    .filter((d) => d.unload_record_id === recordId && unloadPayments.some((p) => p.id === d.payment_id && p.status === "normal"))
    .reduce((s, d) => s + d.pay_amount_fen, 0);
}

/**
 * 有效费率（与 unload.rs::effective_rate 同口径）：
 * - 已确认/自理/作废读落库快照；
 * - pending 若登记时已锁定吨价（rate_source 与 rate_fen_per_ton 均有值）沿用锁定值，
 *   之后改价目、改站点默认价不改已登记单；复称只重算重量；
 * - 尚未选卸货人（unset）或登记时未设价时按当前价目现算。
 */
function uRecordRate(r: UnloadRecord): RateDecision {
  const snapshot = (message: string | null): RateDecision => ({
    rate_fen_per_ton: r.rate_fen_per_ton, weight_basis: r.weight_basis ?? "net",
    rate_source: r.rate_source, rate_id: r.rate_id, override_reason: r.override_reason, message,
  });
  if (r.status !== "pending") {
    return snapshot(r.status === "self" ? null : r.rate_fen_per_ton == null ? "未设置卸货单价，请联系站长" : null);
  }
  if (r.rate_source != null && r.rate_fen_per_ton != null) return snapshot(null);
  const d = uResolveRate(
    r.worker_id, r.variety_id,
    r.rate_source === "override" ? r.rate_fen_per_ton : null, r.override_reason,
  );
  if (r.unload_type === "self") {
    d.rate_fen_per_ton = null; d.rate_source = null; d.rate_id = null; d.message = null;
  }
  return d;
}

function uToDto(r: UnloadRecord): UnloadRecord {
  const paid = uPaidOf(r.id);
  return { ...r, paid_fen: paid, unpaid_fen: Math.max(0, r.amount_fen - paid), payment_status: paid <= 0 ? "unpaid" : paid >= r.amount_fen ? "paid" : "partial" };
}

function uEstimate(o: WeighOrder, r: UnloadRecord | null, rate: RateDecision, deduct: [number, number, number, number], otherDeductionFen: number): UnloadEstimate {
  const [pkg, moist, imp, otherKg] = deduct;
  if (o.net_weight_01kg == null) return { weight_01kg: null, weight_state: "awaiting_weigh", amount_fen: 0, deduction_fen: 0, other_deduction_fen: otherDeductionFen, total_deduction_fen: otherDeductionFen, goods_amount_fen: null, payable_amount_fen: null, message: "待称重" };
  const settleWeight = o.net_weight_01kg - pkg - moist - imp - otherKg;
  if (settleWeight <= 0) return { weight_01kg: null, weight_state: "awaiting_settlement", amount_fen: 0, deduction_fen: 0, other_deduction_fen: otherDeductionFen, total_deduction_fen: otherDeductionFen, goods_amount_fen: null, payable_amount_fen: null, message: "待结算" };
  const basisWeight = rate.weight_basis === "settlement" ? settleWeight : o.net_weight_01kg;
  const goods = o.price_fen_per_ton != null ? uAmountFen(settleWeight, o.price_fen_per_ton) : null;
  if (r?.status === "self" || r?.unload_type === "self") return { weight_01kg: basisWeight, weight_state: "self", amount_fen: 0, deduction_fen: 0, other_deduction_fen: otherDeductionFen, total_deduction_fen: otherDeductionFen, goods_amount_fen: goods, payable_amount_fen: goods == null ? null : goods - otherDeductionFen, message: null };
  if (rate.rate_fen_per_ton == null) return { weight_01kg: basisWeight, weight_state: "no_rate", amount_fen: 0, deduction_fen: 0, other_deduction_fen: otherDeductionFen, total_deduction_fen: otherDeductionFen, goods_amount_fen: goods, payable_amount_fen: goods == null ? null : goods - otherDeductionFen, message: rate.message ?? "未设置卸货单价，请联系站长" };
  const amount = uAmountFen(basisWeight, rate.rate_fen_per_ton);
  const deduction = r?.bearer === "farmer" ? amount : 0;
  const total = otherDeductionFen + deduction;
  return { weight_01kg: basisWeight, weight_state: "ready", amount_fen: amount, deduction_fen: deduction, other_deduction_fen: otherDeductionFen, total_deduction_fen: total, goods_amount_fen: goods, payable_amount_fen: goods == null ? null : goods - total, message: null };
}

function uAudit(action: string, entityNo: string, reason: string): void {
  auditLogs.unshift({ id: auditLogs.length + 1, at: uNow(), actor_id: users[0]?.id ?? 1, actor_name: users[0]?.display_name ?? "站长", action, entity: "unload", entity_no: entityNo, reason, authorized_by: null, result: "ok" });
}

import type { BankEdit } from "@/lib/party-bank-edit";
import type {
  AppSetting,
  AuditLog,
  BatchPayInput,
  BatchPayResult,
  CardIssueResult,
  CardLocateResult,
  CardPoolRow,
  DailyReport,
  Dashboard,
  DeviceConfig,
  GrainVariety,
  LedgerRow,
  MovementFilters,
  MovementPage,
  OrderFilters,
  OutboundCaptureInput,
  OutboundCloseInput,
  OutboundCompleteInput,
  OutboundDetail,
  OutboundFilters,
  OutboundOrder,
  OutboundPage,
  OutboundSaveInput,
  PageResult,
  Party,
  CustomField,
  CustomFieldEntity,
  CustomFieldValue,
  CustomFieldValueRow,
  PaymentRecord,
  PrintLog,
  PriceList,
  QualityReport,
  QcReport,
  QuickOption,
  Settlement,
  StaffLoadRow,
  Station,
  StockBalanceRow,
  StockCountCreateInput,
  StockCountDetail,
  StockCountFilters,
  StockCountPage,
  StockCountReverseInput,
  StockLossCreateInput,
  StockLossDetail,
  StockLossFilters,
  StockLossPage,
  StockLossReverseInput,
  StockSnapshot,
  StockTransferCreateInput,
  StockTransferDetail,
  StockTransferFilters,
  StockTransferPage,
  StockTransferReverseInput,
  PartyRankRow,
  Bank,
  ProcessingConfirmInput,
  ProcessingDetail,
  ProcessingFilters,
  ProcessingPage,
  ProcessingReverseInput,
  ProcessingSaveInput,
  ProcessingVoidInput,
  UserAccount,
  BagType,
  VarietyCategory,
  VarietyGrade,
  Warehouse,
  WeighOrder,
  ContractSaveInput,
  ContractTerminateInput,
  DesignateInput,
  DisbursementContract,
  DisbursementOrg,
  OrgBreakdownRow,
  OrgEnableInput,
  OrgOption,
  OrgPayInput,
  OrgPendingResult,
  OrgPendingRow,
  OrgPaymentBatch,
  OrgRegionRow,
  OrgStatusInput,
  OrgUpdateInput,
  ReconcileConfirmInput,
  ReconcileResult,
  ReconcileRow,
  RateDecision,
  UnloadConfig,
  UnloadEstimate,
  UnloadPaymentDetailRow,
  UnloadPaymentRow,
  UnloadRate,
  UnloadRecord,
  UnloadSettleInput,
  UnloadWorker,
} from "./types";
import type { CardStatus, DeviceStatus, FundAccount, FundAccountSaveInput, OrderStatus, PaperKind, PaymentMethod, PaymentMethodDef, PrintChannel } from "@/lib/constants";
import { DEFAULT_GRADE_TEMPLATE, PARTY_TYPE, VOID_REASON_MIN } from "@/lib/constants";
import { defaultGrants, permissionCatalog, type RbacMatrix } from "@/lib/rbac-defaults";
import { CUSTOM_FIELD_ENTITY } from "./types";
import { docFeeSummary } from "./fee-mock";
import { stamp, type PrintVerify } from "@/lib/print-guard";
// 价目取现行价的规则只有一份（`lookupPrice`）：制单带挂牌价、磅单改价、结算这条改价闸
// 三处都必须用同一套，否则"制单带出来的价"与"结算框铺出来的价"会不是同一个数
import { lookupPrice } from "@/lib/settle-defaults";
import { applyAlign } from "@/lib/scale-align";
import { weightValueGateOf } from "@/lib/weigh-gate";
import {
  ALL_SLOTS,
  commitCustomFieldValues,
  parties,
  customFields,
  customFieldValues,
  planCustomFieldValues,
  priceLists,
  quickOptions,
  settings,
  station,
  users,
  bagTypes,
  banks,
  varieties,
  varietyCategories,
  varietyGrades,
  gradesForVariety,
  valuesOfEntity,
  valuesOfParty,
  visibleFieldsFor,
  warehouses,
  devices,
  DEMO_ALIGN,
  orderLabel,
  previewOrderNo,
  STATION_MASTER_ID,
} from "./masters";
import {
  auditLogs,
  buildTimeline,
  orderById,
  orderOf,
  orders,
  payments,
  photosOf,
  printLogs,
  printsOf,
  qcOf,
  qcReports,
  settlements,
  settlementOfOrder,
} from "./orders";
import {
  captureOutbound,
  completeOutbound,
  createStockCount,
  createStockLoss,
  createStockTransfer,
  deleteOutbound,
  getOutbound,
  getStockCount,
  getStockLoss,
  getStockTransfer,
  listOutbound,
  listStockCounts,
  listStockLosses,
  listStockTransfers,
  reverseOutbound,
  reverseStockCount,
  reverseStockLoss,
  reverseStockTransfer,
  saveOutbound,
  stockBalance,
  stockMovements,
  stockSnapshot,
  voidOutbound,
  warehouseTotals,
  confirmProcessing,
  getProcessing,
  listProcessing,
  reverseProcessing,
  saveProcessing,
  voidProcessing,
} from "./outbound";
import {
  buildDaily,
  buildDashboard,
  buildLedger,
  buildPartyRank,
  buildQuality,
  buildStaffLoad,
  creditRows,
  paymentMethodDist,
  todayKey,
} from "./analytics";
import { amountFen, dateKey } from "./rng";

const LATENCY = 90;
function sleep(ms = LATENCY): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

/* ------------------------------------------------------- 流转卡 mock 态（06 篇） */
/** 未到终态、可被发卡/推进的磅单状态（与 Rust OPEN_STATUS、orders OPEN_WHERE 同集合） */
const OPEN_STATUSES: OrderStatus[] = ["draft", "registered", "qc_done", "gross_weighed", "tare_weighed", "reweigh", "to_settle"];

/** 卡号归一：去非字母数字、转大写（与 Rust cards::normalize_card_no 同口径） */
function normCard(raw: string): string {
  return raw.replace(/[^0-9a-zA-Z]/g, "").toUpperCase();
}

/** 编码留空时的补号：第一个没被占用的 `前缀 + width 位序号`（与 Rust `codes::next_code` 同算法） */
function nextCode(used: string[], prefix: string, width = 2): string {
  for (let n = 1; n <= 99999; n += 1) {
    const code = `${prefix}${String(n).padStart(width, "0")}`;
    if (!used.includes(code)) return code;
  }
  throw new Error(`${prefix.toUpperCase()} 编码已用尽，请手动填写一个`);
}

/** 卡池演示态：预置一叠空闲卡，浏览器里也能走完"登记→发卡→推进→回收"全链 */
const cards: CardPoolRow[] = Array.from({ length: 12 }, (_, i) => ({
  card_no: (0x04a200 + i * 4).toString(16).toUpperCase().padStart(8, "0"),
  label: `CARD-${String(i + 1).padStart(3, "0")}`,
  status: "in_pool" as CardStatus,
  order_no: null,
  issued_at: null,
  issued_by_name: null,
  remark: null,
}));

/** 业务动作补一条审计（与 auditMaster 同表同形状，动作名与真库 audit 逐字一致） */
function mkAudit(
  action: string,
  entity: string,
  entityNo: string | null,
  actorId: number | null,
  reason: string | null = null,
  at: string | null = null,
): AuditLog {
  return {
    id: auditLogs.length + 1,
    at: at ?? localIso(new Date()),
    actor_id: actorId ?? 0,
    actor_name: users.find((u) => u.id === actorId)?.display_name ?? "—",
    action,
    entity,
    entity_no: entityNo,
    reason,
    authorized_by: null,
    result: "ok",
  };
}

function statableForSummary(o: WeighOrder): boolean {
  return o.settlement_weight_01kg != null && o.status !== "voided" && o.status !== "rejected";
}

function paginateOrders(rows: WeighOrder[], page = 1, pageSize = 50): PageResult<OrderRow> {
  const start = (page - 1) * pageSize;
  const stat = rows.filter(statableForSummary);
  return {
    rows: rows.slice(start, start + pageSize).map(toRow),
    total: rows.length,
    summary: {
      count: stat.length,
      net_01kg: stat.reduce((s, o) => s + (o.net_weight_01kg ?? 0), 0),
      settle_01kg: stat.reduce((s, o) => s + (o.settlement_weight_01kg ?? 0), 0),
      goods_fen: stat.reduce((s, o) => s + (o.goods_amount_fen ?? 0), 0),
      payable_fen: stat.reduce((s, o) => s + (o.payable_amount_fen ?? 0), 0),
    },
  };
}

/** 列表不返回明细聚合，模拟"按需取" */
export type OrderRow = Omit<WeighOrder, "records" | "photos" | "prints" | "timeline">;

function toRow(o: WeighOrder): OrderRow {
  const { records: _r, photos: _p, prints: _pr, timeline: _t, ...rest } = o;
  // 人工费用派生摘要与 Rust 侧 ORDER_SELECT 的按单聚合同口径；每次取行时现算，费用登记/确认后列表立即反映。
  const fee = docFeeSummary("inbound", o.id);
  return { ...rest, fee_total_fen: fee.total_fen, fee_pending_count: fee.pending_count, fee_detail: fee.detail };
}

export interface PartyDetail extends Party {
  recent: OrderRow[];
  tareHistory: { date: string; tare_01kg: number; source: string }[];
  tare_history?: { date: string; tare_01kg: number; source: string }[];
  credit_fen: number;
  total_net_01kg: number;
}

/** 档案人像的读回形状，与 Rust `attachment::ImageForDisplay` 逐字一致（那边 camelCase）。 */
export interface PartyPhotoImage {
  /** `data:<mime>;base64,...` —— 界面直接进 img src，永远拿不到本机文件路径 */
  dataUrl: string;
  size: number;
  capturedAt: string;
}

/* ===================== 农户签约与粮款代发（浏览器预览侧的同一份口径） =====================
 * 后端 `src-tauri/src/disbursement.rs` + `settlements::pay_org_batch` 是判据的唯一出处；
 * 这里把同一套规则在内存数组上再实现一遍，让浏览器预览能演完"签约 → 指定 → 按组织付款 →
 * 分户清单"整条链。演示关系只在**第一次访问时**铺：拿两家已有银行账号的在营单位当代发组织，
 * 给若干农户签上约、把他们的未清单据归到该组织名下——与站长在桌面端手工做完同样操作的结果同形。
 * 铺的是**归属**不是金额：结算单的应付/已付数值不因代发而改变（§业务规则 6 两段账）。
 */
type OrgRec = {
  party_id: number;
  township: string | null;
  village: string | null;
  status: "active" | "disabled";
  remark: string | null;
  created_at: string;
};
const disOrgs: OrgRec[] = [];
const disContracts: DisbursementContract[] = [];
let disSeq = 0;
let disContractSeq = 0;
let disSeeded = false;

/* ===================== 企业资金账户（0056，浏览器预览侧同口径） ===================== */
const FUND_METHOD_NAME: Record<string, string> = { cash: "现金", bank: "银行转账", wechat: "微信", alipay: "支付宝", transfer: "社保卡/一卡通" };
const mockFundAccountNos = new Map<number, string>();
let fundAccountSeq = 6;
/** 支付方式注册表（§9.36）：浏览器预览与真库同形，付款渠道下拉在演示模式也能选 */
const mockPaymentMethods: PaymentMethodDef[] = [
  ["cash", "现金", "success", 10],
  ["bank", "银行转账", "info", 20],
  ["wechat", "微信", "info", 30],
  ["alipay", "支付宝", "warning", 40],
  ["transfer", "社保卡/一卡通", "info", 50],
  ["credit_writeoff", "挂账核销", "neutral", 60],
].map(([code, name, tone, sort], i) => ({
  id: i + 1,
  code: String(code),
  name: String(name),
  kind: "direct" as const,
  through_party_id: null,
  through_party_name: "",
  tone: String(tone),
  is_system: 1,
  is_active: 1,
  sort: Number(sort),
  remark: null,
}));
let pmdSeq = 6;
const fundAccounts: FundAccount[] = [
  ["ZJ001", "农行基本户", "bank", "basic", "中国农业银行", "示例粮站", "6228480000006852", 1],
  ["ZJ002", "工行一般户", "bank", "general", "中国工商银行", "示例粮站", "6222000000003291", 0],
  ["ZJ003", "农商行收粮专户", "bank", "special", "农村商业银行", "示例粮站", "6217000000008866", 0],
  ["ZJ004", "出纳现金", "cash", null, null, null, null, 1],
  ["ZJ005", "企业微信", "wechat", null, null, null, "wx_demo_5621", 1],
  ["ZJ006", "企业支付宝", "alipay", null, null, null, "ali_demo_3398", 1],
].map(([code, name, method, btype, bank, holder, no, isDef], i) => {
  const id = i + 1;
  if (no) mockFundAccountNos.set(id, String(no));
  return {
    id,
    code: String(code),
    name: String(name),
    method_code: String(method),
    method_name: FUND_METHOD_NAME[String(method)] ?? String(method),
    bank_account_type: (btype as FundAccount["bank_account_type"]) ?? null,
    bank_name: (bank as string | null) ?? null,
    account_name: (holder as string | null) ?? null,
    account_tail: no ? String(no).slice(-4) : null,
    is_default: Number(isDef),
    enabled: 1,
    sort_order: (i + 1) * 10,
    remark: null,
    created_at: "2026-01-01T08:00:00.000+08:00",
    updated_at: null,
    today_out_fen: 0,
    month_out_fen: 0,
  } satisfies FundAccount;
});

function fundAccountView(a: FundAccount): FundAccount {
  const day = disToday();
  const ym = day.slice(0, 7);
  const valid = payments.filter((p) => p.reversed === 0 && p.payer_account_id === a.id);
  return {
    ...a,
    method_name: FUND_METHOD_NAME[a.method_code] ?? a.method_name ?? a.method_code,
    today_out_fen: valid.filter((p) => p.paid_at.slice(0, 10) === day).reduce((n, p) => n + p.amount_fen, 0),
    month_out_fen: valid.filter((p) => p.paid_at.slice(0, 7) === ym).reduce((n, p) => n + p.amount_fen, 0),
  };
}

/** 与 Rust `fund_accounts::resolve_payer` 同口径：后端权威校验 + 快照 */
function mockResolvePayer(method: string, payerAccountId?: number | null) {
  if (method === "credit_writeoff") {
    if (payerAccountId != null) throw new Error("挂账核销不涉及实际资金支付，不能选择付款账户");
    return null;
  }
  let chosen = payerAccountId ?? null;
  if (chosen == null) {
    const cands = fundAccounts.filter((a) => a.method_code === method && a.enabled === 1).sort((a, b) => b.is_default - a.is_default || a.sort_order - b.sort_order || a.id - b.id);
    const pick = cands.find((a) => a.is_default === 1) ?? (cands.length === 1 ? cands[0] : undefined);
    if (pick) chosen = pick.id;
    else if (method === "bank") {
      throw new Error(cands.length === 0 ? "银行转账必须选择付款账户，请先到「资金账户」维护银行账户" : "银行转账必须明确选择付款账户");
    } else return null;
  }
  const acc = fundAccounts.find((a) => a.id === chosen);
  if (!acc) throw new Error("付款账户不存在或已删除，请刷新后重新选择");
  if (acc.enabled !== 1) throw new Error(`付款账户「${acc.name}」已停用，不能用于新增付款`);
  if (acc.method_code !== method) throw new Error(`付款账户「${acc.name}」是「${FUND_METHOD_NAME[acc.method_code] ?? acc.method_code}」账户，与当前支付方式不匹配`);
  return { id: acc.id, name: acc.name, bank_name: acc.bank_name, holder_name: acc.account_name, account_tail: acc.account_tail };
}

function payerFields(p: ReturnType<typeof mockResolvePayer>) {
  return {
    payer_account_id: p?.id ?? null,
    payer_account_name: p?.name ?? null,
    payer_bank_name: p?.bank_name ?? null,
    payer_holder_name: p?.holder_name ?? null,
    payer_account_tail: p?.account_tail ?? null,
  };
}

function disToday(): string {
  return localIso(new Date()).slice(0, 10);
}

/** 与真库 `contract_state` 同一条：到期只改这一档，不改 `status`。 */
function disState(status: string, effective: string, expiry: string | null, day: string): DisbursementContract["state"] {
  if (status === "terminated") return "terminated";
  if (effective > day) return "pending";
  if (expiry && expiry < day) return "expired";
  return "active";
}

function disAccountTail(raw: string | null | undefined): string | null {
  const d = (raw ?? "").replace(/[\s-]/g, "");
  return d ? d.slice(-4) : null;
}

function disParty(id: number | null | undefined): Party | undefined {
  return parties.find((p) => p.id === id);
}

/** 有效（今天落在区间内）签约。全模块只此一处判据，与真库 `CONTRACT_EFFECTIVE_ON` 同形。 */
function disEffective(farmerId: number, day: string): DisbursementContract | undefined {
  return disContracts
    .filter((c) => c.farmer_party_id === farmerId && disState(c.status, c.effective_date, c.expiry_date, day) === "active")
    .sort((a, b) => b.effective_date.localeCompare(a.effective_date))[0];
}

function disOrgRow(o: OrgRec, paidFrom?: string | null, paidTo?: string | null): DisbursementOrg {
  const p = disParty(o.party_id);
  const day = disToday();
  const contracts = disContracts.filter((c) => c.org_party_id === o.party_id);
  const open = settlements.filter((s) => s.status === "normal" && s.payment_status !== "paid" && s.payee_choice === "org" && s.payee_party_id === o.party_id);
  const paid = payments.filter(
    (r) => r.reversed === 0 && r.payee_party_id === o.party_id && (!paidFrom || r.paid_at.slice(0, 10) >= paidFrom) && (!paidTo || r.paid_at.slice(0, 10) <= paidTo),
  );
  return {
    id: o.party_id,
    party_id: o.party_id,
    name: p?.name ?? "（档案已删除）",
    code: p?.code ?? "",
    party_type: p?.party_type ?? "company",
    township: o.township,
    village: o.village,
    bank_name: p?.bank_name ?? null,
    bank_account_name: p?.bank_account_name ?? p?.name ?? null,
    account_tail: disAccountTail(p?.bank_account),
    status: o.status,
    remark: o.remark,
    created_at: o.created_at,
    contract_count: new Set(contracts.filter((c) => disState(c.status, c.effective_date, c.expiry_date, day) === "active").map((c) => c.farmer_party_id)).size,
    pending_review_count: new Set(
      contracts.filter((c) => c.status === "active" && disParty(c.farmer_party_id)?.default_agency_method_code != null).map((c) => c.farmer_party_id),
    ).size,
    pending_fen: open.reduce((a, s) => a + (s.payable_fen - s.paid_fen), 0),
    pending_count: open.length,
    paid_fen: paid.reduce((a, r) => a + r.amount_fen, 0),
    paid_count: paid.length,
    own_unpaid_fen: settlements
      .filter((s) => s.status === "normal" && s.payment_status !== "paid" && s.party_id === o.party_id && s.payee_choice !== "org")
      .reduce((a, s) => a + (s.payable_fen - s.paid_fen), 0),
  };
}

/** 铺一次演示关系：两家组织 + 若干签约 + 把对应未清单据归到组织名下。 */
function disSeed(): void {
  if (disSeeded) return;
  disSeeded = true;
  const basis = parties.filter((p) => p.status === "active" && p.bank_account).slice(-2);
  if (basis.length === 0) return;
  const day = disToday();
  for (const [i, p] of basis.entries()) {
    disSeq += 1;
    disOrgs.push({
      party_id: p.id,
      township: ["西华街道", "皮营街道"][i % 2],
      village: p.name.slice(0, 3),
      status: "active",
      remark: i === 0 ? "演示：村集体统代发给粮农户" : null,
      created_at: day,
    });
  }
  const orgId = disOrgs[0].party_id;
  const orgName = disParty(orgId)?.name ?? "";
  const farmers = parties.filter((p) => p.status === "active" && p.party_type === "farmer").slice(0, 5);
  for (const [i, f] of farmers.entries()) {
    disContractSeq += 1;
    // 最后一份故意给个已过去的到期日，好让「已过期要复核」那一档在预览里也看得见
    const expiry = i === farmers.length - 1 ? `${day.slice(0, 4)}-01-05` : null;
    const effective = `${day.slice(0, 4)}-01-01`;
    disContracts.push({
      id: disContractSeq,
      farmer_party_id: f.id,
      farmer_name: f.name,
      farmer_code: f.code,
      org_party_id: orgId,
      org_name: orgName,
      effective_date: effective,
      expiry_date: expiry,
      agreement_no: `XY-${day.slice(0, 4)}-${String(i + 1).padStart(2, "0")}`,
      status: "active",
      state: disState("active", effective, expiry, day),
      terminated_at: null,
      terminate_reason: null,
      remark: null,
      created_at: day,
      created_by_name: users[0]?.display_name ?? "站长",
      pending_fen: 0,
    });
  }
  // 已签约农户的未清单据归到组织名下（等同结算时选了「由该组织代发」）
  for (const s of settlements) {
    if (s.status !== "normal" || s.payment_status === "paid" || s.agency_method_code || s.payee_choice) continue;
    const c = disEffective(s.party_id, day);
    if (!c) continue;
    s.payee_choice = "org";
    s.payee_party_id = c.org_party_id;
    s.payee_party_name = c.org_name;
    s.contract_id = c.id;
    s.payee_name = c.org_name;
  }
  // 还没结算的在途单也带上推荐（真库由 ORDER_SELECT 那段 CASE 现算，界面上是同一个名字）
  for (const o of orders) {
    if (o.settled_at || o.status === "voided" || o.status === "archived") continue;
    const c = disEffective(o.party_id, day);
    if (c) o.agency_payee_name = c.org_name;
  }
}

// 载入即铺演示关系：工作台结算框要当场就看到「由某组织代发」的推荐，
// 不能等用户先点进代发组织页才有数据（真库那边由站长建好资格与签约，形状一致）。
disSeed();

export type PartyBankInput = { party_id: number; bank_name: string; holder: string; account_no: string };
type MockBank = PartyBankInput & { id: number; is_default: boolean };
let bankSeq = 0;
const partyBanks: MockBank[] = [];

function activeBanks(partyId: number) {
  const p = disParty(partyId);
  const primary = p?.bank_account?.trim();
  const holder = p?.bank_account_name?.trim() || p?.name || "";
  const bank = p?.bank_name?.trim() || "";
  const old = partyBanks.findIndex(a => a.party_id === partyId && a.is_default);
  if (old >= 0 && (partyBanks[old].account_no !== primary || partyBanks[old].bank_name !== bank || partyBanks[old].holder !== holder)) partyBanks.splice(old, 1);
  if (primary && !partyBanks.some(a => a.party_id === partyId && a.is_default)) {
    partyBanks.unshift({ id: ++bankSeq, party_id: partyId, holder, bank_name: bank, account_no: primary, is_default: true });
  }
  return partyBanks.filter(a => a.party_id === partyId);
}

function planMockBanks(partyId: number | null, name: string, edit: BankEdit) {
  const current = partyId == null ? [] : activeBanks(partyId);
  const byId = new Map(current.map(a => [a.id, a]));
  const expected = new Set(edit.expected_ids);
  if (expected.size !== edit.expected_ids.length || expected.size !== current.length || current.some(a => !expected.has(a.id)))
    throw new Error("收款账户已变更，请刷新档案后重新提交");
  if (edit.rows.length && edit.rows.filter(r => r.is_default).length !== 1)
    throw new Error("请选择一个默认收款账户");

  const seen = new Set<string>();
  const rows = edit.rows.map(r => {
    const old = r.id == null ? undefined : byId.get(r.id);
    if (r.id != null && (!old || !byId.delete(r.id))) throw new Error("账户重复或不属于当前农户单位");
    const account_no = r.account_no.trim() || old?.account_no || "";
    if ((!old || r.account_no.trim()) && !/^\d{4,40}$/.test(account_no)) throw new Error("收款账号需为 4 至 40 位数字");
    if (seen.has(account_no)) throw new Error("存在重复的收款账号");
    seen.add(account_no);
    const bank_name = r.bank_name.trim();
    if (!bank_name && old?.bank_name !== "") throw new Error("请填写开户银行");
    const holder = r.holder.trim() || name.trim();
    const unchanged = old && old.account_no === account_no && old.holder === holder &&
      old.bank_name === bank_name && old.is_default === r.is_default;
    return { id: unchanged ? old.id : null, account_no, holder, bank_name, is_default: r.is_default };
  });
  const primary = rows.find(r => r.is_default);
  return {
    fields: {
      bank_name: primary?.bank_name ?? "",
      bank_account: primary?.account_no ?? "",
      bank_account_name: edit.rows.find(r => r.is_default)?.holder.trim() ?? "",
    },
    commit(savedId: number) {
      for (let i = partyBanks.length - 1; i >= 0; i--) {
        if (partyBanks[i].party_id === savedId) partyBanks.splice(i, 1);
      }
      for (const r of rows) partyBanks.push({ ...r, id: r.id ?? ++bankSeq, party_id: savedId });
    },
  };
}

function payeeFields(partyId: number, method: string, id?: number | null) {
  if (id == null) return {};
  const a = activeBanks(partyId).find(x => x.id === id);
  if (!a || method !== "bank") throw new Error("收款账户已变更或不属于实际收款方");
  return { payee_account_id: id, payee_account_tail: a.account_no.slice(-4), payee_holder_name: a.holder, payee_bank_name: a.bank_name };
}

/* ------------------------------------------------------- RBAC 权限矩阵（演示态） */
// 浏览器预览没有真库：权限矩阵放内存，初始为出厂默认；改动本会话内生效。
let rbacGrants: Record<string, string[]> = defaultGrants();

function cloneGrants(g: Record<string, string[]>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, [...v]]));
}

function mockRbacMatrix(): RbacMatrix {
  return { permissions: permissionCatalog(), grants: cloneGrants(rbacGrants) };
}

function mockSaveRbacMatrix(grants: Record<string, string[]>): RbacMatrix {
  for (const role of Object.keys(grants)) {
    if (!(role in rbacGrants)) throw new Error(`岗位「${role}」不存在`);
  }
  const next = cloneGrants(rbacGrants);
  for (const [role, perms] of Object.entries(grants)) next[role] = [...new Set(perms)];
  if (!(next.station_master ?? []).includes("setting.write")) {
    throw new Error("站长必须保留「系统设置与基础档案」权限（setting.write），否则将无人能再调整权限矩阵");
  }
  rbacGrants = next;
  return mockRbacMatrix();
}

export const api = {
  /* ------------------------------------------------------- RBAC 权限矩阵 */
  async rbacMatrix(): Promise<RbacMatrix> {
    await sleep(0);
    return mockRbacMatrix();
  },
  async saveRbacMatrix(grants: Record<string, string[]>): Promise<RbacMatrix> {
    await sleep(0);
    return mockSaveRbacMatrix(grants);
  },
  async partyBankAccounts(partyId: number) {
    return activeBanks(partyId).map(({ id, holder, bank_name, account_no, is_default }) =>
      ({ id, holder, bank_name, tail: account_no.slice(-4), is_default }));
  },
  async addPartyBankAccount(input: PartyBankInput) {
    if (activeBanks(input.party_id).some(a => a.account_no === input.account_no)) throw new Error("该收款账户已存在");
    partyBanks.push({ ...input, id: ++bankSeq, is_default: false });
  },
  async disablePartyBankAccount(partyId: number, id: number) {
    const i = partyBanks.findIndex(a => a.party_id === partyId && a.id === id && !a.is_default);
    if (i < 0) throw new Error("账户不可停用");
    partyBanks.splice(i, 1);
  },
  /* ------------------------------------------------------------ 元信息 */
  async station(): Promise<Station> {
    await sleep(0);
    return station;
  },

  async staff(): Promise<UserAccount[]> {
    await sleep(0);
    return users;
  },

  async dashboard(from: string, to: string): Promise<Dashboard> {
    await sleep();
    return buildDashboard(from, to);
  },

  /* ----------------------------------------------------------- 磅单 */
  async listOrders(f: OrderFilters): Promise<PageResult<OrderRow>> {
    await sleep();
    const page = f.page ?? 1;
    const pageSize = f.pageSize ?? 50;
    const kw = (f.keyword ?? "").trim().toLowerCase();
    let rows = orders.filter((o) => {
      if (f.dateFrom && o.business_date < f.dateFrom) return false;
      if (f.dateTo && o.business_date > f.dateTo) return false;
      if (f.status && f.status !== "all" && o.status !== f.status) return false;
      if (f.varietyId && f.varietyId !== "all" && o.variety_id !== f.varietyId) return false;
      // 类别过滤：比对商品的多级分类文本（seed 与改判时都写在 order.variety_category 上，与真库同源）
      if (f.category && f.category !== "all" && o.variety_category !== f.category) return false;
      // 等级过滤：与真库 `list_orders` 同源，等值比对磅单上落的那串等级文本
      if (f.grade && f.grade !== "all" && o.grade !== f.grade) return false;
      if (f.paymentStatus && f.paymentStatus !== "all" && o.payment_status !== f.paymentStatus) return false;
      if (f.weightSource && f.weightSource !== "all" && o.weight_source !== f.weightSource) return false;
      if (f.partyId && f.partyId !== "all" && o.party_id !== f.partyId) return false;
      // 「代发组织」过滤：与真库 list_orders 同源——已结算看结算单收款组织（payee_party_id），
      // 未结算看该户业务日的生效签约组织。mock 的代发组织一律落 payee_party_id，
      // 旧口径 agency_method_code→through_party 没有种子，不追那条分支。
      if (f.agencyOrgId && f.agencyOrgId !== "all") {
        const s = settlementOfOrder(o.id);
        const hit = s && s.status === "normal"
          ? s.payee_party_id === f.agencyOrgId
          : disEffective(o.party_id, o.business_date)?.org_party_id === f.agencyOrgId;
        if (!hit) return false;
      }
      if (kw) {
        const hay = `${o.order_no} ${o.party_name} ${o.id_card_no.slice(-4)} ${o.vehicle_no ?? ""}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    const key = f.sort ?? "registered_at";
    const dir = f.order === "asc" ? 1 : -1;
    rows = rows.slice().sort((a, b) => {
      const av = (a as unknown as Record<string, unknown>)[key];
      const bv = (b as unknown as Record<string, unknown>)[key];
      if (av == null) return 1;
      if (bv == null) return -1;
      return av > bv ? dir : av < bv ? -dir : 0;
    });
    return paginateOrders(rows, page, pageSize);
  },

  async getOrder(no: string): Promise<WeighOrder | null> {
    await sleep();
    const o = orderOf(no);
    if (!o) return null;
    // 详情/打印拿到的磅单对象也必须带人工费用派生摘要，与 Rust ORDER_SELECT 的 order_get 同口径
    const fee = docFeeSummary("inbound", o.id);
    return {
      ...o,
      fee_total_fen: fee.total_fen,
      fee_pending_count: fee.pending_count,
      fee_detail: fee.detail,
      records: o.records ?? [],
      photos: photosOf(o),
      prints: printsOf(no),
      timeline: buildTimeline(o),
    };
  },

  async openOrders(): Promise<WeighOrder[]> {
    await sleep(0);
    const OPEN: OrderStatus[] = ["draft", "registered", "qc_done", "gross_weighed", "tare_weighed", "reweigh", "to_settle"];
    return orders.filter((o) => OPEN.includes(o.status));
  },

  /* ---------------------------------------------------------- 售粮人 */
  /**
   * 档案列表。真库把自定义字段值一并带出（要铺列、要按值检索），mock 同一形状：
   * 每次读都从 `customFieldValues` 现堆一份挂到行上——那张堆才是值的唯一真相，
   * `parties[i].custom_fields` 只是占位，免得两处各存一份改一路忘一路。
   *
   * 关键字检索也吃字段值与字段名（03 §9.31）：站长按「所属村集体经济组织」筛人，
   * 比先想起那户叫什么更常见。已停用的字段不参与——停用的意思是"别再按它找人"。
   */
  async listParties(keyword = "", type?: Party["party_type"] | "all"): Promise<Party[]> {
    await sleep();
    const kw = keyword.trim().toLowerCase();
    const activeLabels = new Map(customFields.filter((f) => f.is_active === 1).map((f) => [f.id, f.label]));
    return parties
      .filter((p) => {
        if (type && type !== "all" && p.party_type !== type) return false;
        if (!kw) return true;
        const cf = valuesOfParty(p.id)
          .filter((v) => activeLabels.has(v.field_id))
          .map((v) => `${activeLabels.get(v.field_id)} ${v.value_text}`)
          .join(" ");
        return `${p.name} ${p.code} ${p.id_card_no} ${p.phone} ${p.default_vehicle_no ?? ""} ${cf}`
          .toLowerCase()
          .includes(kw);
      })
      .map((p) => ({ ...p, custom_fields: valuesOfParty(p.id) }));
  },

  async getParty(id: number): Promise<PartyDetail | null> {
    await sleep();
    const p = parties.find((x) => x.id === id);
    if (!p) return null;
    const mine = orders.filter((o) => o.party_id === id);
    return {
      ...p,
      custom_fields: valuesOfParty(id),
      recent: mine.slice(0, 8).map(toRow),
      tareHistory: mine
        .filter((o) => o.tare_weight_01kg != null)
        .slice(0, 12)
        .map((o) => ({ date: o.business_date, tare_01kg: o.tare_weight_01kg!, source: o.weight_source })),
      credit_fen: settlements.filter((s) => s.party_id === id && s.status === "normal").reduce((s, x) => s + (x.payable_fen - x.paid_fen), 0),
      total_net_01kg: mine.filter(statableForSummary).reduce((s, o) => s + (o.net_weight_01kg ?? 0), 0),
    };
  },

  /**
   * 档案人像（02 §F3.1 选填项）。真库读的是 AppData 里那个附件文件；mock 没有文件系统，
   * 就按姓名首字生成一张同样比例的演示头像——为的是浏览器预览里"这张档案有没有照片"
   * 看得出来差别，而不是统一一片空白。
   */
  async partyPhoto(partyId: number): Promise<PartyPhotoImage | null> {
    await sleep();
    const p = parties.find((x) => x.id === partyId);
    if (!p || p.photo_attachment_id == null) return null;
    return { dataUrl: demoAvatar(p.name), size: 4096, capturedAt: p.created_at };
  },

  /**
   * 证号明文的读通道，对应真库 `party_id_card`（04 §3.3）。真库那侧每读一次落一条
   * `pii.read`；mock 没有审计链可写，**如实不做留痕**——与 `lib/export-csv.tsx` 那句
   * "浏览器预览没有文件系统，如实回落到浏览器下载、不演已保存"是同一条脾气。
   * 没采集证号的档案回 null，界面按"未采集"处理，不是错误。
   */
  async partyIdCard(partyId: number): Promise<string | null> {
    await sleep();
    const p = parties.find((x) => x.id === partyId);
    return p && p.id_card_no.trim() !== "" ? p.id_card_no : null;
  },

  /**
   * 过磅抓拍图的读通道，对应真库 `capture_photo`（键是 **attachment.id**，不是记录 id——
   * 一次过磅最多 3 台相机各一张，墙上逐张列）。mock 没有文件系统：拿附件 id 回查它属于哪张
   * 单的哪一捕，按记录 `has_photo` 回一张演示抓拍（含车牌/时标占位），缺图占位格回 null——
   * 界面这一侧与真库完全不区分两者，形状必须与 `PartyPhotoImage` 一致。
   */
  async capturePhoto(attachmentId: number): Promise<PartyPhotoImage | null> {
    await sleep();
    for (const o of orders) {
      const tile = photosOf(o).find((p) => p.id === attachmentId);
      if (!tile) continue;
      if (tile.missing) return null;
      return {
        dataUrl: demoCapture(tile.label, o.vehicle_no ?? "", tile.captured_at),
        size: 4096,
        capturedAt: tile.captured_at,
      };
    }
    return null;
  },

  /**
   * 换/清档案人像，对应真库 `party_photo_set`。
   * `source_path` 是操作员本机选中的图片路径（读卡带入时是读卡器本次落出的暂存文件），
   * 空串＝清除。mock 不真的读文件，只把这行档案的附件引用挪个位置并留审计。
   */
  async setPartyPhoto(input: {
    party_id: number;
    source_path: string;
    operator_id: number;
    source_label?: string | null;
  }): Promise<Party> {
    await sleep(80);
    const idx = parties.findIndex((x) => x.id === input.party_id);
    if (idx < 0) throw new Error("该售粮人档案不存在或已删除，无法保存照片");
    const clear = input.source_path.trim() === "";
    const next: Party = { ...parties[idx], photo_attachment_id: clear ? null : 9000 + input.party_id };
    parties[idx] = next;
    auditMaster(
      clear ? "party.photo.clear" : "party.photo.update",
      "party",
      next.code,
      input.operator_id,
      clear ? null : (input.source_label ?? null),
    );
    return next;
  },

  /**
   * 读卡核对通过 → 升级「已核验」，对应真库 `party_verify_set`。
   * 三道闸与后端同一份口径：档案没证号拒、卡面与档案不一致拒、已经是 1 的空操作
   * （不动审计，免得审计里多出一条没发生的修改）。报错都不回证号原文，脱敏归界面。
   */
  async setPartyVerified(input: { party_id: number; id_card_no: string; operator_id: number }): Promise<Party> {
    await sleep(80);
    const idx = parties.findIndex((x) => x.id === input.party_id);
    if (idx < 0) throw new Error("该售粮人档案不存在或已删除，无法核验");
    const party = parties[idx];
    const onFile = party.id_card_no.trim().toUpperCase();
    if (!onFile) throw new Error("这张档案没登记证件号，核对无从比起：请把证号采进档案后再核");
    const onCard = input.id_card_no.trim().toUpperCase();
    if (!onCard) throw new Error("没拿到本次读卡读到的证号，无法核验");
    if (onCard !== onFile) throw new Error("卡面证号与这张档案不一致，未写核验标记");
    if (party.id_card_verified === 1) return party;
    const next: Party = { ...party, id_card_verified: 1 };
    parties[idx] = next;
    auditMaster("party.verify", "party", next.code, input.operator_id, "读卡核对：卡面证号与档案一致");
    return next;
  },

  /**
   * 就地改档案联系电话，对应真库 `party_phone_set`。四道闸同一份口径：归一后同值算空
   * 操作（不动审计）、撞号点名占用方、只动电话这一个字段。报错文案与真库逐字一致。
   *
   * 一处形状差异要说清：真库清空写的是 `NULL`（`uk_party_phone` 不顶掉彼此），mock 的
   * `Party.phone` 是非空 `string`，用空串表达同一件事——`PARTY_SELECT` 那句 `COALESCE`
   * 本来就是把 NULL 折成空串下发的，界面看到的形状两边一致。
   */
  async setPartyPhone(input: { party_id: number; phone: string; operator_id: number }): Promise<Party> {
    await sleep(80);
    const idx = parties.findIndex((x) => x.id === input.party_id);
    if (idx < 0) throw new Error("该售粮人档案不存在或已删除，无法维护联系电话");
    const party = parties[idx];
    const phone = phoneKey(input.phone);
    if (phone === phoneKey(party.phone)) return party;
    // 只查电话那一半：证号传 null，assertPartyUnique 会跳过证号那条
    assertPartyUnique(null, phone, party.id);
    const next: Party = { ...party, phone };
    parties[idx] = next;
    const dash = (s: string) => (s === "" ? "—" : s);
    auditMaster(
      "party.phone.update",
      "party",
      next.code,
      input.operator_id,
      `联系电话 ${dash(phoneKey(party.phone))} → ${dash(phone)}`,
    );
    return next;
  },

  /* ---------------------------------------------------------- 化验 */
  async listQc(opts: { onlyPending?: boolean; keyword?: string } = {}): Promise<QcReport[]> {
    await sleep();
    const kw = (opts.keyword ?? "").trim().toLowerCase();
    return qcReports.filter((q) => {
      if (opts.onlyPending) return false;
      if (kw && !`${q.report_no} ${q.order_no} ${q.party_name} ${q.sample_no}`.toLowerCase().includes(kw)) return false;
      return true;
    });
  },

  async getQc(reportNo: string): Promise<{ report: QcReport; first?: QcReport } | null> {
    await sleep();
    const r = qcReports.find((x) => x.report_no === reportNo);
    if (!r) return null;
    const first = r.first_report_id ? qcReports.find((x) => x.id === r.first_report_id) : undefined;
    return { report: r, first };
  },

  /** 待检队列：已登记但还没有有效化验单的磅单 */
  async qcQueue(): Promise<WeighOrder[]> {
    await sleep();
    return orders.filter((o) => (o.status === "registered" || o.status === "draft") && qcOf(o.qc_report_id) == null);
  },

  /* -------------------------------------------------------- 结算/付款 */
  async listSettlements(filter: { paymentStatus?: Settlement["payment_status"] | "all"; keyword?: string; unpaidOnly?: boolean } = {}): Promise<Settlement[]> {
    await sleep();
    const kw = (filter.keyword ?? "").trim().toLowerCase();
    return settlements.filter((s) => {
      if (filter.paymentStatus && filter.paymentStatus !== "all" && s.payment_status !== filter.paymentStatus) return false;
      // 批量付款：只列未付清且未撤销的票（与 reports.rs 的 unpaid_only 同口径）
      if (filter.unpaidOnly && !(s.status === "normal" && s.payment_status !== "paid")) return false;
      if (kw && !`${s.settle_no} ${s.party_name}`.toLowerCase().includes(kw)) return false;
      return true;
    });
  },

  /** 待结算池：已到 to_settle 的磅单，按售粮人分组 */
  async pendingSettlements(): Promise<{ party: Party; rows: WeighOrder[] }[]> {
    await sleep();
    const pool = orders.filter((o) => o.status === "to_settle" || o.status === "reweigh");
    const map = new Map<number, WeighOrder[]>();
    for (const o of pool) {
      const arr = map.get(o.party_id) ?? [];
      arr.push(o);
      map.set(o.party_id, arr);
    }
    return Array.from(map.entries())
      .map(([pid, rows]) => ({ party: parties.find((p) => p.id === pid)!, rows }))
      .sort((a, b) => b.rows.length - a.rows.length);
  },

  /* ------------------------------------------------------ 支付方式注册表（§9.36） */
  async paymentMethods(): Promise<PaymentMethodDef[]> {
    await sleep(0);
    return mockPaymentMethods.map((m) => ({ ...m }));
  },

  async savePaymentMethod(input: { id?: number; code?: string; name?: string; kind?: string; through_party_id?: number | null; tone?: string; sort?: number; remark?: string }): Promise<PaymentMethodDef> {
    await sleep(40);
    const cur = input.id != null ? mockPaymentMethods.find((m) => m.id === input.id) : undefined;
    if (input.id != null && !cur) throw new Error("支付方式不存在");
    if (cur?.is_system === 1 && (input.code != null || input.name != null || input.kind != null)) {
      throw new Error("内置支付方式不可修改编码、名称或类型");
    }
    const name = input.name?.trim();
    if (name && mockPaymentMethods.some((m) => m.id !== input.id && m.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("已有同名支付方式，请换一个名称");
    }
    if (cur) {
      Object.assign(cur, {
        name: name || cur.name,
        tone: input.tone !== undefined ? input.tone || null : cur.tone,
        sort: input.sort ?? cur.sort,
        remark: input.remark !== undefined ? input.remark?.trim() || null : cur.remark,
      } as Partial<PaymentMethodDef>);
      return { ...cur };
    }
    const code = input.code?.trim().toLowerCase() || `custom_${(pmdSeq + 1).toString(16)}${Date.now().toString(16).slice(-6)}`;
    if (mockPaymentMethods.some((m) => m.code === code)) throw new Error(`编码「${code}」已存在`);
    const created: PaymentMethodDef = {
      id: ++pmdSeq,
      code,
      name: name || "新支付方式",
      kind: (input.kind as PaymentMethodDef["kind"]) ?? "direct",
      through_party_id: null,
      through_party_name: "",
      tone: input.tone || "neutral",
      is_system: 0,
      is_active: 1,
      sort: input.sort ?? mockPaymentMethods.reduce((mx, m) => Math.max(mx, m.sort), 0) + 10,
      remark: input.remark?.trim() || null,
    };
    mockPaymentMethods.push(created);
    return { ...created };
  },

  async setPaymentMethodActive(id: number, active: boolean): Promise<PaymentMethodDef> {
    await sleep(30);
    const m = mockPaymentMethods.find((x) => x.id === id);
    if (!m) throw new Error("支付方式不存在");
    m.is_active = active ? 1 : 0;
    return { ...m };
  },

  async deletePaymentMethod(id: number): Promise<string> {
    await sleep(30);
    const i = mockPaymentMethods.findIndex((x) => x.id === id);
    if (i < 0) throw new Error("支付方式不存在");
    const m = mockPaymentMethods[i];
    if (m.is_system === 1) throw new Error("内置支付方式不能删除，可以停用");
    if (payments.some((p) => p.method === m.code)) throw new Error("该支付方式已被单据或档案引用，不能删除，请改为停用");
    mockPaymentMethods.splice(i, 1);
    return m.code;
  },

  /* ------------------------------------------------------ 企业资金账户（0056） */
  async fundAccounts(): Promise<FundAccount[]> {
    await sleep(0);
    return fundAccounts.map(fundAccountView).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  },

  async saveFundAccount(input: FundAccountSaveInput): Promise<FundAccount> {
    await sleep(60);
    const name = input.name.trim();
    if (!name) throw new Error("请填写账户名称");
    const method = input.method_code.trim();
    if (!method) throw new Error("请选择支付方式");
    if (method === "credit_writeoff") throw new Error("挂账核销不涉及实际资金支付，不能设置资金账户");
    const cur = input.id != null ? fundAccounts.find((a) => a.id === input.id) : undefined;
    if (input.id != null && !cur) throw new Error("资金账户不存在或已删除");
    if (fundAccounts.some((a) => a.id !== input.id && a.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("已有同名资金账户，请换一个名称");
    }
    const referenced = cur ? payments.some((p) => p.payer_account_id === cur.id) : false;
    if (cur && cur.method_code !== method && referenced) throw new Error("该资金账户已发生付款，不能修改支付方式；请停用旧账户后新建");
    const isBank = method === "bank";
    const methodChanged = !!cur && cur.method_code !== method;
    const type = isBank ? (input.bank_account_type ?? (cur?.method_code === "bank" ? cur.bank_account_type : null)) : null;
    if (isBank && !type) throw new Error("银行账户请选择账户性质（基本户/一般户/专用户/临时户/其他）");
    if (!isBank && input.bank_account_type) throw new Error("只有银行账户需要选择账户性质");
    const bankName = isBank ? (input.bank_name?.trim() || (cur?.method_code === "bank" ? cur.bank_name : null)) : input.bank_name?.trim() || null;
    if (isBank && !bankName) throw new Error("银行账户请填写开户银行及支行全称");
    const holder = isBank ? (input.account_name?.trim() || (cur?.method_code === "bank" ? cur.account_name : null)) : input.account_name?.trim() || null;
    if (isBank && !holder) throw new Error("银行账户请填写开户户名");
    const noIn = (input.account_no ?? "").trim().replace(/\s+/g, "") || null;
    let tail = cur?.account_tail ?? null;
    if (noIn) {
      if (isBank && (noIn.length < 4 || noIn.length > 32 || !/^\d+$/.test(noIn))) throw new Error("银行账号应为 4~32 位数字");
      if (!isBank && noIn.length < 4) throw new Error("账号（尾号）至少填写 4 位");
      if (cur && referenced && mockFundAccountNos.get(cur.id) !== noIn) throw new Error("该资金账户已发生付款，不能直接更换账号；请停用旧账户后新建");
      tail = noIn.slice(-4);
    } else if (!cur) {
      if (isBank) throw new Error("银行账户请填写完整账号");
    } else if (methodChanged) {
      if (isBank) throw new Error("更换支付方式为银行转账后请重新填写完整账号");
      tail = null;
      mockFundAccountNos.delete(cur.id);
    } else if (isBank && !mockFundAccountNos.get(cur.id)) {
      throw new Error("银行账户请填写完整账号");
    }
    const enabled = input.enabled ?? true;
    const wantDef = input.is_default ?? false;
    if (wantDef && !enabled) throw new Error("停用中的账户不能设为默认账户");
    if (!cur) {
      const id = ++fundAccountSeq;
      if (noIn) mockFundAccountNos.set(id, noIn);
      if (wantDef) fundAccounts.forEach((a) => { if (a.method_code === method) a.is_default = 0; });
      const created: FundAccount = { id, code: input.code?.trim() || `ZJ${String(id).padStart(3, "0")}`, name, method_code: method, method_name: FUND_METHOD_NAME[method] ?? method, bank_account_type: isBank ? type : null, bank_name: bankName, account_name: holder, account_tail: tail, is_default: wantDef ? 1 : 0, enabled: enabled ? 1 : 0, sort_order: input.sort_order ?? (fundAccounts.filter((a) => a.method_code === method).length + 1) * 10, remark: input.remark?.trim() || null, created_at: localIso(new Date()), updated_at: null, today_out_fen: 0, month_out_fen: 0 };
      fundAccounts.push(created);
      return fundAccountView(created);
    }
    if (noIn) mockFundAccountNos.set(cur.id, noIn);
    if (enabled) {
      if (input.is_default === true) {
        fundAccounts.forEach((a) => { if (a.method_code === method && a.id !== cur.id) a.is_default = 0; });
        cur.is_default = 1;
      } else if (input.is_default === false) cur.is_default = 0;
    } else cur.is_default = 0;
    Object.assign(cur, {
      code: input.code?.trim() || cur.code,
      name,
      method_code: method,
      method_name: FUND_METHOD_NAME[method] ?? method,
      bank_account_type: isBank ? type : null,
      bank_name: bankName,
      account_name: holder,
      account_tail: tail,
      enabled: enabled ? 1 : 0,
      sort_order: input.sort_order ?? cur.sort_order,
      remark: input.remark?.trim() || null,
      updated_at: localIso(new Date()),
    } satisfies Partial<FundAccount>);
    return fundAccountView(cur);
  },

  async setFundAccountActive(id: number, active: boolean): Promise<FundAccount> {
    await sleep(40);
    const a = fundAccounts.find((x) => x.id === id);
    if (!a) throw new Error("资金账户不存在或已删除");
    a.enabled = active ? 1 : 0;
    if (!active) a.is_default = 0;
    a.updated_at = localIso(new Date());
    return fundAccountView(a);
  },

  async setFundAccountDefault(id: number): Promise<FundAccount> {
    await sleep(40);
    const a = fundAccounts.find((x) => x.id === id);
    if (!a) throw new Error("资金账户不存在或已删除");
    if (a.enabled !== 1) throw new Error("停用中的账户不能设为默认账户，请先启用");
    fundAccounts.forEach((x) => { if (x.method_code === a.method_code && x.id !== id) x.is_default = 0; });
    a.is_default = 1;
    a.updated_at = localIso(new Date());
    return fundAccountView(a);
  },

  async deleteFundAccount(id: number): Promise<string> {
    await sleep(40);
    const i = fundAccounts.findIndex((x) => x.id === id);
    if (i < 0) throw new Error("资金账户不存在或已删除");
    if (payments.some((p) => p.payer_account_id === id)) throw new Error("该资金账户已发生付款，只能停用，不能删除");
    const [removed] = fundAccounts.splice(i, 1);
    mockFundAccountNos.delete(id);
    return removed.code;
  },

  async revealFundAccount(id: number): Promise<string> {
    await sleep(30);
    const a = fundAccounts.find((x) => x.id === id);
    if (!a) throw new Error("资金账户不存在或已删除");
    const no = mockFundAccountNos.get(id);
    if (!no) throw new Error(`资金账户「${a.name}」没有登记完整账号`);
    return no;
  },

  async listPayments(from: string, to: string): Promise<PaymentRecord[]> {
    await sleep();
    return payments.filter((p) => {
      const d = p.paid_at.slice(0, 10);
      return d >= from && d <= to;
    });
  },

  async credits() {
    await sleep();
    return creditRows();
  },

  async paymentMethodDist(from: string, to: string) {
    await sleep(0);
    return paymentMethodDist(from, to);
  },

  /* ---------------------------------------------------------- 主数据 */
  async varieties(): Promise<GrainVariety[]> {
    await sleep(0);
    // 与 listParties 同一做法：值那张堆才是唯一真相，每次读现挂到行上
    return varieties.map((v) => ({ ...v, custom_fields: valuesOfEntity("grain_variety", v.id) }));
  },

  /**
   * 仓房档案 + 库存那一格。种子只带档案态（含期初），结存/待入账每次现算——
   * 与桌面端 `masters::list_warehouses` 同一形状：档案页与制单去向下拉都只发这一个请求。
   */
  async warehouses(): Promise<Warehouse[]> {
    await sleep(0);
    const totals = warehouseTotals();
    return warehouses.map((w) => {
      const t = totals.get(w.id);
      const balance = t?.balance_01kg ?? 0;
      const pending = t?.pending_in_01kg ?? 0;
      return {
        ...w,
        balance_01kg: balance,
        pending_in_01kg: pending,
        // 1 吨 = 10000 个 0.1kg；容量没核定就留 NULL，不替站长猜一个"能装多少"
        remain_01kg: w.capacity_ton == null ? null : Math.round(w.capacity_ton * 10_000) - balance - pending,
      };
    });
  },

  async prices(): Promise<PriceList[]> {
    await sleep(0);
    return priceLists;
  },

  async settings(): Promise<AppSetting[]> {
    await sleep(0);
    // 返回副本：saveSetting 就地改的是同一批对象，直接把原数组交给 react-query 时
    // 结构 Sharing 见到相同引用会当成"没变"，参数改了界面却不刷新（241 纸张等分踩过）。
    return settings.map((s) => ({ ...s }));
  },

  async slots() {
    await sleep(0);
    return ALL_SLOTS;
  },

  /* ------------------------------------------------ 常用语快捷选项（可后台维护） */
  /** 整表读出（含停用）：字段用侧的下拉由 `useQuickOptions` 按 kind + is_active 过滤 */
  async quickOptions(): Promise<QuickOption[]> {
    await sleep(0);
    return quickOptions.map((r) => ({ ...r }));
  },

  /**
   * 新增 / 修改一条常用语。与真库 `quick_option_save` 同一套闸：分类必须在白名单内、
   * 简称与内容不为空；落库是自由文本，不做枚举锁死。返回重新读出的那一行。
   */
  async saveQuickOption(
    input: Partial<QuickOption> & { kind: QuickOption["kind"]; label: string; value: string; operator_id: number; id?: number | null },
  ): Promise<QuickOption> {
    await sleep(60);
    const kind = input.kind;
    const label = input.label.trim();
    const value = input.value.trim();
    if (!label) throw new Error("简称必填：下拉清单上就显示这几个字");
    if (!value) throw new Error("完整内容必填：点一下要填进文本框的就是这句话");
    const idx = input.id != null ? quickOptions.findIndex((r) => r.id === input.id) : -1;
    /** 与真库同口径：排序号只有大于 0 才算数，否则排到同类末尾（含被改的本行，故清空即"挪到最后"） */
    const nextSortOrder = () =>
      quickOptions.filter((r) => r.kind === kind).reduce((m, r) => Math.max(m, r.sort_order), 0) + 1;
    if (idx >= 0) {
      const next: QuickOption = {
        ...quickOptions[idx],
        kind,
        label,
        value,
        sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : nextSortOrder(),
        is_active: input.is_active ?? quickOptions[idx].is_active,
        id: quickOptions[idx].id,
      };
      quickOptions[idx] = next;
      auditMaster("quick_option.update", "quick_option", kind, input.operator_id, label);
      return { ...next };
    }
    const created: QuickOption = {
      id: quickOptions.reduce((m, r) => Math.max(m, r.id), 0) + 1,
      kind,
      label,
      value,
      sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : nextSortOrder(),
      is_active: input.is_active ?? 1,
    };
    quickOptions.push(created);
    auditMaster("quick_option.create", "quick_option", kind, input.operator_id, label);
    return { ...created };
  },

  /** 删除一条常用语。单据存的是那句文本本身、不引用本表行，删了不动历史。 */
  async deleteQuickOption(input: { id: number; operator_id: number }): Promise<QuickOption> {
    await sleep(60);
    const idx = quickOptions.findIndex((r) => r.id === input.id);
    if (idx < 0) throw new Error("这条常用语不存在");
    const [removed] = quickOptions.splice(idx, 1);
    auditMaster("quick_option.delete", "quick_option", removed.kind, input.operator_id, removed.label);
    return removed;
  },

  /* ------------------------------------------------ 商品等级字典（§9.29，可后台维护） */
  /** 某商品的等级（含停用行，档案整页维护要看得到；下拉由 `useGradesForVariety` 按 is_active 过滤） */
  async varietyGrades(varietyId: number): Promise<VarietyGrade[]> {
    await sleep(0);
    return varietyGrades.filter((g) => g.variety_id === varietyId).map((g) => ({ ...g }));
  },

  /** 全部商品的等级整表（与真库 `master_variety_grades_all` 同形）：磅单中心「等级」筛选的跨商品候选 */
  async varietyGradesAll(): Promise<VarietyGrade[]> {
    await sleep(0);
    return varietyGrades.map((g) => ({ ...g }));
  },

  /**
   * 新增 / 修改一条商品等级。与真库 `master_save_variety_grade` 同闸：商品必须存在、
   * 名称不为空、同商品不重名；落库是自由文本不做枚举锁死。排序号 ≤0 排到本商品末尾。
   */
  async saveVarietyGrade(
    input: Partial<VarietyGrade> & {
      variety_id: number;
      name: string;
      operator_id: number;
      id?: number | null;
    },
  ): Promise<VarietyGrade> {
    await sleep(60);
    const name = input.name.trim();
    if (!name) throw new Error("等级名称必填");
    if (!varieties.some((v) => v.id === input.variety_id)) throw new Error("所选商品不存在或已删除");
    if (varietyGrades.some((g) => g.variety_id === input.variety_id && g.name === name && g.id !== input.id)) {
      throw new Error(`该商品已有等级「${name}」，换一个`);
    }
    const nextSortOrder = () =>
      varietyGrades.filter((g) => g.variety_id === input.variety_id).reduce((m, g) => Math.max(m, g.sort_order), 0) + 1;
    const idx = input.id != null ? varietyGrades.findIndex((g) => g.id === input.id) : -1;
    if (idx >= 0) {
      const next: VarietyGrade = {
        ...varietyGrades[idx],
        variety_id: input.variety_id,
        name,
        sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : nextSortOrder(),
        is_active: input.is_active ?? varietyGrades[idx].is_active,
      };
      varietyGrades[idx] = next;
      auditMaster("variety_grade.update", "variety_grade", String(input.variety_id), input.operator_id, name);
      return { ...next };
    }
    const created: VarietyGrade = {
      id: varietyGrades.reduce((m, g) => Math.max(m, g.id), 0) + 1,
      variety_id: input.variety_id,
      name,
      sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : nextSortOrder(),
      is_active: input.is_active ?? 1,
    };
    varietyGrades.push(created);
    auditMaster("variety_grade.create", "variety_grade", String(input.variety_id), input.operator_id, name);
    return { ...created };
  },

  /** 删除一条等级。单据存的是那串等级文本本身、不引用本表行，删了不动历史。 */
  async deleteVarietyGrade(input: { id: number; operator_id: number }): Promise<VarietyGrade> {
    await sleep(60);
    const idx = varietyGrades.findIndex((g) => g.id === input.id);
    if (idx < 0) throw new Error("这条等级不存在");
    const [removed] = varietyGrades.splice(idx, 1);
    auditMaster("variety_grade.delete", "variety_grade", String(removed.variety_id), input.operator_id, removed.name);
    return removed;
  },

  /* ------------------------------------------------ 商品分类字典（§9.30，「类别」候选清单） */
  /** 分类整表（含停用行，档案维护页要看得到；商品「类别」下拉由前端按 is_active 过滤） */
  async varietyCategories(): Promise<VarietyCategory[]> {
    await sleep(0);
    return varietyCategories.map((c) => ({ ...c }));
  },

  /**
   * 新增 / 修改一条分类。与真库 `master_save_variety_category` 同闸：名称必填、全局不重名。
   * 落库是自由文本，商品 category 存的就是这串文本本身。排序号 ≤0 排到末尾。
   */
  async saveVarietyCategory(
    input: Partial<VarietyCategory> & { name: string; operator_id: number; id?: number | null },
  ): Promise<VarietyCategory> {
    await sleep(60);
    const name = input.name.trim();
    if (!name) throw new Error("分类名称必填");
    if (varietyCategories.some((c) => c.name === name && c.id !== input.id)) {
      throw new Error(`已有同名分类「${name}」，换一个`);
    }
    const idx = input.id != null ? varietyCategories.findIndex((c) => c.id === input.id) : -1;
    if (idx >= 0) {
      const next: VarietyCategory = {
        ...varietyCategories[idx],
        name,
        sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : varietyCategories[idx].sort_order,
        is_active: input.is_active ?? varietyCategories[idx].is_active,
      };
      varietyCategories[idx] = next;
      auditMaster("variety_category.update", "variety_category", name, input.operator_id);
      return { ...next };
    }
    const created: VarietyCategory = {
      id: varietyCategories.reduce((m, c) => Math.max(m, c.id), 0) + 1,
      name,
      sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : varietyCategories.length + 1,
      is_active: input.is_active ?? 1,
    };
    varietyCategories.push(created);
    auditMaster("variety_category.create", "variety_category", name, input.operator_id);
    return { ...created };
  },

  /** 删除一条分类。物理删（与等级同口径）：商品 category 存的是文本本身、不引用本表行，删了不动历史。 */
  async deleteVarietyCategory(input: { id: number; operator_id: number }): Promise<VarietyCategory> {
    await sleep(60);
    const idx = varietyCategories.findIndex((c) => c.id === input.id);
    if (idx < 0) throw new Error("这条分类不存在");
    const [removed] = varietyCategories.splice(idx, 1);
    auditMaster("variety_category.delete", "variety_category", removed.name, input.operator_id);
    return removed;
  },

  /* ------------------------------------------------ 袋型字典（§9.52，迁移 0067，出库按袋计量） */
  /** 袋型整表（含停用行，档案维护页要看得到；出库表单下拉由前端按 is_active 过滤） */
  async bagTypes(): Promise<BagType[]> {
    await sleep(0);
    return bagTypes.map((b) => ({ ...b }));
  },

  /** 新增 / 修改一条袋型：与真库 `master_save_bag_type` 同口径（名称必填不重名、单袋重量为正） */
  async saveBagType(
    input: Partial<BagType> & { name: string; weight_01kg: number; operator_id: number; id?: number | null },
  ): Promise<BagType> {
    await sleep(60);
    const name = input.name.trim();
    if (!name) throw new Error("袋型名称必填");
    if ([...name].length > 30) throw new Error("袋型名称不得超过 30 个字，简写一下（如：吨袋、25kg小袋）");
    if (input.weight_01kg == null || input.weight_01kg <= 0) throw new Error("单袋重量必须大于 0（kg）");
    if (bagTypes.some((b) => b.name === name && b.id !== input.id)) {
      throw new Error(`已有同名袋型「${name}」，换一个`);
    }
    const remark = input.remark?.trim() || null;
    const idx = input.id != null ? bagTypes.findIndex((b) => b.id === input.id) : -1;
    if (idx >= 0) {
      const next: BagType = {
        ...bagTypes[idx],
        name,
        weight_01kg: input.weight_01kg,
        remark,
        sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : bagTypes[idx].sort_order,
        is_active: input.is_active ?? bagTypes[idx].is_active,
      };
      bagTypes[idx] = next;
      auditMaster("bag_type.update", "bag_type", name, input.operator_id);
      return { ...next };
    }
    const created: BagType = {
      id: bagTypes.reduce((m, b) => Math.max(m, b.id), 0) + 1,
      name,
      weight_01kg: input.weight_01kg,
      remark,
      sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : bagTypes.length + 1,
      is_active: input.is_active ?? 1,
    };
    bagTypes.push(created);
    auditMaster("bag_type.create", "bag_type", name, input.operator_id);
    return { ...created };
  },

  /** 删除一条袋型：被出库单引用过就拒绝（与真库同口径），不需要请改停用 */
  async deleteBagType(input: { id: number; operator_id: number }): Promise<BagType> {
    await sleep(60);
    const idx = bagTypes.findIndex((b) => b.id === input.id);
    if (idx < 0) throw new Error("这条袋型不存在");
    const used = listOutbound({ page_size: 2000 }).rows.filter((r) => r.bag_type_id === input.id).length;
    if (used > 0) throw new Error(`袋型「${bagTypes[idx].name}」已被 ${used} 张出库单引用，不能删除；不需要的话请改为停用`);
    const [removed] = bagTypes.splice(idx, 1);
    auditMaster("bag_type.delete", "bag_type", removed.name, input.operator_id);
    return removed;
  },

  /* ------------------------------------ 开户银行字典（§9.33，迁移 0046，两级级联） */
  /** 银行整表（含停用行，档案维护页要看得到；表单侧下拉由前端按 is_active 过滤） */
  async banks(): Promise<Bank[]> {
    await sleep(0);
    return banks.map((b) => ({ ...b }));
  },

  /**
   * 新增 / 修改一条银行。与真库 `master_save_bank` 同闸：名称必填、同级不重名、
   * 级联只两级（parent 必须是总行）、带网点的总行不许降级成网点。
   * 落库是自由文本，`party.bank_name` 存的就是这串文本本身。排序号 ≤0 排到本层末尾。
   */
  async saveBank(input: Partial<Bank> & { name: string; operator_id: number; id?: number | null }): Promise<Bank> {
    await sleep(60);
    const name = input.name.trim();
    const isChild = input.parent_id != null;
    if (!name) throw new Error(isChild ? "网点名称必填" : "银行名称必填");
    if (isChild) {
      const parent = banks.find((b) => b.id === input.parent_id);
      if (!parent) throw new Error(`上级银行（id=${input.parent_id}）不存在，请重新选择`);
      if (parent.parent_id != null) throw new Error(`「${parent.name}」本身已是网点，网点下面不再挂网点（级联只两级）`);
    }
    const idx = input.id != null ? banks.findIndex((b) => b.id === input.id) : -1;
    if (idx >= 0 && isChild) {
      if (banks[idx].id === input.parent_id) throw new Error("不能把银行挂到自己下面");
      if (banks.some((b) => b.parent_id === input.id)) throw new Error("该行下面已有网点，不能改成网点；请先清空下属网点");
    }
    if (banks.some((b) => (b.parent_id ?? 0) === (input.parent_id ?? 0) && b.name === name && b.id !== input.id)) {
      throw new Error(`已有同名银行「${name}」，换一个`);
    }
    const siblings = banks.filter((b) => (b.parent_id ?? 0) === (input.parent_id ?? 0));
    const givenSort = input.sort_order && input.sort_order > 0 ? input.sort_order : null;
    const sort_order =
      givenSort ?? (idx >= 0 ? banks[idx].sort_order : Math.max(0, ...siblings.map((b) => b.sort_order)) + 10);
    if (idx >= 0) {
      const next: Bank = {
        ...banks[idx],
        parent_id: input.parent_id ?? null,
        name,
        sort_order,
        is_active: input.is_active ?? banks[idx].is_active,
      };
      banks[idx] = next;
      auditMaster("bank.update", "bank", name, input.operator_id);
      return { ...next };
    }
    const created: Bank = {
      id: banks.reduce((m, b) => Math.max(m, b.id), 0) + 1,
      parent_id: input.parent_id ?? null,
      name,
      sort_order,
      is_active: input.is_active ?? 1,
    };
    banks.push(created);
    auditMaster("bank.create", "bank", name, input.operator_id);
    return { ...created };
  },

  /** 删除一条银行。物理删（与分类同口径）：删总行连带其网点；档案 bank_name 存文本、不动历史。 */
  async deleteBank(input: { id: number; operator_id: number }): Promise<Bank> {
    await sleep(60);
    const idx = banks.findIndex((b) => b.id === input.id);
    if (idx < 0) throw new Error("这条银行不存在");
    const [removed] = banks.splice(idx, 1);
    for (let i = banks.length - 1; i >= 0; i--) {
      if (banks[i].parent_id === removed.id) banks.splice(i, 1);
    }
    auditMaster("bank.delete", "bank", removed.name, input.operator_id);
    return removed;
  },

  /* ---------------------------- 自定义字段字典（§9.31 / §9.32，迁移 0045 泛化） */

  /** 某对象的字段整表（含停用行）：维护页要看得到停用的，表单侧按范围 + is_active 过滤 */
  async customFields(entity: CustomFieldEntity): Promise<CustomField[]> {
    await sleep(0);
    return customFields
      .filter((f) => f.entity === entity)
      .map((f) => ({ ...f, dict_values: [...f.dict_values], scope_values: [...f.scope_values] }));
  },

  /** 可加字段的对象清单。`enabled=false` 的在界面上灰显，写接口也一律拒。 */
  async customFieldEntities(): Promise<{ code: CustomFieldEntity; label: string; scope_hint: string; enabled: boolean }[]> {
    await sleep(0);
    return (Object.keys(CUSTOM_FIELD_ENTITY) as CustomFieldEntity[]).map((code) => ({
      code,
      label: CUSTOM_FIELD_ENTITY[code].label,
      scope_hint:
        code === "party"
          ? "出现在哪些身份的档案上"
          : code === "weigh_order"
            ? "出现在哪些磅单上（本轮不限子集）"
            : "",
      enabled: CUSTOM_FIELD_ENTITY[code].enabled,
    }));
  },

  /** 列表侧的批量值行（铺列与按值筛选用），与真库 `master_custom_field_value_rows` 同形 */
  async customFieldValueRows(entity: CustomFieldEntity): Promise<CustomFieldValueRow[]> {
    await sleep(0);
    return customFieldValues.filter((v) => v.entity === entity).map((v) => ({ ...v, entity }));
  },

  /**
   * 新增 / 修改一个字段。与真库 `master_save_custom_field` 同一套闸：对象必须已接通、
   * 名称必填、同对象启用行内不重名，类型与范围都在值域内，候选去空白去重保序。
   */
  async saveCustomField(
    input: Partial<CustomField> & {
      label: string;
      entity: CustomFieldEntity;
      data_type: CustomField["data_type"];
      scope_values: string[];
      operator_id: number;
      id?: number | null;
    },
  ): Promise<CustomField> {
    await sleep(60);
    const ent = CUSTOM_FIELD_ENTITY[input.entity];
    if (!ent) throw new Error(`对象「${input.entity}」不在值域内`);
    if (!ent.enabled) throw new Error(`「${ent.label}」还不能加自定义字段`);
    const label = input.label.trim();
    if (!label) throw new Error("字段名称必填：表单、详情页与导出表头都显示它");
    const TYPES: CustomField["data_type"][] = ["text", "textarea", "number", "date", "select", "bool"];
    if (!TYPES.includes(input.data_type)) {
      throw new Error(`字段类型「${input.data_type}」不在值域内（${TYPES.join(" / ")}）`);
    }
    // 子集值域按对象解释（与 `masters.rs::save_custom_field` 同一条）：`party` 认 §9.6 五类身份，
    // 商品的分类是现场可造的自由文本、没有固定值域，所以不校验。
    // **空数组是合法值 = 不限范围**（03 §9.31），且是常态——界面上不暴露这一维，新建一律落空。
    const scopeValues = [...new Set(input.scope_values.map((s) => s.trim()).filter(Boolean))];
    if (input.entity === "party") {
      const scopeIds = Object.keys(PARTY_TYPE);
      for (const t of scopeValues) {
        if (!scopeIds.includes(t)) throw new Error(`身份「${t}」不在值域内（${scopeIds.join(" / ")}）`);
      }
    }
    const dictValues = [...new Set((input.dict_values ?? []).map((v) => v.trim()).filter(Boolean))];
    // 说明上限与真库 `masters.rs::DESCRIPTION_MAX_CHARS` 同值：它要挂在输入框下面当提示
    const desc = input.description?.trim() ?? "";
    if (desc.length > 120) throw new Error(`字段说明最长 120 字，当前 ${desc.length} 字`);
    if (customFields.some((f) => f.entity === input.entity && f.label === label && f.is_active === 1 && f.id !== input.id)) {
      throw new Error(`已有同名字段「${label}」，换一个名字`);
    }
    const idx = input.id != null ? customFields.findIndex((f) => f.id === input.id) : -1;
    if (idx >= 0) {
      const before = customFields[idx];
      if (before.entity !== input.entity) throw new Error("字段所属对象不能改，请在新对象下重建");
      const next: CustomField = {
        ...before,
        label,
        data_type: input.data_type,
        unit: input.unit?.trim() || null,
        dict_values: dictValues,
        scope_values: scopeValues,
        required: (input.required ?? before.required) as 0 | 1,
        sort_order: input.sort_order && input.sort_order > 0 ? input.sort_order : before.sort_order,
        is_active: (input.is_active ?? before.is_active) as 0 | 1,
        // 改字段不换作者：created_by 从 before 原样带过来，与真库那条 UPDATE 不带这一列同口径
        description: input.description?.trim() || null,
      };
      customFields[idx] = next;
      // 改了类型：真库不清历史（清就是丢数据），只在审计里点明有多少格要复核，mock 同话术
      const used = before.data_type !== next.data_type ? customFieldValues.filter((v) => v.field_id === next.id).length : 0;
      auditMaster(
        "custom_field.update",
        "custom_field",
        label,
        input.operator_id,
        before.data_type !== next.data_type
          ? `类型由 ${before.data_type} 改为 ${next.data_type}，已存的 ${used} 格值请按新类型复核`
          : undefined,
      );
      return { ...next };
    }
    const created: CustomField = {
      id: customFields.reduce((m, f) => Math.max(m, f.id), 0) + 1,
      entity: input.entity,
      label,
      data_type: input.data_type,
      unit: input.unit?.trim() || null,
      dict_values: dictValues,
      scope_values: scopeValues,
      required: (input.required ?? 0) as 0 | 1,
      sort_order:
        input.sort_order && input.sort_order > 0
          ? input.sort_order
          : customFields.filter((f) => f.entity === input.entity).length + 1,
      is_active: (input.is_active ?? 1) as 0 | 1,
      created_by: input.operator_id,
      created_at: localIso(new Date()),
      description: input.description?.trim() || null,
    };
    customFields.push(created);
    auditMaster("custom_field.create", "custom_field", label, input.operator_id);
    return { ...created };
  },

  /**
   * 删除一个字段定义，并连带清掉所有对象行上的那一格值（§9.31 的删除口径）。
   * 与三张软字典不同——那三张业务列存文本、不引用行 id；本表的值是按 field_id 挂的，
   * 而 `entity_id` 是多态列建不了外键，所以清值必须写在这里，漏掉就是永远删不掉的孤儿行。
   * 想保数据该用「停用」，这里把受影响条数写进审计，让站长看得见自己抹了什么。
   */
  async deleteCustomField(input: { id: number; operator_id: number }): Promise<CustomField> {
    await sleep(60);
    const idx = customFields.findIndex((f) => f.id === input.id);
    if (idx < 0) throw new Error("这个字段不存在");
    const [removed] = customFields.splice(idx, 1);
    let used = 0;
    for (let i = customFieldValues.length - 1; i >= 0; i--) {
      if (customFieldValues[i].field_id === removed.id) {
        used += 1;
        customFieldValues.splice(i, 1);
      }
    }
    auditMaster(
      "custom_field.delete",
      "custom_field",
      removed.label,
      input.operator_id,
      used > 0 ? `已同时清掉 ${used} 行上的这一格值；要保留请改用「停用」` : undefined,
    );
    return removed;
  },

  /* ------------------------------------------------------ 档案写入 */
  /**
   * 档案类写操作只在内存里生效，重启回到种子数据。
   * 现在就把接口给全，是因为界面必须把「新增 / 修改 / 启停」的表单流跑完；
   * 换 invoke 时函数名与入参可原样平移，Rust 侧把数组操作换成 UPSERT 即可。
   * 每一次写入都进 audit_log，与工作台的关键动作同表（01 §F7.2）。
   */
  async saveParty(
    request: Partial<Party> & {
      bank_edit?: BankEdit;
      name: string;
      id_card_no: string;
      party_type: Party["party_type"];
      operator_id: number;
      id?: number | null;
      /** 档案表单提交的当前身份可见启用字段全集（03 §9.32）。缺键＝这次不碰自定义字段 */
      custom_values?: CustomFieldValue[];
    },
  ): Promise<Party> {
    await sleep(120);
    const { bank_edit, ...restInput } = request;
    if (request.id != null && !disParty(request.id)) throw new Error("农户单位不存在");
    const banks = bank_edit && planMockBanks(request.id ?? null, request.name, bank_edit);
    const input = { ...restInput, ...banks?.fields };
    const idx = input.id != null ? parties.findIndex((p) => p.id === input.id) : -1;
    // 证号 / 手机号占用先查后写：报错点出既有档案姓名，与真库 party_save 同一套文案
    assertPartyUnique(input.id_card_no, input.phone, idx >= 0 ? parties[idx].id : null);
    if (idx >= 0) {
      const { custom_values, ...rest } = input;
      const next: Party = { ...parties[idx], ...rest, phone: phoneKey(input.phone), id: parties[idx].id };
      const pending = custom_values && planCustomFieldValues("party", next.party_type, custom_values);
      parties[idx] = next;
      banks?.commit(next.id);
      // 自定义字段按**保存后**的身份过滤，与真库同一条：顺手把农户改成合作社时，
      // 新身份下可见的必填字段要一起判、可见的格要一起写
      if (pending) {
        commitCustomFieldValues("party", next.id, next.party_type, pending);
      }
      next.custom_fields = valuesOfParty(next.id);
      auditMaster("party.update", "party", next.code, input.operator_id);
      return next;
    }
    // 建档时证号与电话至少填一个（02 §F3.1）：两样都空的档案事后认不出是谁
    if (!(input.id_card_no ?? "").trim() && !phoneKey(input.phone))
      throw new Error("身份证号与手机号至少填一个：证号读卡带入或手工录入，只留电话也可以建档");
    // 自定义字段先校验再落堆：真库靠 `write_tx` 事务回滚，mock 没有事务，
    // 只能靠"先算好、后入列"达到同样效果——不然必填没过，档案却已经建出来了。
    const pending = input.custom_values ? planCustomFieldValues("party", input.party_type, input.custom_values) : null;
    const created: Party = {
      id: parties.reduce((m, p) => Math.max(m, p.id), 0) + 1,
      code: `P${String(parties.length + 1).padStart(4, "0")}`,
      name: input.name,
      party_type: input.party_type,
      id_card_no: input.id_card_no,
      // 与真库 save_party 同口径：核验标记由调用方（证号是否读卡带入）决定，缺省未核验
      id_card_verified: input.id_card_verified ?? 0,
      phone: phoneKey(input.phone),
      address: input.address ?? "",
      bank_name: input.bank_name ?? null,
      bank_account: input.bank_account ?? null,
      bank_account_name: input.bank_account_name ?? null,
      credit_limit_fen: input.credit_limit_fen ?? 0,
      default_warehouse_id: input.default_warehouse_id ?? null,
      default_slot_id: input.default_slot_id ?? null,
      default_vehicle_no: input.default_vehicle_no ?? null,
      last_tare_01kg: input.last_tare_01kg ?? null,
      remark: input.remark ?? null,
      status: "active",
      created_at: localIso(new Date()),
      // 建档那一刻还没有照片：读卡带入的照片由随后的 setPartyPhoto 挂上（与真库同一分工）
      photo_attachment_id: null,
      custom_fields: [],
    };
    parties.unshift(created);
    banks?.commit(created.id);
    if (pending) commitCustomFieldValues("party", created.id, created.party_type, pending);
    created.custom_fields = valuesOfParty(created.id);
    auditMaster("party.create", "party", created.code, input.operator_id);
    return created;
  },

  /**
   * 删除档案，与真库 `party_delete` 同一套闸门口径：被磅单/出库单/结算单挂过即拒删、
   * 引导停用。真库是软删（`party.deleted_at`），mock 不建模软删可见性，直接把行摘掉。
   */
  async deleteParty(input: { party_id: number; operator_id: number }): Promise<Party> {
    await sleep(60);
    const idx = parties.findIndex((p) => p.id === input.party_id);
    if (idx < 0) throw new Error("该售粮人档案不存在");
    const p = parties[idx];
    const parts: string[] = [];
    const nOrder = orders.filter((o) => o.party_id === input.party_id).length;
    if (nOrder) parts.push(`磅单 ${nOrder} 条`);
    const nOut = listOutbound({ page_size: Number.MAX_SAFE_INTEGER }).rows.filter((d) => d.party_id === input.party_id).length;
    if (nOut) parts.push(`出库单 ${nOut} 条`);
    const nSettle = settlements.filter((s) => s.party_id === input.party_id).length;
    if (nSettle) parts.push(`结算单 ${nSettle} 条`);
    if (parts.length) {
      const refs = `仍被${parts.join("、")}引用`;
      auditMaster("party.delete", "party", p.code, input.operator_id, `${refs}，已拒绝删除`);
      throw new Error(`档案「${p.name}」${refs}，不能删除；如不再使用请改为「停用」`);
    }
    const [removed] = parties.splice(idx, 1);
    // mock 不建模软删，行直接摘掉；挂在它下面的自定义字段值一并清，否则「已填 N 档」会数着死人
    for (let i = customFieldValues.length - 1; i >= 0; i--) {
      if (customFieldValues[i].entity === "party" && customFieldValues[i].entity_id === input.party_id) customFieldValues.splice(i, 1);
    }
    auditMaster("party.delete", "party", removed.code, input.operator_id, `删除档案 ${removed.name}（${removed.code}）`);
    return { ...removed, custom_fields: [] };
  },

  async saveVariety(
    input: Partial<GrainVariety> & {
      code: string;
      name: string;
      operator_id: number;
      id?: number | null;
      /** 商品的自定义字段值（03 §9.31）。缺键＝这次不碰值表，与 `saveParty` 同一口径 */
      custom_values?: CustomFieldValue[];
    },
  ): Promise<GrainVariety> {
    await sleep(100);
    const idx = input.id != null ? varieties.findIndex((v) => v.id === input.id) : -1;
    if (idx >= 0) {
      const { custom_values, ...rest } = input;
      const next: GrainVariety = {
        ...varieties[idx],
        ...rest,
        id: varieties[idx].id,
        // 编码清空＝沿用原编码：历史磅单与价目都按编码留痕，重新编号会把历史接不上
        code: input.code.trim() || varieties[idx].code,
      };
      varieties[idx] = next;
      // 值按**保存后**的分类过滤，与真库 `save_variety` 同一条
      if (custom_values) {
        commitCustomFieldValues("grain_variety", next.id, next.category, planCustomFieldValues("grain_variety", next.category, custom_values));
      }
      next.custom_fields = valuesOfEntity("grain_variety", next.id);
      auditMaster("variety.update", "grain_variety", next.code, input.operator_id);
      return next;
    }
    // 先算后写：真库靠事务回滚，mock 没有事务，只能靠"必填没过就不入列"达到同一效果
    const pending = input.custom_values ? planCustomFieldValues("grain_variety", input.category ?? "其他", input.custom_values) : null;
    const created: GrainVariety = {
      id: varieties.reduce((m, v) => Math.max(m, v.id), 0) + 1,
      code: input.code.trim() || nextCode(varieties.map((v) => v.code), "V"),
      name: input.name,
      category: input.category ?? "其他",
      std_moisture_001pct: input.std_moisture_001pct ?? null,
      std_impurity_001pct: input.std_impurity_001pct ?? null,
      std_unsound_001pct: input.std_unsound_001pct ?? null,
      std_bulk_density: input.std_bulk_density ?? null,
      reject_moisture_001pct: input.reject_moisture_001pct ?? null,
      enabled_indicators: input.enabled_indicators ?? ["moisture", "impurity"],
      default_package_deduct_01kg: input.default_package_deduct_01kg ?? 0,
      default_package_deduct_001pct: input.default_package_deduct_001pct ?? null,
      sort_order: input.sort_order ?? varieties.length + 1,
      is_active: input.is_active ?? 1,
      kind: input.kind ?? "goods",
      base_unit: input.base_unit ?? "kg",
      purchase_enabled: input.purchase_enabled ?? 1,
      sale_enabled: input.sale_enabled ?? 1,
      qc_required: input.qc_required ?? 1,
      sale_mode: input.sale_mode ?? "weight",
      default_bag_type_id: input.default_bag_type_id ?? null,
      default_piece_weight_01kg: input.default_piece_weight_01kg ?? null,
      custom_fields: [],
    };
    varieties.push(created);
    if (pending) commitCustomFieldValues("grain_variety", created.id, created.category, pending);
    created.custom_fields = valuesOfEntity("grain_variety", created.id);
    // 新商品不是"零等级"：按默认模板补齐，站长随后可增删改（与 Rust `save_variety` 同口径）。
    DEFAULT_GRADE_TEMPLATE.forEach((name, i) => {
      varietyGrades.push({ id: varietyGrades.reduce((m, g) => Math.max(m, g.id), 0) + 1, variety_id: created.id, name, sort_order: i + 1, is_active: 1 });
    });
    auditMaster("variety.create", "grain_variety", created.code, input.operator_id);
    return created;
  },

  /**
   * 删除商品。mock 不建模外键，但为让预览与桌面端语义一致，
   * 仍先查引用：被价目表或磅单引用过的商品拒绝删除，只能「停用」。
   * 真实实现是软删除（grain_variety.deleted_at），引用查询由数据库层负责。
   */
  async deleteVariety(id: number, operator_id: number): Promise<GrainVariety> {
    await sleep(60);
    const idx = varieties.findIndex((v) => v.id === id);
    if (idx < 0) throw new Error("商品不存在");
    const v = varieties[idx];
    const usedByPrice = priceLists.some((p) => p.variety_id === id);
    const usedByOrder = orders.some((o) => o.variety_id === id);
    if (usedByPrice || usedByOrder) {
      auditMaster("variety.delete", "grain_variety", v.code, operator_id, "仍被价目表或磅单引用，已拒绝");
      throw new Error("该商品已在价目表或历史磅单中被引用，不能删除；如不再使用请改为「停用」");
    }
    const [removed] = varieties.splice(idx, 1);
    // 挂在它下面的自定义字段值一并清，否则维护页「已填 N 条」会数着死商品
    for (let i = customFieldValues.length - 1; i >= 0; i--) {
      if (customFieldValues[i].entity === "grain_variety" && customFieldValues[i].entity_id === id) customFieldValues.splice(i, 1);
    }
    auditMaster("variety.delete", "grain_variety", removed.code, operator_id, `删除 ${removed.name}（${removed.code}）`);
    return { ...removed, custom_fields: [] };
  },

  /** 调价：只追加新价目，不改历史价（历史价是已结算单的证据，01 §F2.3） */
  async savePrice(
    input: {
      variety_id: number;
      grade: PriceList["grade"];
      price_fen_per_ton: number;
      effective_from: string;
      effective_to: string;
      basis: string;
      remark?: string | null;
      operator_id: number;
      id?: number | null;
    },
  ): Promise<PriceList> {
    await sleep(100);
    // 等级必须属于该商品的字典（§9.29，与 Rust `save_price` 同闸）。
    const names = gradesForVariety(input.variety_id);
    if (!names.some((g) => g === input.grade)) {
      throw new Error(`等级「${input.grade}」不属于该商品（当前可选：${names.join(" / ")}）`);
    }
    const idx = input.id != null ? priceLists.findIndex((p) => p.id === input.id) : -1;
    if (idx >= 0) {
      const next: PriceList = { ...priceLists[idx], ...input, id: priceLists[idx].id };
      priceLists[idx] = next;
      auditMaster("price.update", "price_list", `${next.variety_id}/${next.grade}`, input.operator_id, "调价");
      return next;
    }
    const created: PriceList = {
      id: priceLists.reduce((m, p) => Math.max(m, p.id), 0) + 1,
      variety_id: input.variety_id,
      grade: input.grade,
      price_fen_per_ton: input.price_fen_per_ton,
      effective_from: input.effective_from,
      effective_to: input.effective_to,
      basis: input.basis,
      made_by: input.operator_id,
      approved_by: users.find((u) => u.role === "station_master")?.id ?? null,
      remark: input.remark ?? null,
    };
    priceLists.unshift(created);
    auditMaster("price.create", "price_list", `${created.variety_id}/${created.grade}`, input.operator_id, "调价");
    return created;
  },

  /**
   * 写站点参数。涉及把单据打到热敏机的选项（打印通道 / 纸型）必须带 `verify`：
   * 真机测试不通过就拒绝保存；浏览器预览测不了则照写，但审计里明写"未经真机验证"。
   */
  async saveSetting(key: string, value: string, operator_id: number, verify: PrintVerify | null = null): Promise<AppSetting[]> {
    await sleep(60);
    if (verify && verify.mode === "device" && !verify.ok) {
      throw new Error(`联机测试未通过，参数未保存：${verify.message}`);
    }
    const s = settings.find((x) => x.key === key);
    if (s) {
      const tail = verify === null || verify.mode === "device" ? "" : "（未经真机验证）";
      const stationField =
        key === "station_name" ? "name" : key === "station_address" ? "address" : key === "station_phone" ? "phone" : null;
      if (stationField) {
        const next = value.trim();
        if (stationField === "name" && !next) throw new Error("站点名称不能为空：打印抬头与磅单第一行都要用它");
        const old = station[stationField];
        station[stationField] = next;
        s.value = next;
        if (old !== next) auditMaster("setting.update", "station", key, operator_id, `${old} → ${next}${tail}`);
      } else {
        const old = s.value;
        s.value = value;
        auditMaster("setting.update", "app_setting", key, operator_id, `${old} → ${value}${tail}`);
      }
    }
    return settings.slice();
  },

  async saveStaff(
    input: Partial<UserAccount> & { username: string; display_name: string; role: UserAccount["role"]; operator_id: number; id?: number | null },
  ): Promise<UserAccount> {
    await sleep(100);
    const idx = input.id != null ? users.findIndex((u) => u.id === input.id) : -1;
    if (idx >= 0) {
      const next: UserAccount = { ...users[idx], ...input, id: users[idx].id, username: input.username.trim() || users[idx].username };
      users[idx] = next;
      auditMaster("staff.update", "user_account", next.username, input.operator_id);
      return next;
    }
    const username = input.username.trim() || nextCode(users.map((u) => u.username), "u");
    if (users.some((u) => u.username === username)) {
      auditMaster("staff.create", "user_account", username, input.operator_id, "登录名重复，已拒绝");
      throw new Error(`登录名 ${username} 已存在`);
    }
    const created: UserAccount = {
      id: users.reduce((m, u) => Math.max(m, u.id), 0) + 1,
      username,
      display_name: input.display_name,
      role: input.role,
      phone: input.phone ?? "",
      is_active: input.is_active ?? 1,
      last_login_at: null,
    };
    users.push(created);
    auditMaster("staff.create", "user_account", created.username, input.operator_id);
    return created;
  },

  /* ------------------------------------------------------------ 设备 */
  async listDevices(): Promise<DeviceConfig[]> {
    await sleep();
    // 逐项拷贝再返回：mock 是在内存数组上原地改字段的，直接把同一批对象引用交给
    // react-query，它做结构比对时会认为"数据没变"而不通知订阅者——联机探测回写后
    // 卡片的状态灯就不会跟着刷新。
    return devices.map((d) => ({ ...d }));
  },

  /**
   * 设备自检：mock 下恒定返回一次探测结果，界面据此演示"测试面板"。
   * 摄像机分**两条通道**报（抓拍 / 实时画面），字段与 Rust `DeviceTestOutcome` 逐字对齐；
   * 非摄像机不给这两个字段——前端靠"没有"区分"这台机没这个概念"与"有但测挂了"。
   */
  async testDevice(code: string): Promise<{
    ok: boolean;
    message: string;
    elapsedMs: number;
    snapshotOk?: boolean;
    streamOk?: boolean;
  }> {
    await sleep(260);
    const d = devices.find((x) => x.code === code);
    if (!d) return { ok: false, message: "设备不存在", elapsedMs: 0 };
    if (d.kind === "camera") {
      const stream = `RTSP 可拉：rtsp://${d.config.host}:554${d.config.rtspUrl ?? "/Streaming/Channels/102"}`;
      return d.last_status === "online"
        ? {
            ok: true,
            message: `已抓到一帧 JPEG（${d.config.snapshotUrl ?? "/picture"}）｜实时画面 ${stream}`,
            elapsedMs: 620,
            snapshotOk: true,
            streamOk: true,
          }
        : {
            ok: false,
            message: `抓拍：${d.last_error ?? "无响应"}｜实时画面：${d.last_error ?? "无响应"}`,
            elapsedMs: 2000,
            snapshotOk: false,
            streamOk: false,
          };
    }
    if (d.last_status === "online") return { ok: true, message: `握手成功，帧族解析正常（${d.driver}）`, elapsedMs: 240 };
    if (d.last_status === "error") return { ok: false, message: d.last_error ?? "自检失败", elapsedMs: 2000 };
    return { ok: false, message: "无响应，请检查供电与连线（超时 2000 ms）", elapsedMs: 2000 };
  },

  async setDeviceEnabled(code: string, enabled: boolean): Promise<DeviceConfig[]> {
    await sleep(60);
    const d = devices.find((x) => x.code === code);
    if (d) {
      d.is_enabled = enabled ? 1 : 0;
      d.last_status = enabled ? "unknown" : "offline";
    }
    return devices.map((x) => ({ ...x }));
  },

  /**
   * 工作台切换当前磅（真实实现即改 `device_config.is_default`，见 `devices.rs::set_current_scale`）。
   * 演示台账里两台磅的默认标记互相让位，工作台读到哪台就显示哪台；三条拒绝与真库同一句话。
   */
  async selectScale(code: string): Promise<DeviceConfig[]> {
    await sleep(60);
    const d = devices.find((x) => x.code === code);
    if (!d) throw new Error("设备不存在");
    if (d.kind !== "scale") throw new Error(`「${d.name}」不是地磅（台账 kind=${d.kind}）：切换当前磅只对地磅开放`);
    if (d.is_enabled !== 1) throw new Error(`这台磅「${d.name}」已停用，先在设备中心把它启用`);
    if (d.is_mock === 1) throw new Error(`这台磅「${d.name}」在台账里是 Mock，不能当当前磅用（Mock 不开串口）`);
    devices.filter((x) => x.kind === "scale").forEach((x) => (x.is_default = 0));
    d.is_default = 1;
    return devices.map((x) => ({ ...x }));
  },

  /**
   * 写设备配置（真实实现即 `device_config.config_json`）。
   *
   * 门禁（02 §M9）：改完必须能打通才算配好。桌面端有原生通道时，调用方必须先做一次
   * 联机测试并把结果传进来——不通过就直接拒绝，不留下"保存了但打不出"的配置；
   * 浏览器预览测不了，则允许保存但状态停在"未检测"、把原因写进 last_error，
   * 卡片上表现为黄标，等桌面端验过才转绿。
   */
  async updateDeviceConfig(input: {
    code: string;
    config: Record<string, string | number | boolean>;
    operator_id: number;
    verify: PrintVerify;
  }): Promise<DeviceConfig> {
    await sleep(80);
    const d = devices.find((x) => x.code === input.code);
    if (!d) throw new Error("设备不存在");
    if (input.verify.mode === "device" && !input.verify.ok) {
      throw new Error(`联机测试未通过，配置未保存：${input.verify.message}`);
    }
    const old = JSON.stringify(d.config);
    d.config = { ...d.config, ...input.config };
    if (input.verify.mode === "device") {
      d.last_status = "online";
      d.last_ok_at = stamp();
      d.last_error = null;
      d.err_count = 0;
    } else {
      d.last_status = "unknown";
      d.last_error = input.verify.message;
    }
    auditMaster(
      "device.update",
      "device_config",
      d.code,
      input.operator_id,
      `${old} → ${JSON.stringify(d.config)}${input.verify.mode === "device" ? "" : "（未经真机验证）"}`,
    );
    return { ...d };
  },

  /**
   * 回写一次真实联机探测的结果（不动配置，只更新状态四字段）。
   *
   * 为什么必须有这条：卡片上的状态灯读的是台账 `last_status`，而台账里存的是安装时录入的值。
   * 不做回写，真机明明在线应答 `DLE EOT`，卡片却会一直停在"未检测"——现场读到的是
   * "软件没认出这台机"，而不是"这台机没问题"，等于把一个好设备报成了故障。
   * 真实实现即 `device_config` 的 last_status / last_ok_at / last_error / err_count。
   */
  async reportDeviceProbe(
    code: string,
    res: { status: DeviceStatus; error: string | null; at: string },
  ): Promise<DeviceConfig> {
    await sleep(40);
    const d = devices.find((x) => x.code === code);
    if (!d) throw new Error("设备不存在");
    d.last_status = res.status;
    // 在线时不残留上一次的告警文案，否则绿标旁边挂着红字，等于没有状态
    d.last_error = res.status === "online" ? null : res.error;
    if (res.status === "online") {
      d.last_ok_at = res.at;
      d.err_count = 0;
    } else if (res.status !== "unknown") {
      // "未检测"是"没问到可信状态"，不是设备故障，不计入错误次数
      d.err_count += 1;
    }
    return { ...d };
  },

  /**
   * 登记现场硬件（新增设备）。真实实现即向 `device_config` 插入一行。
   *
   * 编码是台账里的人工主键——「导出配置」和换机重建都按它核对，所以必须唯一；但不必由人想，留空即按类型补号。
   * 新设备一律先记「未检测」：登记 ≠ 联机验证，状态灯要等右侧面板做一次真实联机测试
   * 通过后才转绿（02 §M9）。设为默认时自动把同类旧的默认机降级，保证每类至多一台默认。
   */
  async createDevice(input: {
    code: string;
    name: string;
    kind: DeviceConfig["kind"];
    driver: string;
    config: Record<string, string | number | boolean>;
    is_default: boolean;
    is_mock: boolean;
    operator_id: number;
  }): Promise<DeviceConfig> {
    await sleep(100);
    // 桌面端 devices.rs 拿 DEVICE_SPEC 的前缀补号（cam/prn/cash/sign），预览路径用类型名即可：
    // 这份数组刷新就重置，补出来的号只要不撞现有台账。
    const code = input.code.trim() || nextCode(devices.map((d) => d.code), input.kind, 1);
    if (devices.some((d) => d.code === code)) {
      auditMaster("device.create", "device_config", code, input.operator_id, "编码重复，已拒绝");
      throw new Error(`编码 ${code} 已存在：编码是台账主键，不能重复`);
    }
    if (input.is_default) {
      devices.filter((d) => d.kind === input.kind).forEach((d) => (d.is_default = 0));
    }
    const created: DeviceConfig = {
      id: devices.reduce((m, d) => Math.max(m, d.id), 0) + 1,
      code,
      name: input.name.trim(),
      kind: input.kind,
      driver: input.driver,
      config: input.config,
      is_enabled: 1,
      is_mock: input.is_mock ? 1 : 0,
      is_default: input.is_default ? 1 : 0,
      last_status: "unknown",
      last_ok_at: null,
      last_error: null,
      err_count: 0,
    };
    devices.push(created);
    auditMaster(
      "device.create",
      "device_config",
      created.code,
      input.operator_id,
      `新增 ${created.name}（${created.kind} · 驱动 ${created.driver}），状态未检测待联机测试`,
    );
    return { ...created };
  },

  /**
   * 修改已登记设备（真实实现即 `device_config` 的 UPDATE）。编码与类型不可改：
   * 编码是台账主键、被打印留痕与外键引用；换类型请「停用 + 重新登记」。
   * `config` 合并写入（表单没露出的键保留），改了驱动或配置就把联机结论作废回到未检测。
   */
  async updateDevice(input: {
    code: string;
    name: string;
    kind: DeviceConfig["kind"];
    driver: string;
    config: Record<string, string | number | boolean>;
    is_default: boolean;
    operator_id: number;
  }): Promise<DeviceConfig> {
    await sleep(100);
    const d = devices.find((x) => x.code === input.code);
    if (!d) throw new Error("设备不存在");
    const name = input.name.trim();
    if (!name) throw new Error("设备名称必填：台账靠名字认机器");
    if (!input.driver.trim()) throw new Error("驱动协议必填");
    if (input.kind !== d.kind) throw new Error(`设备类型不可修改（当前 ${d.kind}）；换类型请停用本台后重新登记`);
    const oldCfg = JSON.stringify(d.config);
    d.config = { ...d.config, ...input.config };
    const driverChanged = input.driver.trim() !== d.driver;
    const cfgChanged = JSON.stringify(d.config) !== oldCfg;
    const invalidate = driverChanged || cfgChanged;
    if (input.is_default && d.is_default !== 1) {
      devices.filter((x) => x.kind === d.kind).forEach((x) => (x.is_default = 0));
    }
    d.name = name;
    d.driver = input.driver.trim();
    d.is_default = input.is_default ? 1 : 0;
    if (invalidate) {
      d.last_status = "unknown";
      d.last_ok_at = null;
      d.last_error = null;
    }
    auditMaster(
      "device.update",
      "device_config",
      d.code,
      input.operator_id,
      `编辑 ${d.name}（驱动 ${d.driver}）${invalidate ? "：驱动/配置已变，回到未检测待重测" : ""}`,
    );
    return { ...d };
  },

  /**
   * 删除设备（错录清理）。真实命令会先查 weigh_record / attachment 的引用再决定，
   * 有业务历史的拒删；mock 不建模这些外键，演示机直接移除并留痕。
   */
  async deleteDevice(code: string, operator_id: number): Promise<DeviceConfig[]> {
    await sleep(60);
    const idx = devices.findIndex((x) => x.code === code);
    if (idx < 0) throw new Error("设备不存在");
    const [removed] = devices.splice(idx, 1);
    auditMaster("device.delete", "device_config", code, operator_id, `删除 ${removed.name}（${removed.kind} · 驱动 ${removed.driver}）`);
    return devices.map((x) => ({ ...x }));
  },

  /* ------------------------------------------------------------ 报表 */
  async reportDaily(date: string): Promise<DailyReport> {
    await sleep(160);
    return buildDaily(date);
  },

  async reportLedger(from: string, to: string): Promise<LedgerRow[]> {
    await sleep(220);
    return buildLedger(from, to);
  },

  async reportQuality(from: string, to: string): Promise<QualityReport> {
    await sleep(160);
    return buildQuality(from, to);
  },

  async reportParties(from: string, to: string): Promise<PartyRankRow[]> {
    await sleep(140);
    return buildPartyRank(from, to);
  },

  async reportStaff(from: string, to: string): Promise<StaffLoadRow[]> {
    await sleep(140);
    return buildStaffLoad(from, to);
  },

  async listAudits(keyword = ""): Promise<AuditLog[]> {
    await sleep();
    const kw = keyword.trim().toLowerCase();
    if (!kw) return auditLogs.slice(0, 200);
    return auditLogs.filter((a) => `${a.actor_name} ${a.action} ${a.entity_no ?? ""}`.toLowerCase().includes(kw)).slice(0, 200);
  },

  /* ------------------------------------------------- 工作台写操作（内存态） */

  async createOrder(input: {
    party_id: number;
    /** 收购商品：**制单必填**。商品是这一单往后一切的锚（结算单价对回价目表、化验指标集与
     *  扣量基准全来自商品档案），空着取号等于把两件事都往后拖。与 Rust `create_order` 同口径 */
    variety_id: number;
    vehicle_no: string | null;
    warehouse_id: number | null;
    slot_id: number | null;
    remark: string | null;
    /** 制单时刷到的流转卡号；本站要求绑卡（card_required_on_create）时它是必填项 */
    card_no?: string | null;
    /** 无卡制单（06 §4.0 的现场退路，界面上主按钮左边那颗次按钮）：读卡器坏了、卡池见底时
     *  先出号，卡事后补。它**只**放开本站「制单必须绑卡」这一道闸——卡在册/未注销/没挂着
     *  未完成单三道照旧要过。与 Rust `CreateOrderInput::allow_no_card` 逐字一致 */
    allow_no_card?: boolean;
    registered_by: number;
    weight_source: "scale" | "manual";
    /** 制单时选定的卸货人/班组（开启「卸货人必填」时必传），与 unload_self 互斥 */
    unload_worker_id?: number | null;
    fees?: unknown[];
    /** 制单时选定「农户自理（无工费）」 */
    unload_self?: boolean;
    /** 磅单自定义字段值（03 §9.32，entity="weigh_order"）。缺省＝这次不碰值表。与 Rust `CreateOrderInput::custom_values` 同口径 */
    custom_values?: CustomFieldValue[];
  }): Promise<WeighOrder> {
    await sleep(120);
    const p = parties.find((x) => x.id === input.party_id)!;
    // 商品必填：0 / null / undefined 都算没选，报错与 Rust 那一句逐字一致
    if (!input.variety_id) throw new Error("还没定收购商品：制单必须选定商品，请先选好再取号制单");
    const v = varieties.find((x) => x.id === input.variety_id);
    if (!v) throw new Error("所选商品不存在或已停用，请重新选择");
    // 「制单必须绑卡」+ 这张卡能不能占（与 Rust cards::check_card_for_create 同一套闸）
    const settingOf = (key: string, fallback: string) => settings.find((s) => s.key === key)?.value ?? fallback;
    const requireCard =
      settingOf("card_flow_mode", "auto") !== "off" && settingOf("card_required_on_create", "true") !== "false";
    const card_no = normCard(input.card_no ?? "");
    // 唯一的放行口是 `allow_no_card`（现场那颗「无卡制单」），它只放开这一道闸，下面的三道照旧
    if (!card_no && requireCard && !input.allow_no_card) {
      throw new Error("没刷到流转卡：请把 IC 卡贴紧读卡器再取号制单。本站要求「制单必须绑卡」，需要放开请到设置里关掉该参数");
    }
    const card = card_no ? cards.find((c) => c.card_no === card_no) : undefined;
    if (card_no && !card) throw new Error(`卡 ${card_no} 未登记，请到「流转卡」页登记后再制单`);
    if (card?.status === "retired") throw new Error(`卡 ${card_no} 已注销，不能再用它制单`);
    const held = card?.status === "in_use" && card.order_no ? orderOf(card.order_no) : undefined;
    if (held && OPEN_STATUSES.includes(held.status)) {
      throw new Error(
        `卡 ${card_no} 还挂着没做完的单 ${held.order_no}（${held.party_name}），一张卡不能同时开两张单：请先给那张单退卡，或换一张空闲卡`,
      );
    }
    // 卸货管理「卸货人必填」：与 Rust unload::check_create_assignment 同口径
    const unloadSelf = input.unload_self === true;
    const unloadWorkerId = input.unload_worker_id ?? null;
    let unloadWorker: UnloadWorker | null = null;
    if (unloadCfg.enabled) {
      if (unloadSelf && unloadWorkerId != null) throw new Error("卸货负责人只能选择卸货人/班组或农户自理之一");
      if (!unloadSelf && unloadWorkerId == null && unloadCfg.worker_required) {
        throw new Error("本站已开启「卸货人必填」：请先选择卸货人/班组（或农户自理）再取号制单");
      }
      if (!unloadSelf && unloadWorkerId != null) {
        unloadWorker = unloadWorkers.find((x) => x.id === unloadWorkerId) ?? null;
        if (!unloadWorker) throw new Error("所选卸货人/班组不存在或不属于本站");
        if (unloadWorker.enabled !== 1) throw new Error(`卸货工人「${unloadWorker.name}」已停用，不能承接新单`);
      }
    }
    const date = todayKey();
    const now = new Date();
    // 挂牌价：取号那一刻就把该商品的现行价落到磅单上（02 §F1.4）。农户是先问价、谈成才卸货的，
    // 票面与库里都没价，事后就是一笔只能靠嘴说的糊涂账。规则与 Rust `create_order` 里的
    // `lookup_price` 同一套——等级这一刻还没定（化验才有），所以按商品取最近生效的一条；
    // 化验定级后由磅员/站长用 `setOrderPrice` 按实际等级修正。
    // 该商品在价目表里没有现行价时**不拦制单**：价是后头补得上的，号取不出来才是真卡住现场。
    const listed = lookupPrice(priceLists, v.id, null, date);
    // 先算后写：必填/形状不过即整次制单作废（真库靠 write_tx 回滚，mock 靠这步在改任何状态前抛错）
    const pending = input.custom_values ? planCustomFieldValues("weigh_order", null, input.custom_values) : null;
    const o: WeighOrder = {
      id: orders.length + 1000,
      order_no: previewOrderNo(date),
      business_date: date,
      status: "registered",
      party_id: p.id,
      party_name: p.name,
      party_type: p.party_type,
      id_card_no: p.id_card_no,
      variety_id: v.id,
      variety_code: v.code,
      variety_category: v.category,
      variety_name: v.name,
      grade: null,
      warehouse_id: input.warehouse_id,
      warehouse_name: warehouses.find((w) => w.id === input.warehouse_id)?.name ?? null,
      slot_id: input.slot_id,
      slot_label: ALL_SLOTS.find((s) => s.id === input.slot_id)?.label ?? null,
      vehicle_no: input.vehicle_no,
      driver_name: p.name,
      gross_weight_01kg: null,
      tare_weight_01kg: null,
      net_weight_01kg: null,
      package_deduct_01kg: 0,
      package_count: 0,
      moisture_deduct_01kg: 0,
      impurity_deduct_01kg: 0,
      other_deduct_01kg: 0,
      deduct_total_01kg: 0,
      settlement_weight_01kg: null,
      price_fen_per_ton: listed?.price_fen_per_ton ?? null,
      price_list_id: listed?.id ?? null,
      price_override_reason: null,
      goods_amount_fen: null,
      deduction_fee_fen: 0,
      advance_fee_fen: 0,
      payable_amount_fen: null,
      paid_amount_fen: 0,
      payment_status: "not_required",
      payment_method: null,
      weight_source: input.weight_source,
      tare_override_by: null,
      tare_override_reason: null,
      is_manual_pricing: 1,
      reversed_order_id: null,
      reverse_of_id: null,
      qc_report_id: null,
      registered_by: input.registered_by,
      registered_at: dateKey(now) + "T" + now.toTimeString().slice(0, 8) + tzSuffix(now),
      gross_at: null,
      tare_at: null,
      qc_at: null,
      settled_at: null,
      paid_at: null,
      voided_at: null,
      void_reason: null,
      weigher_id: null,
      inspector_id: null,
      keeper_id: null,
      remark: input.remark,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      records: [],
      custom_fields: [],
    };
    orders.unshift(o);
    // 卸货管理启用时同事务插入唯一 pending 记录；建单已选卸货人/自理则直接落到记录并锁定当时吨价
    if (unloadCfg.enabled) {
      const ts = uNow();
      const rate = unloadWorker ? uResolveRate(unloadWorker.id, o.variety_id) : null;
      unloadRecords.push({
        id: unloadSeq++, station_id: station.id, order_id: o.id, order_no: o.order_no, vehicle_no: o.vehicle_no,
        business_date: o.business_date, status: "pending",
        unload_type: unloadSelf ? "self" : unloadWorker ? "manual" : "unset",
        worker_id: unloadWorker?.id ?? null, worker_name: unloadWorker?.name ?? null,
        variety_id: o.variety_id, variety_name: o.variety_name,
        bearer: unloadSelf ? "self" : unloadWorker ? unloadCfg.default_bearer : null,
        weight_basis: unloadWorker ? rate!.weight_basis : null,
        weight_01kg: null,
        rate_id: unloadWorker ? rate!.rate_id : null,
        rate_source: unloadWorker ? rate!.rate_source : null,
        rate_fen_per_ton: unloadWorker ? rate!.rate_fen_per_ton : null,
        override_reason: null, amount_fen: 0, deduction_fen: 0, operator_id: input.registered_by,
        confirmed_by: null, confirmed_at: null, version: 1, created_at: ts, updated_at: ts, remark: null,
        paid_fen: 0, unpaid_fen: 0, payment_status: "unpaid",
      });
    }
    // 制单当场填的磅单自定义字段：号取成、单落下之后才挂值，再回读带出（与 Rust create_order 事务后 load_order_full 同形）
    if (pending) commitCustomFieldValues("weigh_order", o.id, null, pending);
    o.custom_fields = valuesOfEntity("weigh_order", o.id);
    auditLogs.unshift({
      id: o.id, at: o.registered_at, actor_id: input.registered_by, actor_name: users.find((u) => u.id === input.registered_by)?.display_name ?? "—",
      // 无卡制单必须在审计这一行看得见（与 Rust `create_order` 的 detail 同一条口径）：
      // 光看 weigh_order.card_no IS NULL 分不出"当时就没绑"和"绑过又退了卡"
      action: "order.create", entity: "weigh_order", entity_no: o.order_no, reason: card_no ? null : "无卡制单，待补绑流转卡", authorized_by: null, result: "ok",
    });
    if (card && card_no) {
      const at = localIso(now);
      card.status = "in_use";
      card.order_no = o.order_no;
      card.issued_at = at;
      card.issued_by_name = users.find((u) => u.id === input.registered_by)?.display_name ?? null;
      o.card_no = card_no;
      o.updated_at = at;
      auditLogs.unshift(mkAudit("card.issue", "card", card_no, input.registered_by, `随单 ${o.order_no} 制单绑定`, at));
    }
    return o;
  },

  /** 捕获读数（毛/皮），写称重轨迹并推进状态 */
  async capture(input: {
    order_no: string;
    weigh_type: "gross" | "tare";
    weight_01kg: number;
    source: "scale" | "manual";
    operator_id: number;
    raw_frame?: string;
    has_photo: boolean;
    /** 皮重偏差超容差的警示文案（称重面板判出后附上）；捕获照常有效，只随单留醒目提醒 */
    tare_warning?: string | null;
    /** 本机 USB 摄像头就地取帧回传的帧（04 §4：一次最多 3 台，每台一条）。与 Rust
     *  `CaptureInput::frames` 逐字对齐；mock 模式没有附件可落，只照 Rust 的闸门口径把
     *  "带了帧"并进 has_photo 显示，具体几张由 mock/orders.ts 的抓拍相机列表决定 */
    frames?: { device_id: number; b64: string }[];
    /**
     * 回皮人工核对确认来源（issue #5 加强）。与 Rust `CaptureInput::tare_confirmed` 同形：
     * 捕皮重（回皮）必须带 `photo_matched` / `scene_checked` 之一，否则这一捕被拦下；捕毛重不读。
     */
    tare_confirmed?: "photo_matched" | "scene_checked" | null;
  }): Promise<WeighOrder | null> {
    await sleep(80);
    const o = orderOf(input.order_no);
    if (!o) return null;
    // 读数下限（与 Rust `orders.rs::capture`、前端 `lib/weigh-gate.ts` 同一口径）：
    // 手录皮重允许 0（只有净重的历史单），自动捕获与手录毛重仍须 > 0。
    if (input.weight_01kg < 0) throw new Error("重量不能为负");
    const weightMsg = weightValueGateOf(input.weigh_type, input.source, input.weight_01kg);
    if (weightMsg) throw new Error(weightMsg);
    // 价闸（02 §F1.4）：毛重是"这车粮上磅"的那一刻，价必须在这之前谈定并落在单上。文案与
    // Rust `orders.rs::capture`、前端 `lib/weigh-gate.ts` 逐字一致——三处说的是同一条规矩。
    // 皮重那一捕不设这道闸：空车多重与这车粮值多少钱无关，而先捕皮重的车毛重那一捕照样被拦下。
    if (input.weigh_type === "tare" && o.price_fen_per_ton == null) {
      throw new Error("本单还没有单价：请先在称重区把单价填好（定价 / 改价），再刷卡或录入皮重");
    }
    // 回皮人工核对闸（issue #5 加强）：捕皮重必须先经磅员人工核对车牌，凭据缺失即拦下这一捕。
    // 文案与 Rust `orders.rs::capture`、前端 `lib/weigh-gate.ts::tareGateOf` 逐字一致。
    if (input.weigh_type === "tare" && input.tare_confirmed !== "photo_matched" && input.tare_confirmed !== "scene_checked") {
      throw new Error("回皮须先人工核对车牌：请比对首次称重画面并确认后，再捕获皮重");
    }
    o.records = o.records ?? [];
    const at = localIso(new Date());
    // 整量化（04 §2.4 第 4 点）：装机版由服务端 `scale::capture_align` 算，浏览器演示里没有
    // 服务端，就得在这儿按同一份口径算一遍——否则演示里的「整量化」那一栏永远是原始值的复读，
    // 纸面 review 看不出这一列是死的，现场才发现它从来没记过法定读数。
    const aligned = applyAlign(input.weight_01kg, DEMO_ALIGN);
    o.records.push({
      id: (o.records?.length ?? 0) + 1,
      seq: (o.records?.length ?? 0) + 1,
      weigh_type: input.weigh_type,
      weight_01kg: input.weight_01kg,
      aligned_weight_01kg: aligned,
      is_adopted: 1,
      adopt_reason: null,
      source: input.source,
      device_code: input.source === "scale" ? "scale1" : "—",
      raw_frame: input.raw_frame ?? null,
      stable: 1,
      captured_at: at,
      operator_id: input.operator_id,
      has_photo: input.has_photo || (input.frames?.length ?? 0) > 0,
    });
    if (input.weigh_type === "gross") {
      o.gross_weight_01kg = input.weight_01kg;
      o.gross_at = at;
    } else {
      o.tare_weight_01kg = input.weight_01kg;
      o.tare_at = at;
    }
    if (input.source === "manual") o.weight_source = "manual";
    o.weigher_id = input.operator_id;
    const warning = input.weigh_type === "tare" ? (input.tare_warning ?? "").trim() : "";
    if (warning) {
      // 超容差不拦车：警示只随单留痕（醒目条 / 票面 / 时间轴 / 审计），不记"授权人"
      o.tare_override_by = null;
      o.tare_override_reason = warning;
      auditLogs.unshift(mkAudit("tare.override", "weigh_order", o.order_no, input.operator_id, warning));
    }
    // 回皮人工核对留痕（issue #5）：与 Rust `orders.rs::capture` 同一 `action`、同一句 reason 口径
    if (input.weigh_type === "tare" && input.tare_confirmed) {
      const reason =
        input.tare_confirmed === "photo_matched"
          ? "回皮人工核对：已比对首次称重抓拍，确认车牌/车型一致"
          : "回皮人工核对：本单无历史抓拍可比对，现场目视核对车牌一致";
      auditLogs.unshift(mkAudit("weigh.tare_compare", "weigh_order", o.order_no, input.operator_id, reason));
    }
    if (o.gross_weight_01kg != null && o.tare_weight_01kg != null) {
      o.net_weight_01kg = Math.abs(o.gross_weight_01kg - o.tare_weight_01kg);
      o.status = "to_settle";
    } else {
      o.status = input.weigh_type === "gross" ? "gross_weighed" : "tare_weighed";
    }
    o.updated_at = at;
    return o;
  },

  /** 保存化验：写指标与人工判等，绝不自动算扣量 */
  async saveQc(input: {
    order_no: string;
    grade: string | null;
    decision: QcReport["decision"];
    test_method: QcReport["test_method"];
    indicators: { code: string; name: string; value_num: number | null; value_text: string | null; unit: "0.01pct" | "gL" | "text"; std_value: number | null; over_std: 0 | 1 }[];
    moisture_deduct_01kg: number;
    impurity_deduct_01kg: number;
    inspector_id: number;
    reject_reason?: string | null;
    /** 同一次录入会话的续改：指向本会话刚落库的有效单时**就地更新**，不另立新单（与 Rust `save_qc` 同口径） */
    base_report_id?: number | null;
  }): Promise<QcReport | null> {
    await sleep(120);
    const o = orderOf(input.order_no);
    if (!o) return null;
    // 化验的指标集与扣量基准全部来自商品档案，没商品这一单根本无从判定，
    // 所以 `qc_report.variety_id` 保持 NOT NULL（与 Rust `orders.rs::save_qc` 同一道闸）
    if (o.variety_id == null) {
      throw new Error("本单还没有定收购商品，请先在化验区选定商品再录化验");
    }
    const now = localIso(new Date());
    // 同会话续改＝写一个数进一个单：号仍是本单有效单时刷回原单，不堆复检留档
    const base =
      input.base_report_id != null
        ? qcReports.find((r) => r.id === input.base_report_id && r.order_id === o.id && r.is_effective === 1)
        : undefined;
    if (base) {
      base.grade = (input.grade as QcReport["grade"]) ?? null;
      base.decision = input.decision;
      base.reject_reason = input.reject_reason ?? null;
      base.moisture_deduct_01kg = input.moisture_deduct_01kg;
      base.impurity_deduct_01kg = input.impurity_deduct_01kg;
      base.test_method = input.test_method;
      base.inspector_id = input.inspector_id;
      base.inspected_at = now;
      base.indicators = input.indicators.map((x, i) => ({ ...x, sort_order: i }));
      o.qc_at = now;
      o.grade = base.grade;
      o.inspector_id = input.inspector_id;
      if (base.decision === "reject") {
        o.status = "rejected";
      } else if (o.gross_weight_01kg == null && o.tare_weight_01kg == null) {
        o.status = "qc_done";
      }
      return base;
    }
    const report: QcReport = {
      id: qcReports.length + 1,
      report_no: `ZJ${station.code}${now.slice(0, 10).replace(/-/g, "")}${String(qcReports.length + 1).padStart(6, "0")}`,
      order_id: o.id,
      order_no: o.order_no,
      party_name: o.party_name,
      sample_no: orderLabel("YP", o.id, now),
      variety_id: o.variety_id,
      grade: (input.grade as QcReport["grade"]) ?? null,
      decision: input.decision,
      reject_reason: input.reject_reason ?? null,
      moisture_deduct_01kg: input.moisture_deduct_01kg,
      impurity_deduct_01kg: input.impurity_deduct_01kg,
      test_method: input.test_method,
      is_recheck: 0,
      first_report_id: null,
      is_effective: 1,
      inspector_id: input.inspector_id,
      inspected_at: now,
      retention_no: orderLabel("LY", o.id, now),
      retention_until: dateKey(new Date(Date.now() + 30 * 86400000)),
      indicators: input.indicators.map((x, i) => ({ ...x, sort_order: i })),
      remark: null,
    };
    qcReports.push(report);
    o.qc_report_id = report.id;
    o.qc_at = now;
    o.grade = report.grade;
    o.inspector_id = input.inspector_id;
    if (report.decision === "reject") {
      o.status = "rejected";
    } else if (o.gross_weight_01kg == null && o.tare_weight_01kg == null) {
      o.status = "qc_done";
    }
    o.updated_at = now;
    return report;
  },

  /** 结算：写死单价（人工计价），生成应付并进入 settled */
  async settle(input: {
    order_no: string;
    price_fen_per_ton: number;
    package_deduct_01kg: number;
    moisture_deduct_01kg: number;
    impurity_deduct_01kg: number;
    other_deduct_01kg: number;
    deduction_fee_fen: number;
    pay_now: boolean;
    /**
     * 付款方式。空串＝**当场付款时还没选**（结算框里这一栏不预选）、或挂账那一支压根没得选——
     * 两种情况服务端都不写这一列，值域校验也只在不挂账时生效（与 Rust `orders.rs::settle` 同口径）。
     */
    payment_method: PaymentMethod | "";
    /**
     * 当场实付金额（分），与 Rust `SettleInput.paid_amount_fen` 逐字同口径：
     * 不传＝按应付全额付清；传了且小于应付＝部分付款，差额进挂账台账（`partial`）。
     */
    paid_amount_fen?: number | null;
    settler_id: number;
    /** 价目表带出时记下来源，便于事后追溯"这个价从哪张表来的" */
    price_list_id?: number | null;
    /** 改价事由：**选填**。结算价偏离价目表现行价时写了就留痕，不写也放行 */
    price_override_reason?: string | null;
    /** 售粮人是否已在纸质码单上签字 */
    party_signed?: boolean;
    /** 结算时确认的业务等级；不传/空串＝沿用磅单现值（与 Rust `settle` 同口径，COALESCE） */
    grade?: string | null;
    /**
     * 本单粮款付给谁（03 §9.16，迁移 0053）。null＝没选，由服务端按「有效签约 → 旧默认代收 → 待确认」
     * 推荐（判据只此一处：`disbursement::plan_settlement_payee`）。
     */
    expected_org_party_id?: number | null;
    payee_choice?: "self" | "org" | "unset" | null;
    /** 当场付款的我方资金账户 id（0056） */
    payee_account_id?: number | null; payer_account_id?: number | null;
    /** 卸货联动预览（有关联卸货记录时必带，与 Rust orders::SettleInput.unload 同口径） */
    unload?: UnloadSettleInput | null;
    fee_deduction_fen?: number | null;
  }): Promise<{ order: WeighOrder; settlement: Settlement } | null> {
    await sleep(160);
    // 改价事由：**选填**，与 Rust `orders.rs::settle`、本文件 `setOrderPrice` 同一套判据。
    // 偏离价目表现行价（含本站这个商品压根没有现行价目＝手工定价）时写了就留痕，不写也放行。
    const targetGrade = (input.grade ?? "").trim();
    // 等级值域按商品字典校验（§9.29）——需要本单 variety_id，放到下面商品确认之后。
    const o = orderOf(input.order_no);
    if (!o || o.net_weight_01kg == null) return null;
    // 以下两条与 Rust `orders.rs::settle` 逐字同口径：mock 少了任何一条，浏览器演示就会比真库宽松
    if (["voided", "rejected", "settled", "paid", "archived", "reversed"].includes(o.status)) {
      throw new Error(`本单当前为「${o.status}」，不能结算`);
    }
    if (settlements.some((s) => s.orders.some((r) => r.order_id === o.id))) {
      throw new Error(`磅单 ${o.order_no} 已生成过结算单，不能重复结算（不变式 6）`);
    }
    // 商品是这一单唯一能对回价目表的锚：没商品，价格偏离了价目表这件事在库里没有任何一处
    // 能发现。新单在制单那一刻就必填了，这一道是给存量单 / 事后被清空的单兜底的。
    if (o.variety_id == null) {
      throw new Error("本单还没有定收购商品，请先选定商品再结算");
    }
    // 结算送来的等级必须属于本单商品的启用等级集合（§9.29，与 Rust `settle` 同闸）。
    if (targetGrade) {
      const names = gradesForVariety(o.variety_id);
      if (!names.some((g) => g === targetGrade)) {
        throw new Error(`等级「${targetGrade}」不属于本单商品（当前可选：${names.join(" / ")}）`);
      }
    }
    // 本单结算后生效的等级＝送来的等级，没送就沿用磅单现值（与下面 COALESCE 同一口径）。
    // 价跟着等级走是正常流程，不算改价——真正的改价只有一种：人写了一个价目表上没有的数。
    const liveFen = lookupPrice(priceLists, o.variety_id, targetGrade || o.grade, o.business_date)?.price_fen_per_ton ?? null;
    const reason = (input.price_override_reason ?? "").trim();
    const deviates = liveFen !== input.price_fen_per_ton;
    // 只有真改价才留事由：照价目执行的那一遍把事由清掉（0001_init.sql:217「改价后置 NULL 并填 reason」）
    const overrideReason = deviates && reason ? reason : null;
    // 价没动就保住磅单上那一行的取价来源（制单挂牌价来自哪版价目是事后对账的锚，不该因为
    // 结算框没把它带上来就被抹成 NULL）；改价则用前端带上来的行，没带即 NULL
    // —— 0001_init.sql:217「取价来源，改价后置 NULL 并填 reason」。
    const bookedListId = o.price_list_id;
    const listId = deviates ? (input.price_list_id ?? null) : (input.price_list_id ?? bookedListId ?? null);
    const now = localIso(new Date());
    const deduct = input.package_deduct_01kg + input.moisture_deduct_01kg + input.impurity_deduct_01kg + input.other_deduct_01kg;
    const settleWeight = o.net_weight_01kg - deduct;
    if (settleWeight <= 0) return null;
    const goods = amountFen(settleWeight, input.price_fen_per_ton);
    let unloadDeductionFen = 0;
    let totalDeductionFen = input.deduction_fee_fen;
    const unloadRec = unloadRecords.find((r) => r.order_id === o.id) ?? null;
    if (unloadRec) {
      if (unloadRec.status !== "pending") throw new Error("卸货记录已确认或已作废，不能再次结算");
      if (unloadRec.unload_type === "unset") throw new Error("请先在卸货区选择卸货人/班组（或农户自理）再结算");
      const u = input.unload;
      if (!u) throw new Error(`磅单 ${o.order_no} 已有卸货明细，结算时必须携带 unload 预览核对信息`);
      if (u.expected_version !== unloadRec.version) throw new Error("本单卸货信息已变化，请刷新预览后重新确认");
      const rate = uRecordRate(unloadRec);
      const isSelf = unloadRec.unload_type === "self";
      const est = uEstimate(o, uToDto(unloadRec), rate, [input.package_deduct_01kg, input.moisture_deduct_01kg, input.impurity_deduct_01kg, input.other_deduct_01kg], u.other_deduction_fen);
      if (!isSelf && est.weight_state !== "ready") throw new Error(est.message ?? "卸货计费信息未齐备，请重新确认");
      const expectedAmount = isSelf ? 0 : est.amount_fen;
      const expectedDeduction = isSelf ? 0 : est.deduction_fen;
      const expectedRate = isSelf ? null : rate.rate_fen_per_ton;
      if (u.weight_01kg !== (est.weight_01kg ?? 0) || u.amount_fen !== expectedAmount
        || u.deduction_fen !== expectedDeduction || u.rate_fen_per_ton !== expectedRate) {
        throw new Error("卸货预览与当前单据不符（重量、吨价或工费已变化），请刷新后重新确认");
      }
      if (u.other_deduction_fen + u.deduction_fen !== input.deduction_fee_fen) {
        throw new Error("合计扣款与其他扣款 + 卸货扣款不一致，请重新确认");
      }
      unloadDeductionFen = expectedDeduction;
      totalDeductionFen = input.deduction_fee_fen;
      const nowU = uNow();
      unloadRec.status = isSelf ? "self" : "confirmed";
      unloadRec.weight_01kg = isSelf ? null : est.weight_01kg;
      unloadRec.rate_fen_per_ton = expectedRate;
      unloadRec.rate_source = isSelf ? null : rate.rate_source;
      unloadRec.rate_id = isSelf ? null : rate.rate_id;
      unloadRec.weight_basis = isSelf ? null : rate.weight_basis;
      unloadRec.amount_fen = expectedAmount;
      unloadRec.deduction_fen = expectedDeduction;
      unloadRec.confirmed_by = isSelf ? null : users[0]?.id ?? 1;
      unloadRec.confirmed_at = isSelf ? null : nowU;
      unloadRec.version += 1;
      unloadRec.updated_at = nowU;
      uAudit("unload.confirm", o.order_no, `工费 ${(expectedAmount / 100).toFixed(2)} 元，农户扣款 ${(expectedDeduction / 100).toFixed(2)} 元`);
    } else if (input.unload && (input.unload.amount_fen > 0 || input.unload.deduction_fen > 0)) {
      throw new Error("该磅单没有卸货明细，不能确认卸货工费");
    }
    const payable = goods - totalDeductionFen;
    // 结算时改判的等级随单落下；化验报告上的判定本身永不改写（复检另立新单，不变式 7）
    if (targetGrade) o.grade = targetGrade as WeighOrder["grade"];
    // 以下三段与 Rust `orders.rs::settle` 逐字同口径：不带 paid_amount_fen ＝全额付清，
    // 填小了＝部分付款（差额进挂账台账），零元单没钱可付当场即清。
    let paidFen = 0;
    if (input.pay_now && payable > 0) {
      const want = input.paid_amount_fen ?? payable;
      if (want <= 0) throw new Error("当场实付金额必须大于 0；一分钱都不付就取消「当场已付」改走挂账");
      if (want > payable) {
        throw new Error(`当场实付（${(want / 100).toFixed(2)}元）大于应付（${(payable / 100).toFixed(2)}元），付款不得超过应付`);
      }
      paidFen = want;
    }
    const payStatus: Settlement["payment_status"] = !input.pay_now ? "unpaid" : paidFen >= payable ? "paid" : "partial";
    /**
     * 这一笔的付款方式。**只有当场付款那一支才存在**：支付方式在结算框里不预选，
     * 不勾「当场已付」时那个下拉是禁用的、传上来的就是空串，真库那一刻也不写这一列
     * （`orders.rs::settle` 的值域校验同样只在 `pay_now` 时生效）。
     */
    const payMethod: PaymentMethod | null =
      input.pay_now && input.payment_method ? input.payment_method : null;
    // 当场付款：与真库 `orders.rs::settle` 同口径，先解析我方付款账户（银行转账无可用账户/停用/方式不符均在此拦）
    const receiver = paidFen > 0 && payMethod ? payeeFields(o.party_id, payMethod, input.payee_account_id) : {};
    const payer = paidFen > 0 && payMethod ? mockResolvePayer(payMethod, input.payer_account_id) : null;
    Object.assign(o, {
      package_deduct_01kg: input.package_deduct_01kg,
      moisture_deduct_01kg: input.moisture_deduct_01kg,
      impurity_deduct_01kg: input.impurity_deduct_01kg,
      other_deduct_01kg: input.other_deduct_01kg,
      deduct_total_01kg: deduct,
      settlement_weight_01kg: settleWeight,
      price_fen_per_ton: input.price_fen_per_ton,
      price_list_id: listId,
      price_override_reason: overrideReason,
      goods_amount_fen: goods,
      deduction_fee_fen: totalDeductionFen,
      fee_deduction_fen: unloadDeductionFen,
      payable_amount_fen: payable,
      status: "settled" as OrderStatus,
      settled_at: now,
      updated_at: now,
    });
    o.paid_amount_fen = paidFen;
    o.payment_status = payStatus;
    o.payment_method = payMethod;
    // 部分付款时 paid_at 留 NULL：这一列记的是"钱付清的时刻"，补录付清后才补上（与 record_payment 同口径）
    o.paid_at = payStatus === "paid" ? now : null;
    // 结算即终态：自动回收该单绑的流转卡回池（与真库 release_for_order 同口径，06 §6.3）
    const settledCardNo = o.card_no;
    if (settledCardNo) {
      const rc = cards.find((c) => c.card_no === normCard(settledCardNo) && c.status === "in_use");
      if (rc) {
        rc.status = "in_pool";
        rc.order_no = null;
        auditLogs.unshift(mkAudit("card.release", "card", rc.card_no, null, `结算 ${o.order_no} 自动回收`, now));
      }
    }
    const date = o.business_date;
    /**
     * 收款归属（与 `disbursement::plan_settlement_payee` 同一套判据，mock 不许更宽松）：
     * 界面明确选了就先听人的；否则有有效签约归组织、当场付掉归本人、剩下进「付款时再定」。
     * 指定组织的单**只进待付清单、不记支出**，所以这里连流水都不该有。
     */
    disSeed();
    const day = disToday();
    const signed = disEffective(o.party_id, day);
    const explicit = input.payee_choice ?? null;
    if (explicit === "org" && input.expected_org_party_id && signed?.org_party_id !== input.expected_org_party_id) throw new Error("签约组织已变化，请刷新后重新确认");
    if (explicit === "org" && !signed) {
      throw new Error(`「${o.party_name}」在 ${date} 没有生效中的代发协议，请先签约或改选「付款时再定」`);
    }
    let payeeChoice: Settlement["payee_choice"];
    let payeePartyId: number | null;
    let payeeContractId: number | null;
    // 与真库 `plan_settlement_payee` 同一口径：**签约不自动决定任何一张单**（规划文档业务规则 1）。
    //  只有界面明确选了才落档：org＝挂给该签约组织（不能当场付）；self＝本人；unset＝付款时再定。
    //  没明确选：当场付掉＝本人，挂账＝付款时再定（进组织「待确认」，不计入待付）。
    if (explicit === "self") {
      payeeChoice = "self";
      payeePartyId = o.party_id;
      payeeContractId = null;
    } else if (explicit === "unset" && !input.pay_now) {
      payeeChoice = "unset";
      payeePartyId = null;
      payeeContractId = null;
    } else if (explicit === "org") {
      payeeChoice = "org";
      payeePartyId = signed!.org_party_id;
      payeeContractId = signed!.id;
      if (input.pay_now) throw new Error(`本单由「${signed!.org_name}」代发，不能当场付款，请到「付款挂账」按组织汇总后登记已付`);
    } else if (input.pay_now) {
      payeeChoice = "self";
      payeePartyId = o.party_id;
      payeeContractId = null;
    } else {
      payeeChoice = "unset";
      payeePartyId = null;
      payeeContractId = null;
    }
    const payeeName = payeeChoice === "org" ? (signed?.org_name ?? o.party_name) : o.party_name;
    const settlement: Settlement = {
      id: settlements.length + 1,
      settle_no: `JS${station.code}${date.replace(/-/g, "")}${String(settlements.length + 1).padStart(6, "0")}`,
      party_id: o.party_id,
      party_name: o.party_name,
      business_date: date,
      period_from: date,
      period_to: date,
      order_count: 1,
      total_net_01kg: o.net_weight_01kg,
      total_deduct_01kg: deduct,
      total_settle_01kg: settleWeight,
      total_goods_fen: goods,
      total_deduction_fen: totalDeductionFen,
      total_advance_fen: 0,
      payable_fen: payable,
      paid_fen: o.paid_amount_fen,
      payment_status: payStatus,
      main_method: payMethod,
      payee_name: payeeName,
      payee_choice: payeeChoice,
      payee_party_id: payeePartyId,
      payee_party_name: payeeChoice === "org" ? payeeName : o.party_name,
      contract_id: payeeContractId,
      signed_by_party: input.party_signed ? 1 : 0,
      status: "normal",
      settled_at: now,
      settler_id: input.settler_id,
      orders: [{ order_id: o.id, order_no: o.order_no, goods_amount_fen: goods, price_fen_per_ton: input.price_fen_per_ton, settlement_weight_01kg: settleWeight, seq: 1 }],
      remark: "工作台当场结算",
    };
    settlements.push(settlement);
    // 挂账（paidFen=0）一笔流水都不该有；部分付款只登记实付那一段，剩下的靠补录付款接手。
    // `payMethod` 那半个条件在实际调用里恒真（有钱付就必是当场付款、也就必已选支付方式），
    // 摆在这儿只是让"没付款方式就不落流水"这件事在类型上也立得住。
    if (paidFen > 0 && payMethod) {
      payments.push({
        id: payments.length + 1,
        pay_no: `FK${station.code}${date.replace(/-/g, "")}${String(payments.length + 1).padStart(6, "0")}`,
        settlement_id: settlement.id,
        settle_no: settlement.settle_no,
        order_id: null,
        order_no: null,
        party_id: o.party_id,
        party_name: o.party_name,
        amount_fen: paidFen,
        method: payMethod,
        trade_no: null,
        payee_name: payeeName,
        payee_party_id: payeePartyId ?? o.party_id,
        payee_purpose: payeeChoice === "org" ? "agency" : "self",
        ...payerFields(payer), ...receiver,
        paid_at: now,
        operator_id: input.settler_id,
        voucher_no: null,
        reversed: 0,
        remark: payStatus === "paid" ? "当场结清" : "当场部分付款",
      });
    }
    return { order: o, settlement };
  },

  /**
   * 调整等级：只改磅单上的**业务定级**，化验报告上的判定永不改写（复检另立新单）。
   *
   * 现场最常见的是"化验按国标定二等、结算按实际议价改三等"，所以从过磅完成到结算
   * 这一段允许改判；事由可选（留空时审计记「未填写」）。已结算/作废/拒收是终态，
   * 要改请站长走红冲。与 Rust `orders.rs::set_grade` 同口径（含"等级没变就不写库也不留痕"）。
   */
  async setOrderGrade(input: {
    order_no: string;
    /** 目标等级，空串 / null ＝ 清除定级（回到未定级） */
    grade: string | null;
    /** 改判事由，可选 */
    reason: string;
    operator_id: number;
  }): Promise<WeighOrder | null> {
    await sleep(120);
    const o = orderOf(input.order_no);
    if (!o) return null;
    const target = (input.grade ?? "").trim();
    // 改判到的等级必须属于本单商品的启用等级集合（§9.29，与 Rust `set_grade` 同闸）；
    // 商品为空时无字典可查，这一档不校验（与 Rust `grade_names_for` 返回 None 同口径）。
    if (target && o.variety_id != null) {
      const names = gradesForVariety(o.variety_id);
      if (!names.some((g) => g === target)) {
        throw new Error(`等级「${target}」不属于本单商品（当前可选：${names.join(" / ")}）`);
      }
    }
    const reason = input.reason.trim() || "未填写";
    if (["voided", "rejected", "settled", "paid", "archived", "reversed"].includes(o.status)) {
      throw new Error(`本单当前为「${o.status}」，已结算的单改等级请先由站长红冲`);
    }
    const next = (target || null) as WeighOrder["grade"];
    if (o.grade === next) return o;
    const now = localIso(new Date());
    const before = o.grade ?? "未定级";
    o.grade = next;
    o.updated_at = now;
    auditLogs.unshift({
      id: o.id,
      at: now,
      actor_id: input.operator_id,
      actor_name: users.find((u) => u.id === input.operator_id)?.display_name ?? "—",
      action: "order.grade",
      entity: "weigh_order",
      entity_no: o.order_no,
      reason: `等级 ${before} → ${next ?? "未定级"}：${reason}`,
      authorized_by: null,
      result: "ok",
    });
    return o;
  },

  /**
   * 调整收购商品：制单时商品已是必填（闸门在 `createOrder`），所以这条命令管的是两件
   * 事后的事——存量单 / 被清空的单补定商品，以及磅单上写错了要改判。
   * 与 Rust `orders.rs::set_variety` 同口径：
   * 商品必须存在且未停用；作废/拒收/已结算等终态一律拦下（改已结算是红冲的事，不是改商品的事）；
   * 值没变就直接回读，既不写库也不在审计表里留"改了个寂寞"的噪音。
   * 单价由界面按 `variety_id` 重查价目表，所以这里只换商品、不动任何价格快照。
   */
  async setOrderVariety(input: {
    order_no: string;
    /** 目标商品，null / 0 ＝ 清除商品（回到「未定商品」） */
    variety_id: number | null;
    /** 改判事由，可选（留空时审计记「未填写」） */
    reason: string;
    operator_id: number;
  }): Promise<WeighOrder | null> {
    await sleep(120);
    const target = input.variety_id ?? null;
    const v = target == null ? undefined : varieties.find((x) => x.id === target && x.is_active !== 0);
    if (target != null && !v) throw new Error("所选商品不存在或已停用，请重新选择");
    const o = orderOf(input.order_no);
    if (!o) return null;
    // 与 Rust `orders.rs::set_variety` 同口径：PRE_SETTLE 照旧放行；已结算但一分未付（unpaid）
    // 放开、仅限站长——改后按新商品现行价重算货款并平移结算单；付过款仍只走红冲。
    const postSettleEditable = o.status === "settled" && o.payment_status === "unpaid";
    if (["voided", "rejected"].includes(o.status)) {
      throw new Error(`本单已${o.status === "voided" ? "作废" : "化验拒收"}，不能再调整商品`);
    }
    if (["paid", "archived", "reversed"].includes(o.status) || (o.status === "settled" && o.payment_status !== "unpaid")) {
      throw new Error("本单已付款，改商品请先由站长红冲");
    }
    if (postSettleEditable && users.find((u) => u.id === input.operator_id)?.role !== "station_master") {
      throw new Error("本单已结算，改商品仅限站长");
    }
    if (postSettleEditable && target == null) {
      throw new Error("已结算的单改商品必须指定新商品：清除商品后价对不回价目表，请走红冲");
    }
    if (o.variety_id === target) return o;
    const now = localIso(new Date());
    const before = o.variety_name ?? "未定商品";
    o.variety_id = target;
    o.variety_code = v?.code ?? null;
    o.variety_category = v?.category ?? null;
    o.variety_name = v?.name ?? null;
    o.updated_at = now;
    let repriceNote = "";
    if (postSettleEditable && target != null) {
      const live = lookupPrice(priceLists, target, o.grade, o.business_date);
      if (!live) throw new Error("新商品在结算日没有现行价目，请先到价目表补价，或走红冲处理");
      const wt = o.settlement_weight_01kg;
      if (wt == null) throw new Error("本单缺少结算重量，无法重算货款");
      const newGoods = amountFen(wt, live.price_fen_per_ton);
      const newPayable = newGoods - o.deduction_fee_fen;
      if (newPayable < 0) throw new Error("按新商品现行价重算后货款小于扣款，应付金额不得为负，请先调整扣款或走红冲");
      const oldGoods = o.goods_amount_fen ?? 0;
      o.price_fen_per_ton = live.price_fen_per_ton;
      o.price_list_id = live.id;
      o.price_override_reason = null;
      o.goods_amount_fen = newGoods;
      o.payable_amount_fen = newPayable;
      o.payment_status = newPayable === 0 ? "paid" : "unpaid";
      if (newPayable === 0) o.paid_at = now;
      const st = settlements.find((s) => s.orders.some((r) => r.order_id === o.id));
      if (st) {
        const row = st.orders.find((r) => r.order_id === o.id);
        if (row) {
          row.goods_amount_fen = newGoods;
          row.price_fen_per_ton = live.price_fen_per_ton;
        }
        const delta = newGoods - oldGoods;
        st.total_goods_fen += delta;
        st.payable_fen += delta;
        st.payment_status = st.paid_fen >= st.payable_fen ? "paid" : "unpaid";
      }
      repriceNote = `，货款按新商品现行价重算 ${(oldGoods / 100).toFixed(2)}元 → ${(newGoods / 100).toFixed(2)}元`;
    }
    auditLogs.unshift({
      id: o.id,
      at: now,
      actor_id: input.operator_id,
      actor_name: users.find((u) => u.id === input.operator_id)?.display_name ?? "—",
      action: "order.variety",
      entity: "weigh_order",
      entity_no: o.order_no,
      reason: `商品 ${before} → ${v?.name ?? "未定商品"}：${input.reason.trim() || "未填写"}${repriceNote}`,
      authorized_by: null,
      result: "ok",
    });
    return o;
  },

  /**
   * 修改售粮人：改 `weigh_order.party_id`（读路径是活 JOIN，不是快照，所以只动这一列）。
   * 与 Rust `orders.rs::set_party` 同口径：
   * PRE_SETTLE 照旧放行；已结算但一分未付（unpaid）放开、仅限站长——结算单跟着平移归属
   * （party_id / party_name / payee_name），收款计划重置回「付款时再定」；结算单整体动过钱
   * （paid_fen > 0）或本单付过款仍只走红冲。目标档案必须存在；人没变就直接回读不留痕。
   */
  async setOrderParty(input: {
    order_no: string;
    /** 目标售粮人档案 id（必填：磅单不允许没有售粮人） */
    party_id: number;
    /** 改动事由，可选（留空时审计记「未填写」） */
    reason: string;
    operator_id: number;
  }): Promise<WeighOrder | null> {
    await sleep(120);
    const p = parties.find((x) => x.id === input.party_id);
    if (!p) throw new Error("所选售粮人档案不存在或已删除，请重新选择");
    const o = orderOf(input.order_no);
    if (!o) return null;
    const postSettleEditable = o.status === "settled" && o.payment_status === "unpaid";
    if (["voided", "rejected"].includes(o.status)) {
      throw new Error(`本单已${o.status === "voided" ? "作废" : "化验拒收"}，不能再修改售粮人`);
    }
    if (["paid", "archived", "reversed"].includes(o.status) || (o.status === "settled" && o.payment_status !== "unpaid")) {
      throw new Error("本单已付款，改售粮人请先由站长红冲");
    }
    if (postSettleEditable && users.find((u) => u.id === input.operator_id)?.role !== "station_master") {
      throw new Error("本单已结算，改售粮人需要「结算后改单」权限（默认仅站长）");
    }
    if (o.party_id === input.party_id) return o;
    const now = localIso(new Date());
    const before = o.party_name;
    o.party_id = p.id;
    o.party_name = p.name;
    o.party_type = p.party_type;
    o.id_card_no = p.id_card_no;
    o.updated_at = now;
    let settleNote = "";
    if (postSettleEditable) {
      const st = settlements.find((s) => s.status === "normal" && s.orders.some((r) => r.order_id === o.id));
      if (!st) throw new Error("本单所属结算单已撤销，改售粮人请走红冲处理");
      if (st.paid_fen > 0) throw new Error("该结算单已登记付款，改售粮人请先由站长红冲");
      st.party_id = p.id;
      st.party_name = p.name;
      st.payee_name = p.name;
      st.payee_choice = "unset";
      st.payee_party_id = null;
      st.payee_party_name = null;
      st.contract_id = null;
      st.agency_method_code = null;
      settleNote = "，所属结算单归属一并平移，收款计划重置为「付款时再定」";
    }
    auditLogs.unshift({
      id: o.id,
      at: now,
      actor_id: input.operator_id,
      actor_name: users.find((u) => u.id === input.operator_id)?.display_name ?? "—",
      action: "order.party",
      entity: "weigh_order",
      entity_no: o.order_no,
      reason: `售粮人 ${before} → ${p.name}：${input.reason.trim() || "未填写"}${settleNote}`,
      authorized_by: null,
      result: "ok",
    });
    return o;
  },

  /**
   * 定价 / 改价：写 `weigh_order.price_fen_per_ton`（连同取价来源与事由）。
   *
   * 价**不是结算的产物，是成交的前提**：农户到站先问价、谈成才卸货。所以制单那一刻就按价目表
   * 带一次挂牌价（见 `createOrder`），化验定级之后按实际等级修正、或现场议价，都走这条命令。
   * 与 Rust `orders.rs::set_price` 同口径：
    *  - 闸门：作废 / 拒收一律拦下；已结算但一分未付（unpaid）允许改价并同步重算货款与所属结算单，
    *    付过款（partial / paid）或 paid / archived / reversed 终态仍须站长红冲（改已经收过的钱是红冲的事）；
   *  - 偏离价目表现行价（含该商品压根没有现行价目＝手工定价）时**事由选填**，写了就留痕；
   *  - 送了 `price_list_id` 就必须真的是该商品现行有效的那一行，否则取价来源会变成一句随手填的备注；
   *  - 价没变就直接回读，既不动库也不在审计里留"改了个寂寞"的噪音（同 setOrderGrade）。
   */
  async setOrderPrice(input: {
    order_no: string;
    /** 本单定价（分/吨），必须大于 0 */
    price_fen_per_ton: number;
    /** 这个价取自价目表的哪一行；手工议价时传 null */
    price_list_id?: number | null;
    /** 改价事由：偏离价目表现行价时写了就留痕，选填 */
    reason: string;
    operator_id: number;
  }): Promise<WeighOrder | null> {
    await sleep(120);
    if (input.price_fen_per_ton <= 0) throw new Error("单价必须大于 0");
    const o = orderOf(input.order_no);
    if (!o) return null;
    if (["voided", "rejected"].includes(o.status)) {
      throw new Error(`本单已${o.status === "voided" ? "作废" : "化验拒收"}，不能再定价`);
    }
    // 结算前照旧放行；已结算但一分未付（unpaid）允许改价并同步重算货款/结算单；
    // 付过款（partial / paid）或 paid/archived/reversed 终态仍须站长红冲——与 Rust set_price 同口径。
    const postSettleEditable = o.status === "settled" && o.payment_status === "unpaid";
    if (["settled", "paid", "archived", "reversed"].includes(o.status) && !postSettleEditable) {
      throw new Error(
        o.status === "settled"
          ? "本单已付款，改价请先由站长红冲/退款"
          : `本单当前为「${o.status}」，已结算并付款的单改价请先由站长红冲`,
      );
    }
    if (o.variety_id == null) {
      throw new Error("本单还没有定收购商品：价对不回价目表，请先定商品再定价");
    }
    const reason = input.reason.trim();
    const live = lookupPrice(priceLists, o.variety_id, o.grade, o.business_date);
    const liveFen = live?.price_fen_per_ton ?? null;
    // 与 Rust `orders.rs::set_price` 同口径：只有真改价才留事由，且不强制（选填）
    const deviates = liveFen !== input.price_fen_per_ton;
    if (input.price_list_id != null && live?.id !== input.price_list_id) {
      throw new Error("所选取价行与这个商品的现行价目对不上，请重新从价目表取价");
    }
    const listId = deviates ? (input.price_list_id ?? null) : (input.price_list_id ?? live?.id ?? null);
    // 只有真改价才留事由：照价目执行的那一遍把事由清掉（0001_init.sql:217「改价后置 NULL 并填 reason」）
    const storedReason = deviates && reason ? reason : null;
    if (o.price_fen_per_ton === input.price_fen_per_ton && o.price_list_id === listId && (o.price_override_reason ?? null) === storedReason) {
      return o;
    }
    const now = localIso(new Date());
    const textOf = (fen: number | null) => (fen == null ? "未定价" : `${(fen / 100000).toFixed(3)} 元/公斤`);
    const before = textOf(o.price_fen_per_ton);
    o.price_fen_per_ton = input.price_fen_per_ton;
    o.price_list_id = listId;
    o.price_override_reason = storedReason;
    o.updated_at = now;
    // 结算后改价：重算货款/应付，并回写所属结算单与其明细（对齐 Rust orders.rs::set_price 的 post_settle 支）
    if (postSettleEditable) {
      const wt = o.settlement_weight_01kg;
      if (wt == null) throw new Error("本单缺少结算重量，无法重算货款");
      const newGoods = amountFen(wt, input.price_fen_per_ton);
      const newPayable = newGoods - o.deduction_fee_fen;
      if (newPayable < 0) throw new Error("改价后货款小于扣款，应付金额不得为负，请核对单价与扣款");
      const oldGoods = o.goods_amount_fen ?? 0;
      o.goods_amount_fen = newGoods;
      o.payable_amount_fen = newPayable;
      o.payment_status = newPayable === 0 ? "paid" : "unpaid";
      if (newPayable === 0) o.paid_at = now;
      const st = settlements.find((s) => s.orders.some((r) => r.order_id === o.id));
      if (st) {
        const row = st.orders.find((r) => r.order_id === o.id);
        if (row) {
          row.goods_amount_fen = newGoods;
          row.price_fen_per_ton = input.price_fen_per_ton;
        }
        const delta = newGoods - oldGoods;
        st.total_goods_fen += delta;
        st.payable_fen += delta;
        st.payment_status = st.paid_fen >= st.payable_fen ? "paid" : "unpaid";
      }
    }
    auditLogs.unshift({
      id: o.id,
      at: now,
      actor_id: input.operator_id,
      actor_name: users.find((u) => u.id === input.operator_id)?.display_name ?? "—",
      action: "price.override",
      entity: "weigh_order",
      entity_no: o.order_no,
      reason: `单价 ${before} → ${textOf(input.price_fen_per_ton)}：${deviates ? reason || "未填写改价事由" : "照价目表执行"}`,
      authorized_by: null,
      result: "ok",
    });
    return o;
  },

  /**
   * 修改磅单基本信息（车牌 / 备注）——制单成功后仍可在「身份与制单」面板就地补改。
   *
   * 这两个字段不碰钱、不碰状态，过磅与结算期间都允许改，所以不设状态闸门（对齐 Rust
   * `order_update`：只有会话岗位 `FLOOR_ROLES` 一道闸）。两值都没变就不写库也不留痕。
   */
  async updateOrder(input: {
    order_no: string;
    vehicle_no: string | null;
    remark: string | null;
    operator_id: number;
    /** 磅单自定义字段值（03 §9.32）。缺省＝这次不碰值表。与 Rust `UpdateOrderInput::custom_values` 同口径 */
    custom_values?: CustomFieldValue[];
  }): Promise<WeighOrder | null> {
    await sleep(120);
    const o = orderOf(input.order_no);
    if (!o) return null;
    const vehicle_no = input.vehicle_no?.trim() || null;
    const remark = input.remark?.trim() || null;
    // 先算自定义字段（含必填/形状校验，plan 抛错即整次补改作废，与后端同一条），再判是否真的动了
    const pending = input.custom_values ? planCustomFieldValues("weigh_order", null, input.custom_values) : null;
    let customChanged = false;
    if (pending) {
      const visible = new Set(visibleFieldsFor("weigh_order", null).map((f) => f.id));
      const cur = new Map(valuesOfEntity("weigh_order", o.id).filter((v) => visible.has(v.field_id)).map((v) => [v.field_id, v.value_text.trim()]));
      const next = new Map(pending.map((r) => [r.field_id, r.value_text]));
      for (const fid of visible) {
        if ((cur.get(fid) ?? "") !== (next.get(fid) ?? "")) {
          customChanged = true;
          break;
        }
      }
    }
    if (o.vehicle_no === vehicle_no && o.remark === remark && !customChanged) return o;
    const changes: string[] = [];
    if (o.vehicle_no !== vehicle_no) changes.push(`车牌 ${o.vehicle_no || "—"} → ${vehicle_no || "—"}`);
    if (o.remark !== remark) changes.push(`备注 ${o.remark || "—"} → ${remark || "—"}`);
    if (customChanged) changes.push("更新自定义字段");
    const now = localIso(new Date());
    o.vehicle_no = vehicle_no;
    o.remark = remark;
    o.updated_at = now;
    if (pending) {
      commitCustomFieldValues("weigh_order", o.id, null, pending);
      o.custom_fields = valuesOfEntity("weigh_order", o.id);
    }
    auditLogs.unshift({
      id: o.id, at: now, actor_id: input.operator_id,
      actor_name: users.find((u) => u.id === input.operator_id)?.display_name ?? "—",
      action: "order.update", entity: "weigh_order", entity_no: o.order_no,
      reason: changes.join("；"), authorized_by: null, result: "ok",
    });
    return o;
  },

  /**
   * 作废：单据永不物理删除，只置状态并留事由与经办人（不要求站长授权）。
   *
   * **任何状态都能废**（02 §F2.3 本版：磅单红冲未实现，已结算的错单只有这一条出口），
   * 与真库 `orders.rs::void_order` 同口径的两件事都在这里补齐：
   *  1. 事由 ≥ [`VOID_REASON_MIN`] 字（以前 mock 谁点都放行，浏览器预览永远撞不到闸门）；
   *  2. 作废连带撤销本单名下那张结算单（置 `revoked`），付款流水一行不动。
   */
  async voidOrder(input: {
    order_no: string;
    reason: string;
    operator_id: number;
    /** 已废弃：作废不再走授权，真库与此处都忽略，只为兼容旧调用方留在签名里 */
    authorized_by?: number;
  }): Promise<WeighOrder | null> {
    await sleep(120);
    const reason = input.reason.trim();
    if ([...reason].length < VOID_REASON_MIN) {
      throw new Error(`作废原因不得少于 ${VOID_REASON_MIN} 个字（迎检要看得懂为什么废）`);
    }
    const o = orderOf(input.order_no);
    if (!o) return null;
    const now = localIso(new Date());
    // 名下结算单要先读：下面把状态改成 voided 之后，"这张单还欠多少钱"就没有出处了
    const bill = settlementOfOrder(o.id);
    o.status = "voided";
    o.voided_at = now;
    o.void_reason = reason;
    o.updated_at = now;
    auditLogs.unshift({
      id: o.id, at: now, actor_id: input.operator_id,
      actor_name: users.find((u) => u.id === input.operator_id)?.display_name ?? "—",
      action: "order.void", entity: "weigh_order", entity_no: o.order_no,
      reason, authorized_by: null, result: "ok",
    });
    // 作废把单据移出汇总，钱的那一半必须同步：结算单置「已撤销」，挂账池与补付入口当场认它。
    // 判据与真库一致——结算单下已经没有活着的单才撤，多单合并的历史数据不会被一张单带崩。
    if (bill && bill.status !== "revoked") {
      const live = bill.orders
        .map((row) => orderById(row.order_id))
        .filter((x): x is WeighOrder => !!x && x.status !== "voided" && x.status !== "rejected" && x.status !== "reversed");
      if (live.length === 0) {
        bill.status = "revoked";
        auditLogs.unshift(
          mkAudit(
            "settle.revoke",
            "settlement",
            bill.settle_no,
            input.operator_id,
            `磅单 ${o.order_no} 作废，同步撤销本结算单（应付 ${(bill.payable_fen / 100).toFixed(2)} 元${
              bill.paid_fen > 0 ? `，已付 ${(bill.paid_fen / 100).toFixed(2)} 元流水原样保留，钱要另行追回` : ""
            }）`,
            now,
          ),
        );
      }
    }
    // 作废同为终态：自动回收该单绑的流转卡回池
    const voidCardNo = o.card_no;
    if (voidCardNo) {
      const rc = cards.find((c) => c.card_no === normCard(voidCardNo) && c.status === "in_use");
      if (rc) {
        rc.status = "in_pool";
        rc.order_no = null;
        auditLogs.unshift(mkAudit("card.release", "card", rc.card_no, null, `作废 ${o.order_no} 自动回收`, now));
      }
    }
    return o;
  },

  /**
   * 物理删除磅单（不可逆，仅站长；与真库 `order_delete.rs` 同口径）。
   * 级联清掉称重轨迹、化验、结算/付款、打印日志与审计以外的一切痕迹，审计里留 before_json 快照。
   */
  async deleteOrder(input: {
    order_no: string;
    reason: string;
    confirm_paid?: boolean;
    operator_id?: number;
  }): Promise<{
    order_no: string;
    paid_amount_fen: number;
    deleted_weigh_records: number;
    deleted_qc_reports: number;
    deleted_settlements: string[];
    deleted_payments: number;
    deleted_print_logs: number;
    deleted_attachments: number;
  } | null> {
    await sleep(120);
    const reason = input.reason.trim();
    const o = orderOf(input.order_no);
    if (!o) return null;
    const bill = settlementOfOrder(o.id);
    const paymentsOfOrder = payments.filter((p) => p.order_id === o.id || (bill && p.settlement_id === bill.id));
    const paid = o.payment_status === "paid" || o.payment_status === "partial" || o.paid_amount_fen > 0 || paymentsOfOrder.length > 0;
    if (paid && !input.confirm_paid) {
      throw new Error(`该磅单已有付款流水（已付 ${(o.paid_amount_fen / 100).toFixed(2)} 元），物理删除会一并抹掉付款记录；请勾选「我已核对付款流水」并填写不少于 12 字的删除原因`);
    }
    const min = paid ? 12 : 6;
    if ([...reason].length < min) {
      throw new Error(`删除原因不得少于 ${min} 个字（物理删除不可逆，迎检要看得懂为什么删）`);
    }
    const now = localIso(new Date());
    const operator = input.operator_id ?? STATION_MASTER_ID;
    auditLogs.unshift({
      id: o.id, at: now, actor_id: operator,
      actor_name: users.find((u) => u.id === operator)?.display_name ?? "站长",
      action: "order.delete", entity: "weigh_order", entity_no: o.order_no,
      reason: `${reason}｜物理删除，原状态 ${o.status}，付款 ${o.payment_status}，已付 ${(o.paid_amount_fen / 100).toFixed(2)} 元`,
      before_json: JSON.stringify({ order: o }),
      authorized_by: null, result: "ok",
    });
    const report = {
      order_no: o.order_no,
      paid_amount_fen: o.paid_amount_fen,
      deleted_weigh_records: 0,
      deleted_qc_reports: 0,
      deleted_settlements: [] as string[],
      deleted_payments: 0,
      deleted_print_logs: 0,
      deleted_attachments: 0,
    };
    const idx = orders.findIndex((x) => x.order_no === o.order_no);
    if (idx >= 0) orders.splice(idx, 1);
    if (o.qc_report_id != null) {
      const qi = qcReports.findIndex((r) => r.id === o.qc_report_id);
      if (qi >= 0) { qcReports.splice(qi, 1); report.deleted_qc_reports = 1; }
    }
    if (bill) {
      if (bill.orders.length <= 1) {
        const si = settlements.findIndex((s) => s.id === bill.id);
        if (si >= 0) { settlements.splice(si, 1); report.deleted_settlements.push(bill.settle_no); }
      } else {
        bill.orders = bill.orders.filter((x) => x.order_id !== o.id);
        bill.order_count = bill.orders.length;
        bill.total_goods_fen = bill.orders.reduce((s, x) => s + x.goods_amount_fen, 0);
        bill.payable_fen = bill.total_goods_fen - bill.total_deduction_fen + bill.total_advance_fen;
      }
    }
    for (const p of paymentsOfOrder) {
      const pi = payments.findIndex((x) => x.pay_no === p.pay_no);
      if (pi >= 0) { payments.splice(pi, 1); report.deleted_payments += 1; }
    }
    for (const pl of printsOf(o.order_no)) {
      const pi = printLogs.findIndex((x) => x.id === pl.id);
      if (pi >= 0) { printLogs.splice(pi, 1); report.deleted_print_logs += 1; }
    }
    if (o.card_no) {
      const rc = cards.find((c) => c.card_no === normCard(o.card_no!) && c.status === "in_use");
      if (rc) { rc.status = "in_pool"; rc.order_no = null; }
    }
    return report;
  },

  /** 补录 / 改派入仓去向：与真库 `order_assign_destination` 同一条归一与留痕口径 */
  async assignOrderDestination(input: { order_no: string; warehouse_id: number | null; slot_id: number | null; operator_id: number }): Promise<WeighOrder | null> {
    await sleep(120);
    const o = orderOf(input.order_no);
    if (!o) return null;
    if (o.status === "voided" || o.status === "rejected") {
      throw new Error(`本单${o.status === "voided" ? "已作废" : "拒收退粮"}，不再登记入仓去向`);
    }
    const before = [o.warehouse_name, o.slot_label].filter(Boolean).join(" / ") || "未指定";
    // 只选了货位 ⇒ 反查补上仓房，不给库里留"有货位没仓房"的半截去向
    const slot = ALL_SLOTS.find((s) => s.id === input.slot_id) ?? null;
    const wh = warehouses.find((w) => w.id === input.warehouse_id) ?? slot?.warehouse ?? null;
    o.warehouse_id = wh?.id ?? null;
    o.warehouse_name = wh?.name ?? null;
    o.slot_id = slot?.id ?? null;
    o.slot_label = slot?.label ?? null;
    // 去向署名即三环节里的保管员；清空去向时一并抹掉，别留一个查不到指向的签名
    o.keeper_id = wh || slot ? input.operator_id : null;
    const now = localIso(new Date());
    o.updated_at = now;
    auditLogs.unshift({
      id: o.id, at: now, actor_id: input.operator_id,
      actor_name: users.find((u) => u.id === input.operator_id)?.display_name ?? "—",
      action: "order.destination", entity: "weigh_order", entity_no: o.order_no,
      reason: `${before} → ${[o.warehouse_name, o.slot_label].filter(Boolean).join(" / ") || "未指定"}`,
      authorized_by: null, result: "ok",
    });
    return o;
  },

  /** 登记付款：已结算单转 paid */
  async recordPayment(input: { settle_no: string; amount_fen: number; method: PaymentMethod; operator_id: number; trade_no?: string | null; account?: string | null; confirm_terminated?: boolean; expected_account_tail?: string | null; remark?: string | null; payee_account_id?: number | null; payer_account_id?: number | null; target: { original_choice: string; party_id: number; contract_id: number | null; reason?: string } }): Promise<Settlement | null> {
    await sleep(120);
    const s = settlements.find((x) => x.settle_no === input.settle_no);
    if (!s) return null;
    if (input.amount_fen <= 0) throw new Error("本次付款金额必须大于 0");
    const unpaidNow = Math.max(0, s.payable_fen - s.paid_fen);
    if (input.amount_fen > unpaidNow) throw new Error(`结算单 ${s.settle_no}：本次付款超出未付余额`);
    if (input.method !== "cash" && !input.trade_no?.trim()) throw new Error("非现金付款请填交易流水号");
    const payer = mockResolvePayer(input.method, input.payer_account_id);
    const target = input.target;
    const original = s.payee_choice ?? "unset";
    const toOrg = target.party_id !== s.party_id;
    const current = disEffective(s.party_id, disToday());
    const stale = "收款方或签约依据已变更，请刷新结算单后重新确认";
    if (original !== target.original_choice ||
        (original === "org" && (s.payee_party_id !== target.party_id || (s.contract_id ?? null) !== target.contract_id)) ||
        ((original === "unset" || (original === "self" && toOrg)) && (s.paid_fen > 0 || s.agency_method_code ||
          (toOrg && (current?.id !== target.contract_id || current?.org_party_id !== target.party_id))))) throw new Error(stale);
    const payeePartyId = target.party_id;
    const receiver = payeeFields(payeePartyId, input.method, input.payee_account_id);
    const payeePurpose = toOrg ? "agency" : "self";
    let payeeAccount = input.account?.trim() || null;
    if (toOrg) {
      const org = disParty(payeePartyId);
      if (!org || org.status !== "active" || !disOrgs.some((o) => o.party_id === payeePartyId && o.status === "active")) throw new Error("代发组织不可用");
      payeeAccount = input.method === "cash" ? null : org.bank_account?.trim() || null;
      if (input.method !== "cash" && !payeeAccount && !receiver.payee_account_id) throw new Error("组织档案缺少收款账户");
      if (input.expected_account_tail && (receiver.payee_account_tail ?? payeeAccount?.slice(-4)) !== input.expected_account_tail) throw new Error("组织账户已变更，请重新确认");
      if ((!target.contract_id || current?.id !== target.contract_id) && !input.confirm_terminated) throw new Error("请复核原签约依据");
      if (original !== "org") s.payee_name = org.name;
    }
    s.payee_choice = toOrg ? "org" : "self";
    s.payee_party_id = payeePartyId;
    s.contract_id = target.contract_id;
    const now = localIso(new Date());
    s.paid_fen += input.amount_fen;
    s.payment_status = s.paid_fen >= s.payable_fen ? "paid" : "partial";
    s.main_method = input.method;
    s.signed_by_party = 1;
    payments.push({
      id: payments.length + 1,
      pay_no: `FK${station.code}${s.business_date.replace(/-/g, "")}${String(payments.length + 1).padStart(6, "0")}`,
      settlement_id: s.id,
      settle_no: s.settle_no,
      order_id: null,
      order_no: null,
      party_id: s.party_id,
      party_name: s.party_name,
      amount_fen: input.amount_fen,
      method: input.method,
      trade_no: input.trade_no ?? null,
      payee_name: s.payee_name,
      account: receiver.payee_account_id ? null : payeeAccount,
      payee_party_id: payeePartyId,
      payee_purpose: payeePurpose,
      ...payerFields(payer), ...receiver,
      paid_at: now,
      operator_id: input.operator_id,
      voucher_no: null,
      reversed: 0,
      remark: input.remark?.trim() || null,
    });
    for (const row of s.orders) {
      const o = orderById(row.order_id);
      if (!o) continue;
      o.paid_amount_fen = s.paid_fen / s.order_count;
      o.payment_status = s.payment_status;
      o.payment_method = input.method;
      if (s.payment_status === "paid") o.paid_at = now;
    }
    return s;
  },

  /**
   * 批量付款（多张结算单汇总核销，共享一个 HZ 汇总付款单号；允许跨售粮人，前端弹确认）。
   * 与真库同一套闸门：查无此单 / 已撤销 / 超额 / 重复单号，整批拒绝
   * （真库靠事务回滚，这里压根不落任何行）；金额按票当场复核，防止陈旧余额重复付。
   */
  async payBatch(input: BatchPayInput): Promise<BatchPayResult> {
    await sleep(120);
    if (input.lines.length === 0) throw new Error("请至少勾选一张要付款的结算单");
    const seen = new Set<string>();
    const tickets: Settlement[] = [];
    for (const line of input.lines) {
      if (seen.has(line.settle_no)) throw new Error(`结算单 ${line.settle_no} 在清单里出现了两次，请检查勾选`);
      seen.add(line.settle_no);
      const s = settlements.find((x) => x.settle_no === line.settle_no);
      if (!s) throw new Error(`结算单 ${line.settle_no} 查无此单，请刷新后重新勾选`);
      if (s.status === "revoked") throw new Error(`结算单 ${s.settle_no} 已撤销，不能再登记付款`);
      const unpaid = Math.max(0, s.payable_fen - s.paid_fen);
      if (line.amount_fen <= 0) throw new Error(`结算单 ${s.settle_no} 的本次付款金额必须大于 0`);
      if (line.amount_fen > unpaid) throw new Error(`结算单 ${s.settle_no}：本次付款 ${(line.amount_fen / 100).toFixed(2)} 元超出未付余额 ${(unpaid / 100).toFixed(2)} 元`);
      tickets.push(s);
    }
    const receivers = new Map(tickets.map(s => [s.id, payeeFields(s.party_id, input.method, input.payee_account_id)]));
    const batchPayer = mockResolvePayer(input.method, input.payer_account_id);
    const nowD = new Date();
    const ym = `${nowD.getFullYear()}${String(nowD.getMonth() + 1).padStart(2, "0")}`;
    // 与真库同口径：业务单号纯数字（0026 退役字母前缀），汇总号走 HZ 独立计数器
    const batchNo = `${station.code}${ym}${String(payments.length + 1).padStart(6, "0")}`;
    const now = localIso(nowD);
    let total = 0;
    for (const line of input.lines) {
      const s = tickets.find((x) => x.settle_no === line.settle_no)!;
      total += line.amount_fen;
      s.paid_fen += line.amount_fen;
      s.payment_status = s.paid_fen >= s.payable_fen ? "paid" : "partial";
      s.main_method = input.method;
      payments.push({
        id: payments.length + 1,
        pay_no: `FK${station.code}${s.business_date.replace(/-/g, "")}${String(payments.length + 1).padStart(6, "0")}`,
        settlement_id: s.id,
        settle_no: s.settle_no,
        order_id: null,
        order_no: null,
        party_id: s.party_id,
        party_name: s.party_name,
        amount_fen: line.amount_fen,
        method: input.method,
        trade_no: input.trade_no ?? null,
        payee_name: s.payee_name,
        ...payerFields(batchPayer), ...receivers.get(s.id),
        paid_at: now,
        operator_id: input.operator_id ?? 0,
        voucher_no: null,
        reversed: 0,
        remark: null,
      });
      for (const row of s.orders) {
        const o = orderById(row.order_id);
        if (!o) continue;
        o.paid_amount_fen = s.paid_fen / s.order_count;
        o.payment_status = s.payment_status;
        o.payment_method = input.method;
        if (s.payment_status === "paid") o.paid_at = now;
      }
    }
    return { batch_no: batchNo, total_fen: total, settlements: tickets };
  },

  /** 全局检索（Ctrl+K）：单号 / 姓名 / 证号后 4 位 / 车牌 */
  async search(kw: string) {
    await sleep(60);
    const k = kw.trim().toLowerCase();
    if (!k) return { orders: [] as OrderRow[], parties: [] as Party[], settlements: [] as Settlement[] };
    return {
      orders: orders.filter((o) => `${o.order_no} ${o.party_name} ${o.id_card_no.slice(-4)} ${o.vehicle_no ?? ""}`.toLowerCase().includes(k)).slice(0, 8).map(toRow),
      parties: parties.filter((p) => `${p.name} ${p.id_card_no} ${p.phone}`.toLowerCase().includes(k)).slice(0, 6),
      settlements: settlements.filter((s) => `${s.settle_no} ${s.party_name}`.toLowerCase().includes(k)).slice(0, 6),
    };
  },

  /** 打印留痕：真实实现走三通道，这里只记一条日志 */
  async logPrint(input: { doc_type: PrintLog["doc_type"]; doc_no: string; paper: PaperKind; printer_name: string; channel: PrintChannel; is_reprint: boolean; operator_id: number }): Promise<void> {
    await sleep(200);
    const now = localIso(new Date());
    printLogs.push({
      id: printLogs.length + 1,
      doc_type: input.doc_type,
      doc_no: input.doc_no,
      copies: 3,
      paper: input.paper,
      printer_name: input.printer_name,
      channel: input.channel,
      is_reprint: input.is_reprint ? 1 : 0,
      authorized_by: input.is_reprint ? users.find((u) => u.role === "station_master")!.id : null,
      result: "success",
      error_msg: null,
      printed_at: now,
      operator_id: input.operator_id,
    });
  },

  async settlementOf(no: string): Promise<{ settlement: Settlement; orders: OrderRow[]; payments: PaymentRecord[] } | null> {
    await sleep();
    const s = settlements.find((x) => x.settle_no === no);
    if (!s) return null;
    const rows = s.orders
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .map((row) => orderById(row.order_id))
      .filter((o): o is WeighOrder => o != null)
      .map(toRow);
    return { settlement: s, orders: rows, payments: payments.filter((p) => p.settlement_id === s.id) };
  },

  async settlementOfOrderNo(no: string): Promise<Settlement | null> {
    await sleep(0);
    const o = orderOf(no);
    return o ? settlementOfOrder(o.id) : null;
  },

  /* ------------------------------------------------------------ 流转卡（06 篇） */
  async cardPoolList(input: { status?: CardStatus | "all" | ""; keyword?: string } = {}): Promise<CardPoolRow[]> {
    await sleep(0);
    const st = input.status && input.status !== "all" ? input.status : null;
    const kw = (input.keyword ?? "").trim().toLowerCase();
    return cards
      .filter((c) => !st || c.status === st)
      .filter((c) => !kw || c.card_no.toLowerCase().includes(kw) || (c.label ?? "").toLowerCase().includes(kw) || (c.order_no ?? "").toLowerCase().includes(kw))
      .slice()
      .sort((a, b) => a.status.localeCompare(b.status) || a.card_no.localeCompare(b.card_no));
  },

  async cardPoolRegister(input: { card_no: string; label?: string | null; remark?: string | null; operator_id: number }): Promise<CardPoolRow> {
    await sleep();
    const card_no = normCard(input.card_no);
    if (!card_no) throw new Error("卡号为空：请先把卡放到读卡器上，或手输贴签编号");
    const now = localIso(new Date());
    let row = cards.find((c) => c.card_no === card_no);
    const label = input.label?.trim() || null;
    const remark = input.remark?.trim() || null;
    if (label) {
      const clash = cards.find((c) => c.label === label && c.card_no !== card_no);
      if (clash) throw new Error(`贴签编号「${label}」已被卡 ${clash.card_no} 使用，请换一个`);
    }
    if (row) {
      // 已在册只补写贴签/备注，不重置占用态
      row.label = label ?? row.label;
      row.remark = remark ?? row.remark;
      auditLogs.unshift(mkAudit("card.register", "card", card_no, input.operator_id, "已在册，补写贴签/备注", now));
    } else {
      row = { card_no, label, status: "in_pool", order_no: null, issued_at: null, issued_by_name: null, remark };
      cards.push(row);
      auditLogs.unshift(mkAudit("card.register", "card", card_no, input.operator_id, "卡池登记入库", now));
    }
    return { ...row };
  },

  async cardPoolRetire(input: { card_no: string; reason: string }): Promise<CardPoolRow> {
    await sleep();
    const card_no = normCard(input.card_no);
    const reason = input.reason.trim();
    if (reason.length < 4) throw new Error("注销原因不得少于 4 个字（丢了/磨损要写清，留痕可查）");
    const row = cards.find((c) => c.card_no === card_no);
    if (!row) throw new Error("该卡未在卡池登记，无需注销");
    if (row.status === "retired") throw new Error("该卡已注销");
    if (row.status === "in_use") throw new Error("该卡仍挂在一张在途单上，请先退卡或走补发换卡再注销");
    row.status = "retired";
    row.remark = reason;
    auditLogs.unshift(mkAudit("card.retire", "card", card_no, null, reason));
    return { ...row };
  },

  async cardPoolRestore(card_no: string): Promise<CardPoolRow> {
    await sleep();
    const cn = normCard(card_no);
    const row = cards.find((c) => c.card_no === cn);
    if (!row) throw new Error("该卡未在卡池登记，无需恢复");
    if (row.status !== "retired") throw new Error("该卡不是注销状态，无需恢复");
    row.status = "in_pool";
    auditLogs.unshift(mkAudit("card.restore", "card", cn, null, "注销卡恢复回池"));
    return { ...row };
  },

  async cardPoolDelete(input: { card_no: string; reason: string }): Promise<void> {
    await sleep();
    const card_no = normCard(input.card_no);
    const reason = input.reason.trim();
    if (reason.length < 4) throw new Error("删除原因不得少于 4 个字（为什么把这整行抹掉要写清，留痕可查）");
    const idx = cards.findIndex((c) => c.card_no === card_no);
    if (idx < 0) throw new Error("该卡未在卡池登记，无需删除");
    if (cards[idx].status === "in_use") throw new Error("该卡仍挂在一张在途单上，请先退卡再删除");
    cards.splice(idx, 1);
    auditLogs.unshift(mkAudit("card.delete", "card", card_no, null, reason));
  },

  async cardIssue(input: { order_no?: string | null; card_no: string }): Promise<CardIssueResult> {
    await sleep();
    const card_no = normCard(input.card_no);
    if (!card_no) throw new Error("没读到卡号：请把卡贴紧读卡器，或检查读卡器是否在线");
    // 目标单：显式给了就验它，没给取最近制单且尚无卡的在途单
    const order: WeighOrder | null = input.order_no?.trim()
      ? orderOf(input.order_no.trim())
      : orders
          .filter((o) => !o.card_no && OPEN_STATUSES.includes(o.status))
          .sort((a, b) => (a.registered_at < b.registered_at ? 1 : -1))[0] ?? null;
    if (!order) throw new Error("没有等待发卡的在途单：请先点「制单」建单");
    if (!OPEN_STATUSES.includes(order.status)) throw new Error(`本单当前为「${order.status}」，已完成的单据请直接去退卡，不再发卡`);
    if (order.card_no) throw new Error(`单 ${order.order_no} 已绑定流转卡，如需换卡请走「补发换卡」`);
    const row = cards.find((c) => c.card_no === card_no);
    if (!row) throw new Error(`卡 ${card_no} 未登记，请到「流转卡」页登记后再发`);
    if (row.status === "retired") throw new Error(`卡 ${card_no} 已注销，不能再发放`);
    if (row.status === "in_use") throw new Error(`卡 ${card_no} 已挂在单 ${row.order_no ?? ""} 上，请先退卡或直接打开那张单`);
    const now = localIso(new Date());
    row.status = "in_use";
    row.order_no = order.order_no;
    row.issued_at = now;
    row.issued_by_name = null;
    order.card_no = card_no;
    order.updated_at = now;
    auditLogs.unshift(mkAudit("card.issue", "card", card_no, null, `发放至 ${order.order_no}`, now));
    return { card: { ...row }, order_no: order.order_no };
  },

  async cardLocate(card_no_raw: string): Promise<CardLocateResult> {
    await sleep(0);
    const card_no = normCard(card_no_raw);
    const row = cards.find((c) => c.card_no === card_no);
    if (!row) return { found: false, status: "unknown", order_no: null, party_name: null, order_status: null };
    const order = row.order_no ? orderOf(row.order_no) : undefined;
    return {
      found: true,
      status: row.status,
      order_no: order?.order_no ?? null,
      party_name: order?.party_name ?? null,
      order_status: order?.status ?? null,
    };
  },

  async cardRelease(input: { card_no?: string | null; order_no?: string | null }): Promise<CardPoolRow | null> {
    await sleep();
    const now = localIso(new Date());
    if (input.card_no?.trim()) {
      const card_no = normCard(input.card_no);
      const row = cards.find((c) => c.card_no === card_no && c.status === "in_use");
      if (!row) throw new Error(`卡 ${card_no} 当前未占用，无需退卡`);
      const held = row.order_no;
      row.status = "in_pool";
      row.order_no = null;
      auditLogs.unshift(mkAudit("card.release", "card", card_no, null, "人工退卡回收", now));
      void held;
      return { ...row };
    }
    if (input.order_no?.trim()) {
      const o = orderOf(input.order_no.trim());
      const card_no = o?.card_no;
      if (!card_no) throw new Error(`单 ${input.order_no} 没有绑定流转卡`);
      const row = cards.find((c) => c.card_no === normCard(card_no));
      if (row) {
        row.status = "in_pool";
        row.order_no = null;
        auditLogs.unshift(mkAudit("card.release", "card", row.card_no, null, `按单 ${o?.order_no} 退卡`, now));
        return { ...row };
      }
    }
    throw new Error("退卡需给出卡号或单号");
  },

  /* ------------------------------------------------------ 粮食出库（02 §M11） */
  async listOutbound(f: OutboundFilters): Promise<OutboundPage> {
    await sleep(0);
    return listOutbound(f);
  },
  async getOutbound(no: string): Promise<OutboundDetail | null> {
    await sleep(0);
    return getOutbound(no);
  },
  async saveOutbound(i: OutboundSaveInput): Promise<OutboundOrder> {
    await sleep(0);
    return saveOutbound(i);
  },
  async completeOutbound(i: OutboundCompleteInput): Promise<OutboundOrder> {
    await sleep(0);
    return completeOutbound(i);
  },
  async voidOutbound(i: OutboundCloseInput): Promise<OutboundOrder> {
    await sleep(0);
    return voidOutbound(i);
  },
  /** 真删草稿（只允许还没上过磅的 draft）：返回被删的单号，查不到为 null */
  async deleteOutbound(i: OutboundCloseInput): Promise<string | null> {
    await sleep(0);
    return deleteOutbound(i);
  },
  async reverseOutbound(i: OutboundCloseInput): Promise<OutboundOrder> {
    await sleep(0);
    return reverseOutbound(i);
  },
  async captureOutbound(i: OutboundCaptureInput): Promise<OutboundOrder> {
    await sleep(0);
    return captureOutbound(i);
  },

  /* ------------------------------------------------------------ 库存账 */
  async stockBalance(): Promise<StockBalanceRow[]> {
    await sleep(0);
    return stockBalance();
  },
  async stockMovements(f: MovementFilters): Promise<MovementPage> {
    await sleep(0);
    return stockMovements(f);
  },

  /* ------------------------------------------------------------ 库存调拨（0061） */
  async stockTransferCreate(i: StockTransferCreateInput): Promise<StockTransferDetail> {
    await sleep(0);
    return createStockTransfer(i);
  },
  async stockTransferList(f: StockTransferFilters): Promise<StockTransferPage> {
    await sleep(0);
    return listStockTransfers(f);
  },
  async stockTransferGet(id: number): Promise<StockTransferDetail | null> {
    await sleep(0);
    return getStockTransfer(id);
  },
  async stockTransferReverse(i: StockTransferReverseInput): Promise<StockTransferDetail> {
    await sleep(0);
    return reverseStockTransfer(i);
  },

  /* ------------------------------------------------ 库存盘点与损耗（0062） */
  async stockSnapshot(warehouseId: number, varietyId: number): Promise<StockSnapshot> {
    await sleep(0);
    return stockSnapshot(warehouseId, varietyId);
  },
  async stockCountCreate(i: StockCountCreateInput): Promise<StockCountDetail> {
    await sleep(0);
    return createStockCount(i);
  },
  async stockCountList(f: StockCountFilters): Promise<StockCountPage> {
    await sleep(0);
    return listStockCounts(f);
  },
  async stockCountGet(id: number): Promise<StockCountDetail | null> {
    await sleep(0);
    return getStockCount(id);
  },
  async stockCountReverse(i: StockCountReverseInput): Promise<StockCountDetail> {
    await sleep(0);
    return reverseStockCount(i);
  },
  async stockLossCreate(i: StockLossCreateInput): Promise<StockLossDetail> {
    await sleep(0);
    return createStockLoss(i);
  },
  async stockLossList(f: StockLossFilters): Promise<StockLossPage> {
    await sleep(0);
    return listStockLosses(f);
  },
  async stockLossGet(id: number): Promise<StockLossDetail | null> {
    await sleep(0);
    return getStockLoss(id);
  },
  async stockLossReverse(i: StockLossReverseInput): Promise<StockLossDetail> {
    await sleep(0);
    return reverseStockLoss(i);
  },

  /* ------------------------------------------------------------ 加工业务（0065） */
  async processingList(f: ProcessingFilters): Promise<ProcessingPage> {
    await sleep(0);
    return listProcessing(f);
  },
  async processingDetail(id: number): Promise<ProcessingDetail | null> {
    await sleep(0);
    return getProcessing(id);
  },
  async processingSave(i: ProcessingSaveInput): Promise<ProcessingDetail> {
    await sleep(0);
    return saveProcessing(i);
  },
  async processingConfirm(i: ProcessingConfirmInput): Promise<ProcessingDetail> {
    await sleep(0);
    return confirmProcessing(i);
  },
  async processingVoid(i: ProcessingVoidInput): Promise<ProcessingDetail> {
    await sleep(0);
    return voidProcessing(i);
  },
  async processingReverse(i: ProcessingReverseInput): Promise<ProcessingDetail> {
    await sleep(0);
    return reverseProcessing(i);
  },

  /* ---------------------------------------------------- 农户签约与粮款代发（03 §9.37/§9.38） */

  async disbursementOrgs(keyword = "", township?: string | null, village?: string | null, status?: string | null, dateFrom?: string | null, dateTo?: string | null): Promise<DisbursementOrg[]> {
    await sleep(120);
    disSeed();
    const kw = keyword.trim().toLowerCase();
    return disOrgs
      .filter((o) => (status === "all" ? true : status ? o.status === status : o.status === "active"))
      .filter((o) => (!township || township === "all" ? true : o.township === township))
      .filter((o) => (!village || village === "all" ? true : o.village === village))
      .map((o) => disOrgRow(o, dateFrom, dateTo))
      .filter((r) => !kw || [r.name, r.code, r.township ?? "", r.village ?? ""].join(" ").toLowerCase().includes(kw))
      .sort((a, b) => (a.township ?? "").localeCompare(b.township ?? "") || (a.village ?? "").localeCompare(b.village ?? "") || a.name.localeCompare(b.name));
  },

  async disbursementOrgGet(partyId: number): Promise<DisbursementOrg | null> {
    await sleep(80);
    disSeed();
    const o = disOrgs.find((x) => x.party_id === partyId);
    return o ? disOrgRow(o) : null;
  },

  async disbursementOrgRegions(): Promise<OrgRegionRow[]> {
    await sleep(60);
    disSeed();
    const map = new Map<string, OrgRegionRow>();
    for (const o of disOrgs) {
      if (!o.township) continue;
      const key = `${o.township}\u0000${o.village ?? ""}`;
      const hit = map.get(key);
      if (hit) hit.org_count += 1;
      else map.set(key, { township: o.township, village: o.village, org_count: 1 });
    }
    return [...map.values()];
  },

  async disbursementOrgOptions(): Promise<OrgOption[]> {
    await sleep(60);
    disSeed();
    return disOrgs
      .filter((o) => o.status === "active" && disParty(o.party_id)?.status === "active")
      .map((o) => {
        const p = disParty(o.party_id)!;
        return { party_id: p.id, name: p.name, township: o.township, village: o.village, account_tail: disAccountTail(p.bank_account), bank_name: p.bank_name ?? null };
      });
  },

  async disbursementOrgContracts(partyId: number, includeTerminated = false): Promise<DisbursementContract[]> {
    await sleep(120);
    disSeed();
    const day = disToday();
    return disContracts
      .filter((c) => c.org_party_id === partyId && (includeTerminated || c.status === "active"))
      .map((c) => ({
        ...c,
        state: disState(c.status, c.effective_date, c.expiry_date, day),
        pending_fen: settlements
          .filter((s) => s.status === "normal" && s.payment_status !== "paid" && s.party_id === c.farmer_party_id && s.payee_choice === "org" && s.payee_party_id === partyId)
          .reduce((a, s) => a + (s.payable_fen - s.paid_fen), 0),
      }))
      .sort((a, b) => Number(a.status !== "active") - Number(b.status !== "active") || b.effective_date.localeCompare(a.effective_date));
  },

  async partyContracts(partyId: number): Promise<DisbursementContract[]> {
    await sleep(80);
    disSeed();
    const day = disToday();
    return disContracts
      .filter((c) => c.farmer_party_id === partyId)
      .map((c) => ({ ...c, state: disState(c.status, c.effective_date, c.expiry_date, day) }))
      .sort((a, b) => b.effective_date.localeCompare(a.effective_date));
  },

  async partyEffectiveContract(partyId: number): Promise<DisbursementContract | null> {
    await sleep(60);
    disSeed();
    return disEffective(partyId, disToday()) ?? null;
  },

  async disbursementOrgPending(partyId: number): Promise<OrgPendingResult> {
    await sleep(120);
    disSeed();
    const day = disToday();
    const org = disOrgRow(disOrgs.find((o) => o.party_id === partyId) ?? { party_id: partyId, township: null, village: null, status: "active", remark: null, created_at: day });
    const toRow = (s: Settlement, designated: boolean): OrgPendingRow => {
      const c = designated ? disContracts.find((x) => x.id === s.contract_id) : disEffective(s.party_id, day);
      const st = c ? disState(c.status, c.effective_date, c.expiry_date, day) : null;
      // 与真库 `build_pending` 同一套档：未生效叫 notstarted，指定了却没签约行的叫 legacy/none
      const basis: OrgPendingRow["basis"] = !designated
        ? "active"
        : s.payee_choice !== "org"
          ? "legacy"
          : st === "active"
            ? "designated"
            : st === "pending"
              ? "notstarted"
              : st === "expired" || st === "terminated"
                ? st
                : c
                  ? "active"
                  : s.contract_id
                    ? "none"
                    : "legacy";
      return {
        settlement_id: s.id,
        settle_no: s.settle_no,
        party_id: s.party_id,
        party_name: s.party_name,
        party_code: disParty(s.party_id)?.code ?? "",
        business_date: s.business_date,
        settled_at: s.settled_at,
        order_count: s.order_count,
        payable_fen: s.payable_fen,
        paid_fen: s.paid_fen,
        unpaid_fen: s.payable_fen - s.paid_fen,
        designated,
        basis,
        legacy: !!s.agency_method_code && s.payee_choice !== "org",
      };
    };
    const open = settlements.filter((s) => s.status === "normal" && s.payment_status !== "paid");
    return {
      org,
      designated: open.filter((s) => s.payee_choice === "org" && s.payee_party_id === partyId).map((s) => toRow(s, true)),
      // 待确认：有约但单上还没定收款方——不计入任何组织的待付（§业务规则 6）
      suggest: open.filter((s) => s.payee_choice === "unset" && disEffective(s.party_id, day)?.org_party_id === partyId).map((s) => toRow(s, false)),
    };
  },

  async disbursementOrgBatches(partyId: number, dateFrom?: string | null, dateTo?: string | null): Promise<OrgPaymentBatch[]> {
    await sleep(120);
    disSeed();
    const rows = payments.filter(
      (r) => r.payee_party_id === partyId && (!dateFrom || r.paid_at.slice(0, 10) >= dateFrom) && (!dateTo || r.paid_at.slice(0, 10) <= dateTo),
    );
    const groups = new Map<string, PaymentRecord[]>();
    for (const r of rows) {
      const key = r.batch_no ?? r.pay_no;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(r);
    }
    return [...groups.values()]
      .map((list) => ({
        batch_no: list[0].batch_no ?? null,
        paid_at: list.map((r) => r.paid_at).sort()[0],
        method: list[0].method,
        method_name: String(list[0].method),
        trade_no: list[0].trade_no ?? null,
        pay_no_first: list.map((r) => r.pay_no).sort()[0],
        total_fen: list.filter((r) => r.reversed === 0).reduce((a, r) => a + r.amount_fen, 0),
        party_count: new Set(list.map((r) => r.party_id)).size,
        settle_count: list.length,
        account_tail: list[0].payee_account_tail ?? disAccountTail(list[0].account),
        reversed: list.some((r) => r.reversed === 1) ? 1 : 0,
      }))
      .sort((a, b) => b.paid_at.localeCompare(a.paid_at));
  },

  async disbursementBreakdown(no: string, isBatch: boolean): Promise<OrgBreakdownRow[]> {
    await sleep(120);
    disSeed();
    return payments
      .filter((r) => (isBatch ? r.batch_no === no : r.batch_no == null && r.pay_no === no))
      .map((r) => {
        const s = settlements.find((x) => x.id === r.settlement_id);
        return {
          pay_no: r.pay_no,
          batch_no: r.batch_no ?? null,
          paid_at: r.paid_at,
          party_id: r.party_id,
          party_name: r.party_name,
          party_code: disParty(r.party_id)?.code ?? "",
          settle_no: r.settle_no ?? "",
          order_no_first: s?.orders[0]?.order_no ?? null,
          amount_fen: r.amount_fen,
          remaining_fen: s ? s.payable_fen - s.paid_fen : 0,
          method: r.method,
          method_name: String(r.method),
          trade_no: r.trade_no ?? null,
          payee_name: r.payee_name,
        };
      });
  },

  /** 存量待核对：旧默认代收码还在、却没有在册签约 */
  async contractReconcilePending(): Promise<ReconcileRow[]> {
    await sleep(120);
    disSeed();
    return parties
      .filter((p) => p.status === "active" && p.default_agency_method_code)
      .filter((p) => !disContracts.some((c) => c.farmer_party_id === p.id && c.status === "active"))
      .map((p) => {
        const open = settlements.filter((s) => s.party_id === p.id && s.status === "normal" && s.payment_status !== "paid");
        return {
          party_id: p.id,
          name: p.name,
          code: p.code,
          org_party_id: 0,
          org_name: "旧代收方式",
          method_code: p.default_agency_method_code ?? "",
          method_name: p.default_agency_method_code ?? "",
          unpaid_fen: open.reduce((a, s) => a + (s.payable_fen - s.paid_fen), 0),
          unpaid_count: open.length,
        };
      });
  },

  async contractReviewUnbacked(): Promise<OrgPendingRow[]> {
    await sleep(120);
    disSeed();
    const day = disToday();
    return settlements
      .filter((s) => s.status === "normal" && s.payment_status !== "paid" && s.payee_choice === "org" && !s.contract_id)
      .map((s) => ({
        settlement_id: s.id,
        settle_no: s.settle_no,
        party_id: s.party_id,
        party_name: s.party_name,
        party_code: disParty(s.party_id)?.code ?? "",
        business_date: s.business_date,
        settled_at: s.settled_at,
        order_count: s.order_count,
        payable_fen: s.payable_fen,
        paid_fen: s.paid_fen,
        unpaid_fen: s.payable_fen - s.paid_fen,
        designated: true,
        basis: disEffective(s.party_id, day) ? ("active" as const) : ("none" as const),
        legacy: !!s.agency_method_code,
      }));
  },

  async disbursementOrgEnable(input: OrgEnableInput): Promise<DisbursementOrg> {
    await sleep(120);
    disSeed();
    const p = disParty(input.party_id);
    if (!p) throw new Error("该档案不存在或已删除，请先刷新");
    if (p.status !== "active") throw new Error(`「${p.name}」已停用，请先在农户单位档案里启用`);
    if (disOrgs.some((o) => o.party_id === input.party_id)) throw new Error(`「${p.name}」已启用代发资格，请直接修改地区或备注`);
    disSeq += 1;
    disOrgs.push({ party_id: p.id, township: input.township?.trim() || null, village: input.village?.trim() || null, status: "active", remark: input.remark?.trim() || null, created_at: disToday() });
    return disOrgRow(disOrgs[disOrgs.length - 1]);
  },

  async disbursementOrgUpdate(input: OrgUpdateInput): Promise<DisbursementOrg> {
    await sleep(120);
    disSeed();
    const o = disOrgs.find((x) => x.party_id === input.party_id);
    if (!o) throw new Error(`「${disParty(input.party_id)?.name ?? "该单位"}」未启用代发资格，请先启用`);
    o.township = input.township?.trim() || null;
    o.village = input.village?.trim() || null;
    o.remark = input.remark?.trim() || null;
    return disOrgRow(o);
  },

  async setDisbursementOrgStatus(input: OrgStatusInput): Promise<DisbursementOrg> {
    await sleep(120);
    disSeed();
    const o = disOrgs.find((x) => x.party_id === input.party_id);
    const name = disParty(input.party_id)?.name ?? "该单位";
    if (!o) throw new Error(`「${name}」未启用代发资格`);
    if (input.status === "disabled") {
      const before = disOrgRow(o);
      const contracts = before.contract_count;
      const open = before.pending_count;
      const fen = before.pending_fen;
      if (contracts + open > 0 && !input.force) {
        throw new Error(`「${name}」还有 ${contracts} 户有效签约、${open} 张未清单据（${(fen / 100).toFixed(2)} 元）。先处理完或改签到其他组织再停用；确需停用请勾选强制停用并填写原因`);
      }
      if (contracts + open > 0 && !(input.reason ?? "").trim()) throw new Error("强制停用必须填写原因");
    }
    o.status = input.status;
    return disOrgRow(o);
  },

  /** 保存签约：重叠即拒（不带 replace 不许覆盖），换签保留旧行并终止 */
  async saveContract(input: ContractSaveInput): Promise<DisbursementContract> {
    await sleep(150);
    disSeed();
    const org = disOrgs.find((o) => o.party_id === input.org_party_id);
    if (!org || org.status !== "active") throw new Error("该单位还没有启用代发资格，请先到「代发组织」启用");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.effective_date)) throw new Error("生效日请按 2026-01-05 这种年月日格式填写");
    const expiry = input.expiry_date?.trim() || null;
    if (expiry && expiry < input.effective_date) throw new Error("到期日不能早于生效日");
    const farmer = disParty(input.farmer_party_id);
    if (!farmer) throw new Error("农户档案不存在或已删除，请先刷新");
    const hi = expiry ?? "9999-12-31";
    const clash = disContracts.filter(
      (c) => c.farmer_party_id === input.farmer_party_id && c.status === "active" && c.effective_date <= hi && (c.expiry_date ?? "9999-12-31") >= input.effective_date,
    );
    if (clash.length && !input.replace) {
      const f = clash[0];
      throw new Error(`「${farmer.name}」在 ${f.effective_date} 至 ${f.expiry_date ?? "长期"} 期间已由「${f.org_name}」代发（${clash.length} 份在册协议）。要换签请勾选「换签」，旧协议会保留并终止`);
    }
    const day = disToday();
    if (input.replace) {
      for (const c of clash) {
        c.status = "terminated";
        c.state = "terminated";
        c.terminated_at = day;
        c.terminate_reason = `换签给「${org.village ?? disParty(org.party_id)?.name ?? ""}」`;
      }
    }
    disContractSeq += 1;
    const row: DisbursementContract = {
      id: disContractSeq,
      farmer_party_id: farmer.id,
      farmer_name: farmer.name,
      farmer_code: farmer.code,
      org_party_id: org.party_id,
      org_name: disParty(org.party_id)?.name ?? "",
      effective_date: input.effective_date,
      expiry_date: expiry,
      agreement_no: input.agreement_no?.trim() || null,
      status: "active",
      state: disState("active", input.effective_date, expiry, day),
      terminated_at: null,
      terminate_reason: null,
      remark: input.remark?.trim() || null,
      created_at: day,
      created_by_name: users[0]?.display_name ?? "站长",
      pending_fen: 0,
    };
    disContracts.push(row);
    return row;
  },

  async terminateContract(input: ContractTerminateInput): Promise<DisbursementContract> {
    await sleep(120);
    disSeed();
    const c = disContracts.find((x) => x.id === input.id);
    if (!c) throw new Error("该签约记录不存在，请刷新");
    if (c.status !== "active") throw new Error("这份协议已经终止，不需要再次解约");
    if (!(input.reason ?? "").trim()) throw new Error("解约必须填写原因，否则事后无从核对");
    c.status = "terminated";
    c.state = "terminated";
    c.terminated_at = disToday();
    c.terminate_reason = input.reason.trim();
    return c;
  },

  async reconcileConfirm(input: ReconcileConfirmInput): Promise<ReconcileResult> {
    await sleep(200);
    disSeed();
    let created = 0;
    const skipped: ReconcileResult["skipped"] = [];
    for (const it of input.items) {
      const f = disParty(it.farmer_party_id);
      if (!f) {
        skipped.push({ farmer_party_id: it.farmer_party_id, farmer_name: "（档案不存在）", reason: "档案不存在或已删除" });
        continue;
      }
      try {
        await api.saveContract({ farmer_party_id: it.farmer_party_id, org_party_id: it.org_party_id, effective_date: it.effective_date, replace: false });
        created += 1;
      } catch (e) {
        skipped.push({ farmer_party_id: it.farmer_party_id, farmer_name: f.name, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    // 确认后把归到该组织的未清单据一起指定上，避免"签了约、旧票还挂着待确认"
    const day = disToday();
    for (const s of settlements) {
      if (s.status !== "normal" || s.payment_status === "paid" || s.payee_choice) continue;
      const c = disEffective(s.party_id, day);
      if (!c) continue;
      s.payee_choice = "org";
      s.payee_party_id = c.org_party_id;
      s.payee_party_name = c.org_name;
      s.contract_id = c.id;
      s.payee_name = c.org_name;
    }
    return { created, skipped, remaining: (await api.contractReconcilePending()).length };
  },

  async designatePayee(input: DesignateInput): Promise<Settlement> {
    await sleep(120);
    disSeed();
    const s = settlements.find((x) => x.settle_no === input.settle_no);
    if (!s) throw new Error(`结算单 ${input.settle_no} 查无此单，请刷新`);
    if (s.status === "revoked") throw new Error("结算单已撤销，不能变更收款方");
    if (s.paid_fen > 0 || s.paid_fen >= s.payable_fen) {
      throw new Error(`结算单 ${input.settle_no} 已付款 ${(s.paid_fen / 100).toFixed(2)} 元（${s.paid_fen >= s.payable_fen ? "已付清" : "部分付款"}），收款主体已锁定。付错主体请走受控冲销后重开单据`);
    }
    const day = disToday();
    if (input.payee_choice === "self") {
      s.payee_choice = "self";
      s.payee_party_id = s.party_id;
      s.payee_party_name = s.party_name;
      s.contract_id = null;
      s.payee_name = s.party_name;
      return s;
    }
    const c = disEffective(s.party_id, day);
    if (!c || (input.org_party_id != null && c.org_party_id !== input.org_party_id)) {
      throw new Error(`「${s.party_name}」今天没有生效中的代发协议，不能指定由该组织收款`);
    }
    s.payee_choice = "org";
    s.payee_party_id = c.org_party_id;
    s.payee_party_name = c.org_name;
    s.contract_id = c.id;
    s.payee_name = c.org_name;
    return s;
  },

  /**
   * 按组织汇总登记已付。整批一视同仁地过同一套校验（§业务规则 5）：
   * 收款主体唯一、明细合计必须等于实付、逐票不超余额、非现金必填流水号；
   * 不过就抛中文短句，**且不写任何一行**（与真库同事务回滚同形）。
   */
  async payOrgBatch(input: OrgPayInput): Promise<BatchPayResult> {
    await sleep(220);
    disSeed();
    if (!input.lines.length) throw new Error("请至少勾选一张要付款的结算单");
    if (new Set(input.lines.map((l) => l.settle_no)).size !== input.lines.length) throw new Error("清单里有重复票号，请检查勾选");
    const sum = input.lines.reduce((a, l) => a + l.amount_fen, 0);
    if (input.total_fen <= 0) throw new Error("本次登记金额必须大于 0");
    if (sum !== input.total_fen) throw new Error(`分户明细合计 ${(sum / 100).toFixed(2)} 元与本次登记金额 ${(input.total_fen / 100).toFixed(2)} 元不一致，请核对后重新提交`);
    if (input.method !== "cash" && !(input.trade_no ?? "").trim()) throw new Error("银行转账等非现金付款必须填交易流水号，代发也不例外");
    const org = disOrgs.find((o) => o.party_id === input.org_party_id);
    if (!org || org.status !== "active") throw new Error(`「${disParty(input.org_party_id)?.name ?? "该组织"}」的代发资格已停用，请到「代发组织」重新启用或改付本人`);
    const orgParty = disParty(input.org_party_id)!;
    const receiver = payeeFields(orgParty.id, input.method, input.payee_account_id);
    if (input.method !== "cash" && !orgParty.bank_account && !receiver.payee_account_id) throw new Error(`「${orgParty.name}」档案里没有登记银行账号，请先补全档案或改用现金登记`);
    const day = disToday();
    // 先整体复核，任一票不过就一行都不写
    const targets: { s: Settlement; fen: number }[] = [];
    for (const line of input.lines) {
      const s = settlements.find((x) => x.settle_no === line.settle_no);
      if (!s) throw new Error(`结算单 ${line.settle_no} 查无此单，请刷新后重新勾选`);
      if (s.status === "revoked") throw new Error(`结算单 ${line.settle_no} 已撤销，不能再登记付款`);
      if (s.payee_choice === "self") throw new Error(`结算单 ${line.settle_no} 已明确「付给本人」，不能夹进付给「${orgParty.name}」的这笔汇款里`);
      if (s.payee_choice === "org" && s.payee_party_id !== input.org_party_id) {
        throw new Error(`结算单 ${line.settle_no} 已指定由「${disParty(s.payee_party_id ?? 0)?.name ?? "其他单位"}」代发，不能与「${orgParty.name}」合并成一次汇款，请分开登记`);
      }
      if (s.payee_choice === "unset") {
        const c = disEffective(s.party_id, day);
        if (!c || c.org_party_id !== input.org_party_id) throw new Error(`结算单 ${line.settle_no}（${s.party_name}）没有指定收款方，且该户今天没有生效中的「${orgParty.name}」协议，请先补签或改选收款方`);
        s.payee_choice = "org";
        s.payee_party_id = c.org_party_id;
        s.payee_party_name = c.org_name;
        s.contract_id = c.id;
        s.payee_name = c.org_name;
      }
      const unpaid = s.payable_fen - s.paid_fen;
      if (line.amount_fen <= 0) throw new Error(`结算单 ${line.settle_no} 的本次付款金额必须大于 0`);
      if (line.amount_fen > unpaid) throw new Error(`结算单 ${line.settle_no}：本次付款 ${(line.amount_fen / 100).toFixed(2)} 元超出未付余额 ${(unpaid / 100).toFixed(2)} 元`);
      targets.push({ s, fen: line.amount_fen });
    }
    const orgPayer = mockResolvePayer(input.method, input.payer_account_id);
    disSeq += 1;
    const batchNo = `HZ${station.code}${day.replace(/-/g, "").slice(0, 6)}${String(disSeq).padStart(6, "0")}`;
    const now = localIso(new Date());
    const changed: Settlement[] = [];
    for (const { s, fen } of targets) {
      s.paid_fen += fen;
      s.payment_status = s.paid_fen >= s.payable_fen ? "paid" : "partial";
      s.main_method = input.method;
      payments.push({
        id: payments.length + 1,
        pay_no: `FK${station.code}${day.replace(/-/g, "").slice(0, 6)}${String(payments.length + 1).padStart(6, "0")}`,
        batch_no: batchNo,
        settlement_id: s.id,
        settle_no: s.settle_no,
        order_id: null,
        order_no: null,
        party_id: s.party_id,
        party_name: s.party_name,
        amount_fen: fen,
        method: input.method,
        trade_no: input.trade_no?.trim() || null,
        payee_name: orgParty.name,
        account: receiver.payee_account_id ? null : orgParty.bank_account ?? null,
        payee_party_id: orgParty.id,
        payee_purpose: "agency",
        ...payerFields(orgPayer), ...receiver,
        paid_at: now,
        operator_id: users[0]?.id ?? 1,
        voucher_no: null,
        reversed: 0,
        remark: input.remark?.trim() || null,
      });
      changed.push(s);
    }
    auditLogs.unshift({
      id: auditLogs.length + 1,
      at: now,
      actor_id: users[0]?.id ?? 1,
      actor_name: users[0]?.display_name ?? "站长",
      action: "pay.org_batch",
      entity: "disbursement_org",
      entity_no: orgParty.name,
      reason: `登记已付「${orgParty.name}」${(input.total_fen / 100).toFixed(2)} 元，代发粮款：${new Set(changed.map((s) => s.party_id)).size} 户 ${changed.length} 张单`,
      authorized_by: null,
      result: "ok",
    });
    return { batch_no: batchNo, total_fen: input.total_fen, settlements: changed };
  },
};

function tzSuffix(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

function localIso(d: Date): string {
  return `${dateKey(d)}T${d.toTimeString().slice(0, 8)}${tzSuffix(d)}`;
}

/**
 * 手机号归一：与真库 `orders.rs::phone_key` 同口径（去空白与 `-`、转大写）。
 * 入库的形状就是比对的形状，`uk_party_phone` 才顶得住 `138-0013-8000` 与 `13800001380` 并存。
 */
function phoneKey(raw: string | null | undefined): string {
  return (raw ?? "").replace(/[\s-]/g, "").toUpperCase();
}

/** 建档/改档去重（02 §F3.1 一人一档、一人一号），报错文案与真库 `party_save` 同口径 */
function assertPartyUnique(idCard: string | null | undefined, phone: string | null | undefined, selfId: number | null): void {
  const idc = (idCard ?? "").trim().toUpperCase();
  if (idc) {
    const dup = parties.find((p) => p.id !== selfId && p.id_card_no.trim().toUpperCase() === idc);
    if (dup) throw new Error(`该身份证号已是档案「${dup.name}」，一人一档，请搜索后编辑原档案`);
  }
  const ph = phoneKey(phone);
  if (ph) {
    const dup = parties.find((p) => p.id !== selfId && phoneKey(p.phone) === ph);
    if (dup) throw new Error(`该手机号已是档案「${dup.name}」的号码，一人一号，请搜索后编辑原档案`);
  }
}

/**
 * 演示头像：102×126，与身份证芯片照同比例，中间一个姓。
 *
 * 只服务浏览器预览（mock 没有文件系统可读）。真库那条 `party_photo` 回的是附件里的真实
 * 字节，界面这一侧完全不区分两者——所以这里的形状必须和 `PartyPhotoImage` 一致。
 */
function demoAvatar(name: string): string {
  const ch = (name.trim().charAt(0) || "农").replace(/[&<>"']/g, "");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="102" height="126" viewBox="0 0 102 126">` +
    `<rect width="102" height="126" fill="#eef2f7"/>` +
    `<circle cx="51" cy="45" r="20" fill="#c3cfdd"/>` +
    `<path d="M13 126c0-23 17-37 38-37s38 14 38 37z" fill="#c3cfdd"/>` +
    `<text x="51" y="119" font-size="30" text-anchor="middle" fill="#5b6b80" font-family="sans-serif">${ch}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * 演示抓拍图：16:9 横向，模拟磅区机位——天空/地面渐变 + 一辆车 + 车牌与时标角标。
 * 只服务浏览器预览（mock 没有文件系统可读）。真库 `capture_photo` 回的是附件里的真实 JPEG 字节，
 * 界面这一侧完全不区分两者，所以形状与 `demoAvatar` 一样进 `PartyPhotoImage.dataUrl`。
 */
function demoCapture(label: string, plate: string, at: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, "");
  const hhmmss = (at.match(/[T ](\d{2}:\d{2}:\d{2})/) ?? [, ""])[1];
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">` +
    `<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="#8aa3bd"/><stop offset="1" stop-color="#c7d3df"/></linearGradient></defs>` +
    `<rect width="480" height="180" fill="url(#sky)"/>` +
    `<rect y="180" width="480" height="90" fill="#6b7280"/>` +
    `<rect x="40" y="150" width="400" height="34" fill="#4b5563"/>` +
    `<rect x="150" y="120" width="180" height="60" rx="6" fill="#374151"/>` +
    `<rect x="170" y="96" width="120" height="34" rx="5" fill="#4b5563"/>` +
    `<circle cx="180" cy="184" r="16" fill="#1f2937"/><circle cx="300" cy="184" r="16" fill="#1f2937"/>` +
    `<rect x="16" y="16" width="150" height="26" rx="4" fill="rgba(0,0,0,.45)"/>` +
    `<text x="26" y="34" font-size="15" fill="#fff" font-family="sans-serif">${esc(label)}</text>` +
    `<rect x="16" y="228" width="220" height="26" rx="4" fill="rgba(0,0,0,.45)"/>` +
    `<text x="26" y="246" font-size="14" fill="#fff" font-family="monospace">${esc(plate || "未登记车牌")} · ${esc(hhmmss)}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** 档案写入的审计留痕，与工作台关键动作共用一张表 */
function auditMaster(
  action: string,
  entity: string,
  entityNo: string | null,
  actorId: number | null,
  reason: string | null = null,
): void {
  auditLogs.unshift({
    id: auditLogs.length + 1,
    at: localIso(new Date()),
    actor_id: actorId ?? 0,
    actor_name: users.find((u) => u.id === actorId)?.display_name ?? "—",
    action,
    entity,
    entity_no: entityNo,
    reason,
    authorized_by: null,
    result: "ok",
  });
}

export type Api = typeof api;
