/** 浏览器演示模式下的通用费用内存实现（与原生 fee_* 同 DTO 形状；演示数据不落库）。 */
import type {
  FeeAssignInput, FeeCreateAssignment, FeeDocLine, FeeDocRef, FeeDocView, FeeEstimate, FeeItem, FeeItemFilters, FeeItemSaveInput,
  FeePayInput, FeePayPreview, FeePayPreviewInput, FeePaymentDetailView, FeePaymentFilters,
  FeePaymentPage, FeePreviewInput, FeeProvider, FeeProviderFilters, FeeProviderSaveInput,
  FeeProviderSummaryRow, FeeRate, FeeRateFilters, FeeRateSaveInput, FeeRecord, FeeRecordFilters,
  FeeRecordPage,
} from "@/lib/fee-types";
import { feeScopeCanonical, feeScopeHas, FEE_DOC_KIND_ORDER, type FeeDocKind } from "@/lib/fee-types";

const now = () => new Date().toISOString();
let seq = 1;
const items: FeeItem[] = [
  {
    id: seq++, station_id: 1, code: "unload", name: "卸货费", doc_scope: "inbound", calc_unit: "ton_net",
    default_rate_fen: null, default_payer: "station", required_on_create: 0, required_on_confirm: 1,
    allow_exempt: 1, enabled: 1, sort_order: 0, remark: null, created_at: now(), updated_at: now(),
  },
  // 0072 加工人工费种子：与 0072 迁移同口径，价格档可由站长自由增删改
  {
    id: seq++, station_id: 1, code: "processing_labor", name: "加工人工费", doc_scope: "processing", calc_unit: "ton_net",
    default_rate_fen: 1800, default_payer: "station", required_on_create: 0, required_on_confirm: 0,
    allow_exempt: 1, enabled: 1, sort_order: 1, remark: null, created_at: now(), updated_at: now(),
  },
  {
    // 演示用：与加工人工费并列的第二个适用项目，用来验「一张加工单登记多项费用」
    id: seq++, station_id: 1, code: "processing_loading", name: "装车费", doc_scope: "processing", calc_unit: "ton_net",
    default_rate_fen: 300, default_payer: "station", required_on_create: 0, required_on_confirm: 0,
    allow_exempt: 1, enabled: 1, sort_order: 2, remark: null, created_at: now(), updated_at: now(),
  },
];
const providers: FeeProvider[] = [];
const rates: FeeRate[] = [
  {
    id: seq++, station_id: 1, fee_item_id: 2, fee_item_name: "加工人工费", doc_kind: "processing",
    variety_id: null, variety_name: null, provider_id: null, provider_name: null,
    tier_code: "tier_18", tier_name: "18元/吨档", rate_fen: 1800, weight_basis: "net",
    enabled: 1, remark: null, created_at: now(), updated_at: now(),
  },
  {
    id: seq++, station_id: 1, fee_item_id: 2, fee_item_name: "加工人工费", doc_kind: "processing",
    variety_id: null, variety_name: null, provider_id: null, provider_name: null,
    tier_code: "tier_22", tier_name: "22元/吨档", rate_fen: 2200, weight_basis: "net",
    enabled: 1, remark: null, created_at: now(), updated_at: now(),
  },
];
const records: FeeRecord[] = [];
const payments: FeePaymentDetailView[] = [];

const calc = (item: FeeItem, rateFen: number | null, weight: number | null, payer: string, calcMode: "weight" | "fixed"): FeeEstimate => {
  if (rateFen == null) return { weight_01kg: null, weight_state: "no_rate", amount_fen: 0, deduction_fen: 0, message: `未设置「${item.name}」单价，请联系站长` };
  if (item.calc_unit === "trip" || calcMode === "fixed") return { weight_01kg: null, weight_state: "ready", amount_fen: rateFen, deduction_fen: payer === "counterparty" ? rateFen : 0, message: null };
  if (!weight) return { weight_01kg: null, weight_state: item.calc_unit === "ton_settlement" ? "awaiting_settlement" : "awaiting_weigh", amount_fen: 0, deduction_fen: 0, message: "待称重" };
  const amount = Math.floor((weight * rateFen + 5000) / 10000);
  return { weight_01kg: weight, weight_state: "ready", amount_fen: amount, deduction_fen: payer === "counterparty" ? amount : 0, message: null };
};
const resolve = (item: FeeItem, providerId: number | null) => {
  const mode = item.calc_unit === "trip" ? "fixed" as const : "weight" as const;
  const r = rates.find((x) => x.enabled === 1 && x.fee_item_id === item.id && (x.provider_id === providerId || x.provider_id == null)) ?? null;
  if (r) return { rate_fen: r.rate_fen, weight_basis: r.weight_basis ?? (item.calc_unit === "ton_settlement" ? "settlement" as const : "net" as const), rate_source: r.provider_id ? "provider_rate" as const : "general_rate" as const, rate_id: r.id, override_reason: null, message: null, calc_mode: mode };
  if (item.default_rate_fen) return { rate_fen: item.default_rate_fen, weight_basis: item.calc_unit === "ton_settlement" ? "settlement" as const : "net" as const, rate_source: "item_default" as const, rate_id: null, override_reason: null, message: null, calc_mode: mode };
  return { rate_fen: null, weight_basis: null, rate_source: null, rate_id: null, override_reason: null, message: `未设置「${item.name}」单价，请联系站长`, calc_mode: mode };
};
const view = (input: FeePreviewInput): FeeDocView => {
  const list = items.filter((i) => i.enabled === 1 && feeScopeHas(i.doc_scope, input.doc_kind));
  return {
    doc_kind: input.doc_kind, doc_id: input.doc_id, doc_no: `DEMO-${input.doc_id}`, business_date: now().slice(0, 10),
    status: "draft", open: true,
    items: list.map((item) => {
      const rec = records.find((r) => r.doc_kind === input.doc_kind && r.doc_id === input.doc_id && r.fee_item_id === item.id) ?? null;
      const rate = rec?.rate_fen != null ? { rate_fen: rec.rate_fen, weight_basis: rec.weight_basis, rate_source: rec.rate_source, rate_id: rec.rate_id, override_reason: rec.override_reason, message: null, calc_mode: rec.calc_mode } : resolve(item, rec?.provider_id ?? null);
      const est = rec?.status === "exempt" ? { weight_01kg: null, weight_state: "exempt" as const, amount_fen: 0, deduction_fen: 0, message: null }
        : rec?.status === "recorded" && rec.amount_fen > 0
          ? { weight_01kg: rec.weight_01kg, weight_state: "ready" as const, amount_fen: rec.amount_fen, deduction_fen: rec.deduction_fen, message: null }
          : calc(item, rate.rate_fen, input.weight_01kg ?? null, rec?.payer ?? item.default_payer, rate.calc_mode);
      return { item, record: rec, rate, estimate: est };
    }),
  };
};

export const feeMock = {
  async feeItemList(filters: FeeItemFilters = {}): Promise<FeeItem[]> {
    return items.filter((i) => (filters.enabled == null || i.enabled === filters.enabled) && (!filters.doc_kind || feeScopeHas(i.doc_scope, filters.doc_kind)));
  },
  async feeItemSave(input: FeeItemSaveInput): Promise<FeeItem> {
    const kinds = FEE_DOC_KIND_ORDER.filter((k) => feeScopeHas(input.doc_scope, k));
    if (kinds.length === 0) throw new Error("至少勾选一个适用流程（入库单/出库单/加工单）");
    const doc_scope = feeScopeCanonical(kinds as FeeDocKind[]);
    if (input.id != null) {
      const old = items.find((i) => i.id === input.id); if (!old) throw new Error("费用项目不存在");
      Object.assign(old, { ...input, doc_scope, remark: input.remark ?? null, updated_at: now() }); return { ...old };
    }
    const row: FeeItem = { id: seq++, station_id: 1, code: input.code, name: input.name, doc_scope, calc_unit: input.calc_unit, default_rate_fen: input.default_rate_fen, default_payer: input.default_payer, required_on_create: input.required_on_create, required_on_confirm: input.required_on_confirm, allow_exempt: input.allow_exempt, enabled: input.enabled, sort_order: input.sort_order, remark: input.remark ?? null, created_at: now(), updated_at: now() };
    items.push(row); return { ...row };
  },
  async feeProviderList(filters: FeeProviderFilters = {}): Promise<FeeProvider[]> {
    return providers.filter((p) => (filters.enabled == null || p.enabled === filters.enabled) && (!filters.keyword || `${p.code}${p.name}`.includes(filters.keyword)));
  },
  async feeProviderSave(input: FeeProviderSaveInput): Promise<FeeProvider> {
    if (input.id != null) {
      const old = providers.find((p) => p.id === input.id); if (!old) throw new Error("收款对象不存在");
      Object.assign(old, { ...input, contact_name: input.contact_name ?? null, phone: input.phone ?? null, remark: input.remark ?? null, updated_at: now() }); return { ...old };
    }
    const row: FeeProvider = { id: seq++, station_id: 1, code: input.code, name: input.name, provider_type: input.provider_type, contact_name: input.contact_name ?? null, phone: input.phone ?? null, enabled: input.enabled, remark: input.remark ?? null, created_at: now(), updated_at: now() };
    providers.push(row); return { ...row };
  },
  async feeRateList(filters: FeeRateFilters = {}): Promise<FeeRate[]> {
    return rates.filter((r) =>
      (filters.fee_item_id == null || r.fee_item_id === filters.fee_item_id)
      && (filters.enabled == null || r.enabled === filters.enabled)
      && (!filters.doc_kind || r.doc_kind === filters.doc_kind || r.doc_kind === "")
      && (!filters.tier_code || r.tier_code === filters.tier_code),
    );
  },
  async feeRateSave(input: FeeRateSaveInput): Promise<FeeRate> {
    const item = items.find((i) => i.id === input.fee_item_id); if (!item) throw new Error("费用项目不存在");
    const docKind = input.doc_kind ?? "";
    if (docKind !== "" && docKind !== "inbound" && docKind !== "outbound" && docKind !== "processing") throw new Error("单据方向不在值域内");
    const tierCode = (input.tier_code ?? "").trim();
    const tierName = (input.tier_name ?? "").trim();
    if (docKind === "processing" && !tierCode) throw new Error("加工人工费费率必须填写价格档编码");
    if (tierCode && docKind !== "processing") throw new Error("只有加工人工费支持价格档编码");
    const duplicate = rates.find((r) => r.id !== input.id && r.enabled === 1 && r.fee_item_id === item.id && r.doc_kind === docKind && (r.variety_id ?? 0) === (input.variety_id ?? 0) && (r.provider_id ?? 0) === (input.provider_id ?? 0) && r.tier_code === tierCode);
    if (duplicate) throw new Error("相同费用项目、方向、商品、对象与价格档编码的启用规则已存在");
    const row: FeeRate = { id: input.id ?? seq++, station_id: 1, fee_item_id: item.id, fee_item_name: item.name, doc_kind: docKind, variety_id: input.variety_id ?? null, variety_name: null, provider_id: input.provider_id ?? null, provider_name: providers.find((p) => p.id === input.provider_id)?.name ?? null, tier_code: tierCode, tier_name: tierName, rate_fen: input.rate_fen, weight_basis: input.weight_basis ?? null, enabled: input.enabled, remark: input.remark ?? null, created_at: now(), updated_at: now() };
    const i = rates.findIndex((r) => r.id === row.id); if (i >= 0) rates[i] = row; else rates.push(row);
    return { ...row };
  },
  async feeDocGet(input: FeeDocRef): Promise<FeeDocView | null> { return view({ doc_kind: input.doc_kind, doc_id: input.doc_id }); },
  async feeAssign(input: FeeAssignInput): Promise<FeeDocView> {
    const item = items.find((i) => i.id === input.fee_item_id); if (!item) throw new Error("费用项目不存在");
    // 加工单：按「项目×价格档」逐条授权改单价（与 Rust assign 加工分支同闸门）；不支持一口价
    if (input.doc_kind === "processing") {
      if (input.fixed_amount_fen != null) throw new Error("加工人工费按投料净重 × 价格档计价，不支持本单一口价");
      if (input.override_rate_fen == null) return view({ doc_kind: "processing", doc_id: input.doc_id });
      if (input.exempt) throw new Error("免收行不能同时改单价");
      if (!(input.override_rate_fen > 0)) throw new Error("授权改价必须大于 0");
      if (!input.override_reason?.trim()) throw new Error("授权改价必须填写改价原因");
      if (!input.rate_key) throw new Error("加工单改价必须指明价格档记录，请刷新后从台账行内发起");
      const hit = records.find((r) => r.doc_kind === "processing" && r.doc_id === input.doc_id
        && r.fee_item_id === item.id && r.rate_key === input.rate_key && r.status !== "voided");
      if (!hit) throw new Error(`本单没有「${item.name}」该价格档的费用记录，请刷新后重试`);
      if (hit.amount_fen > 0) throw new Error("本单人工费已随完工落定，不能修改；请先红冲加工单");
      Object.assign(hit, { rate_fen: input.override_rate_fen, rate_source: "override" as const, override_reason: input.override_reason.trim(), version: hit.version + 1, updated_at: now() });
      return view({ doc_kind: "processing", doc_id: input.doc_id });
    }
    const old = records.find((r) => r.doc_kind === input.doc_kind && r.doc_id === input.doc_id && r.fee_item_id === item.id);
    const prov = input.exempt ? null : providers.find((p) => p.id === input.provider_id) ?? null;
    if (!input.exempt && !prov) throw new Error("请选择收款对象");
    const rate = input.exempt ? null : resolve(item, prov?.id ?? null);
    const fixed = !input.exempt && input.fixed_amount_fen != null && input.fixed_amount_fen > 0;
    const base: FeeRecord = old ? { ...old } : { id: seq++, station_id: 1, doc_kind: input.doc_kind, doc_id: input.doc_id, doc_no: `DEMO-${input.doc_id}`, vehicle_no: null, business_date: now().slice(0, 10), status: "recorded", fee_item_id: item.id, fee_item_name: item.name, rate_key: "", is_exempt: 0, provider_id: null, provider_name: null, variety_id: null, variety_name: null, payer: null, calc_mode: "weight", weight_basis: null, weight_01kg: null, rate_id: null, rate_source: null, rate_fen: null, override_reason: null, amount_fen: 0, deduction_fen: 0, operator_id: 1, version: 1, created_at: now(), updated_at: now(), remark: null, paid_fen: 0, unpaid_fen: 0, payment_status: "unpaid" };
    Object.assign(base, { status: input.exempt ? "exempt" as const : "recorded" as const, is_exempt: input.exempt ? 1 as const : 0 as const, provider_id: prov?.id ?? null, provider_name: prov?.name ?? null, payer: input.exempt ? null : item.default_payer, calc_mode: fixed ? "fixed" as const : rate?.calc_mode ?? "weight" as const, weight_basis: fixed ? null : rate?.weight_basis ?? null, rate_id: fixed ? null : rate?.rate_id ?? null, rate_source: fixed ? "override" as const : rate?.rate_source ?? null, rate_fen: fixed ? input.fixed_amount_fen! : input.override_rate_fen ?? rate?.rate_fen ?? null, override_reason: fixed || input.override_rate_fen != null ? input.override_reason ?? null : null, remark: input.remark ?? null, version: (old?.version ?? 0) + 1, updated_at: now() });
    if (old) records[records.indexOf(old)] = base; else records.push(base);
    return view({ doc_kind: input.doc_kind, doc_id: input.doc_id });
  },
  async feePreview(input: FeePreviewInput): Promise<FeeDocView> { return view(input); },
  async feeRecordList(filters: FeeRecordFilters = {}): Promise<FeeRecordPage> {
    const payState = (r: FeeRecord): FeeRecord["payment_status"] => r.paid_fen <= 0 ? "unpaid" : r.paid_fen >= r.amount_fen ? "paid" : "partial";
    const rows = records.filter((r) => (filters.fee_item_id == null || r.fee_item_id === filters.fee_item_id) && (filters.provider_id == null || r.provider_id === filters.provider_id) && (filters.doc_kind == null || r.doc_kind === filters.doc_kind) && (filters.status == null || r.status === filters.status)
      && (filters.unpaid_only !== true || (r.status === "recorded" && r.unpaid_fen > 0))
      && (filters.payment_status == null || (r.status === "recorded" && r.amount_fen > 0 && payState(r) === filters.payment_status)));
    return { rows, total: rows.length, page: 1, page_size: 50, summary: { car_count: rows.length, weight_01kg: rows.reduce((s, r) => s + (r.weight_01kg ?? 0), 0), amount_fen: rows.reduce((s, r) => s + r.amount_fen, 0), deduction_fen: rows.reduce((s, r) => s + r.deduction_fen, 0), station_cost_fen: rows.filter((r) => r.payer === "station").reduce((s, r) => s + r.amount_fen, 0), paid_fen: rows.reduce((s, r) => s + r.paid_fen, 0), unpaid_fen: rows.reduce((s, r) => s + r.unpaid_fen, 0) } };
  },
  async feeProviderSummary(_filters: FeeRecordFilters = {}): Promise<FeeProviderSummaryRow[]> { return []; },
  async feePayPreview(input: FeePayPreviewInput): Promise<FeePayPreview> {
    const p = providers.find((x) => x.id === input.provider_id); if (!p) throw new Error("收款对象不存在");
    return { provider_id: p.id, provider_name: p.name, amount_fen: input.amount_fen, total_allocated_fen: 0, lines: [] };
  },
  async feePay(input: FeePayInput): Promise<FeePaymentDetailView> {
    if (!input.expected_allocations.length) throw new Error("请先预览付款分配");
    const p = providers.find((x) => x.id === input.provider_id); if (!p) throw new Error("收款对象不存在");
    const payment = { id: seq++, station_id: 1, pay_no: `FYDEMO${seq}`, request_id: input.request_id, provider_id: p.id, provider_name: p.name, amount_fen: input.amount_fen, method: input.method, method_name: input.method, payer_account_id: input.payer_account_id ?? null, payer_account_name: null, payer_bank_name: null, payer_holder_name: null, payer_account_tail: null, trade_no: input.trade_no ?? null, paid_at: now(), operator_id: 1, operator_name: "演示", remark: input.remark ?? null, status: "normal" as const, revoked_at: null, revoked_by: null, revoke_reason: null, created_at: now(), detail_count: 0 };
    const detail = { payment, details: [] }; payments.push(detail); return detail;
  },
  async feePaymentList(filters: FeePaymentFilters = {}): Promise<FeePaymentPage> {
    const rows = payments.map((x) => x.payment).filter((p) => filters.provider_id == null || p.provider_id === filters.provider_id);
    return { rows, total: rows.length, page: 1, page_size: 50, summary: { paid_fen: rows.reduce((s, p) => s + p.amount_fen, 0), today_paid_fen: 0, month_paid_fen: 0, unpaid_all_fen: 0 } };
  },
  async feePaymentGet(id: number): Promise<FeePaymentDetailView | null> { return payments.find((p) => p.payment.id === id) ?? null; },
  async feePaymentRevoke(id: number, reason: string): Promise<FeePaymentDetailView> {
    const p = payments.find((x) => x.payment.id === id); if (!p) throw new Error("付款单不存在");
    p.payment.status = "revoked"; p.payment.revoke_reason = reason; return p;
  },
};

/**
 * 某张单据的人工费用派生摘要（与 Rust 侧 ORDER_SELECT / OUT_SELECT 的子查询同口径）：
 * total_fen = 已登记费用 amount_fen 之和（未结算行为 0，结算后落定）；
 * detail = 金额落定「项目 金额元（对象·承担方）」/ 未结算「项目（对象·待结算）」按记录 id 拼接。
 * 浏览器演示的进货/销售台账列表与导出都从这里取，避免页面各自再拼一遍。
 */
export function docFeeSummary(doc_kind: "inbound" | "outbound" | "processing", doc_id: number): {
  total_fen: number;
  detail: string;
  lines: FeeDocLine[];
} {
  // 结构化摘要（与 Rust `fees::doc_lines` 同口径）：全部非作废记录，含免收项——模板按项目取值时
  // 免收要能印出「免收」而不是当成没有这一项；合计与明细文本只算已登记且非免收
  const all = records
    .filter((r) => r.doc_kind === doc_kind && r.doc_id === doc_id && r.status !== "voided")
    .sort((a, b) => a.id - b.id);
  const lines: FeeDocLine[] = all.map((r) => ({
    fee_item_id: r.fee_item_id, fee_item_name: r.fee_item_name, status: r.status, is_exempt: r.is_exempt,
    provider_id: r.provider_id, provider_name: r.provider_name, payer: r.payer, amount_fen: r.amount_fen,
    tier_name: r.rate_key.startsWith("r:") ? (rates.find((x) => x.id === Number(r.rate_key.slice(2)))?.tier_name ?? null) : null,
  }));
  const rows = all.filter((r) => r.status === "recorded");
  let total_fen = 0;
  const parts: string[] = [];
  for (const r of rows) {
    if (r.amount_fen > 0) {
      total_fen += r.amount_fen;
      parts.push(`${r.fee_item_name} ${(r.amount_fen / 100).toFixed(2)}元（${r.provider_name?.trim() || "未指定对象"}·${r.payer === "counterparty" ? "对方承担" : "粮站承担"}）`);
    } else {
      parts.push(`${r.fee_item_name}（${r.provider_name?.trim() || "未选对象"}·待结算）`);
    }
  }
  return { total_fen, detail: parts.join("；"), lines };
}

/* ------------------------------------------------------- 0072 加工人工费（多价格档） */

export interface MockProcessingInputForFee {
  warehouse_id: number;
  variety_id: number;
  weight_01kg: number;
  fee_rate_id?: number | null;
}

interface ProcessingFeeGroup {
  fee_item_id: number;
  fee_item_name: string;
  rate_key: string;
  rate_id: number | null;
  rate_fen: number | null;
  tier_name: string | null;
  weight_01kg: number;
}

/** 适用加工单的费用项目（按 sort_order 排，与后端 processing_items 同口径）。 */
function processingItems(): FeeItem[] {
  return items
    .filter((i) => i.enabled === 1 && feeScopeHas(i.doc_scope, "processing"))
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
}

/** 加工口径取价（与后端 fees::resolve_rate 同口径：商品专属 > 通用，加工方向 > 不限，无档编码优先）。 */
function processingResolveRate(item: FeeItem, varietyId: number | null): { rate_fen: number | null; rate_id: number | null; tier_name: string | null } {
  const cands = rates.filter((r) =>
    r.enabled === 1 && r.fee_item_id === item.id &&
    (r.variety_id == null || r.variety_id === varietyId) &&
    (r.doc_kind === "processing" || r.doc_kind === "") &&
    r.provider_id == null);
  const hit = [...cands].sort((a, b) =>
    (a.variety_id == null ? 1 : 0) - (b.variety_id == null ? 1 : 0) ||
    (a.doc_kind === "processing" ? 0 : 1) - (b.doc_kind === "processing" ? 0 : 1) ||
    (a.tier_code === "" ? 0 : 1) - (b.tier_code === "" ? 0 : 1) ||
    a.id - b.id)[0];
  if (hit) return { rate_fen: hit.rate_fen, rate_id: hit.id, tier_name: hit.tier_name || hit.tier_code || null };
  if (item.default_rate_fen) return { rate_fen: item.default_rate_fen, rate_id: null, tier_name: null };
  return { rate_fen: null, rate_id: null, tier_name: null };
}

/** 按「费用项目 × 价格档」汇总投料净重：与后端 fees::processing_fee_groups 同口径。 */
function groupProcessingInputs(inputs: MockProcessingInputForFee[], participants: number[]): ProcessingFeeGroup[] {
  const avail = processingItems();
  const part = avail.filter((i) => participants.includes(i.id));
  const defaultItem = participants.length === 0 ? undefined : part[0];
  const map = new Map<string, ProcessingFeeGroup>();
  const put = (g: ProcessingFeeGroup) => {
    const k = `${g.fee_item_id}|${g.rate_key}`;
    const hit = map.get(k);
    if (hit) { hit.weight_01kg += g.weight_01kg; return; }
    map.set(k, { ...g });
  };
  for (const line of inputs) {
    const explicit = line.fee_rate_id != null
      ? rates.find((r) => r.id === line.fee_rate_id && r.enabled === 1 && (r.doc_kind === "processing" || r.doc_kind === ""))
      : null;
    if (line.fee_rate_id != null && !explicit) throw new Error(`投料行所选价格档 ${line.fee_rate_id} 不存在或已停用`);
    if (explicit) {
      const item = avail.find((i) => i.id === explicit.fee_item_id);
      if (!item) throw new Error("投料行所选价格档不属于可用的加工费用项目");
      if (participants.length > 0 && !participants.includes(item.id)) {
        throw new Error(`投料行的价格档属于费用项目「${item.name}」，但本单没有登记它`);
      }
      put({
        fee_item_id: item.id, fee_item_name: item.name, rate_key: `r:${explicit.id}`,
        rate_id: explicit.id, rate_fen: explicit.rate_fen,
        tier_name: explicit.tier_name || explicit.tier_code || null, weight_01kg: line.weight_01kg,
      });
    } else {
      if (!defaultItem) continue;
      const d = processingResolveRate(defaultItem, line.variety_id ?? null);
      put({
        fee_item_id: defaultItem.id, fee_item_name: defaultItem.name, rate_key: `d:${d.rate_fen ?? 0}`,
        rate_id: d.rate_id, rate_fen: d.rate_fen, tier_name: d.tier_name, weight_01kg: line.weight_01kg,
      });
    }
  }
  // 参与本单却没有任何行归入的项目：按整单投入合计计一次
  const total = inputs.reduce((s, l) => s + (l.weight_01kg ?? 0), 0);
  for (const item of part) {
    if ([...map.values()].some((g) => g.fee_item_id === item.id)) continue;
    const d = processingResolveRate(item, null);
    put({
      fee_item_id: item.id, fee_item_name: item.name, rate_key: `d:${d.rate_fen ?? 0}`,
      rate_id: d.rate_id, rate_fen: d.rate_fen, tier_name: d.tier_name, weight_01kg: total,
    });
  }
  return [...map.values()];
}

/** 草稿保存/改草稿时同步加工费用记录：旧档作废，按当前投料价格档重建；amount_fen 留待完工落定。 */
export function syncProcessingFees(
  doc: { id: number; processing_no: string; business_date: string },
  inputs: MockProcessingInputForFee[],
  assignments?: FeeCreateAssignment[] | null,
): void {
  const old = records.filter((r) => r.doc_kind === "processing" && r.doc_id === doc.id);
  // 与后端 sync_processing_item 同口径：本单已授权改价的「项目×档」快照在重建时原样保留
  const overridden = new Map(old
    .filter((r) => r.status !== "voided" && r.rate_source === "override")
    .map((r) => [`${r.fee_item_id}|${r.rate_key}`, { fen: r.rate_fen, reason: r.override_reason }]));
  for (const r of old) {
    r.status = "voided";
    r.updated_at = now();
  }
  const list = assignments ?? [];
  // 参与本单计费的项目：登记了收款对象或标了免收的
  const part = list.filter((a) => a.exempt === true || a.provider_id != null).map((a) => a.fee_item_id);
  for (const item of processingItems()) {
    const assign = list.find((a) => a.fee_item_id === item.id);
    if (!assign) continue;
    const base = {
      station_id: 1, doc_kind: "processing" as const, doc_id: doc.id, doc_no: doc.processing_no,
      vehicle_no: null, business_date: doc.business_date, fee_item_id: item.id, fee_item_name: item.name,
      calc_mode: "weight" as const, weight_basis: "net" as const, weight_01kg: null,
      operator_id: 1, version: 1, created_at: now(), updated_at: now(),
      remark: null, paid_fen: 0, unpaid_fen: 0, payment_status: "unpaid" as const,
    };
    if (assign.exempt === true) {
      records.push({
        ...base, id: seq++, status: "exempt", rate_key: "", is_exempt: 1,
        provider_id: null, provider_name: null, variety_id: null, variety_name: null, payer: null,
        rate_id: null, rate_source: null, rate_fen: null, override_reason: null,
        amount_fen: 0, deduction_fen: 0,
      });
      continue;
    }
    const prov = providers.find((p) => p.id === assign.provider_id && p.enabled === 1);
    if (!prov) throw new Error("请选择收款对象");
    const groups = groupProcessingInputs(inputs, part).filter((g) => g.fee_item_id === item.id);
    // 本次建单/改草稿随单带下的授权改价（优先于历史保留的覆盖）
    const freshOv = new Map((assign.rate_overrides ?? []).map((o) => [o.rate_key, o.rate_fen]));
    const freshReason = (assign.override_reason ?? "").trim() || null;
    for (const g of groups) {
      const fresh = freshOv.get(g.rate_key);
      const kept = overridden.get(`${item.id}|${g.rate_key}`);
      const ov = fresh != null ? { fen: fresh, reason: freshReason } : kept;
      if (fresh != null && !freshReason) throw new Error("授权改价必须填写改价原因");
      records.push({
        ...base, id: seq++, status: "recorded", rate_key: g.rate_key, is_exempt: 0,
        provider_id: prov.id, provider_name: prov.name, variety_id: null, variety_name: null,
        payer: item.default_payer, weight_01kg: g.weight_01kg,
        rate_id: g.rate_id, rate_source: ov ? "override" : (g.rate_id != null ? "general_rate" : "item_default"),
        rate_fen: ov ? ov.fen : g.rate_fen, override_reason: ov ? ov.reason : null,
        amount_fen: 0, deduction_fen: 0,
      });
    }
  }
}

/** 完工过账：按分组重量 × 档位单价落定金额，已落定的记录跳过（confirm 幂等）。 */
export function finalizeProcessingFees(doc_id: number): void {
  for (const r of records) {
    if (r.doc_kind !== "processing" || r.doc_id !== doc_id || r.status !== "recorded" || r.amount_fen > 0) continue;
    const amount = r.weight_01kg != null && r.rate_fen != null
      ? Math.floor((r.weight_01kg * r.rate_fen + 5000) / 10000)
      : 0;
    r.amount_fen = amount;
    r.deduction_fen = r.payer === "counterparty" ? amount : 0;
    r.updated_at = now();
  }
}

/** 作废加工草稿：同步作废费用记录。 */
export function voidProcessingFees(doc_id: number): void {
  for (const r of records) {
    if (r.doc_kind === "processing" && r.doc_id === doc_id && r.status !== "voided") {
      r.status = "voided";
      r.updated_at = now();
    }
  }
}

export function processingFeeInfo(doc_id: number): { total_fen: number; detail: string; lines: FeeDocLine[] } {
  return docFeeSummary("processing", doc_id);
}

/** 价格档显示名与单价（供加工投料行详情列展示）。 */
export function processingRateInfo(rateId: number | null): { name: string | null; rate_fen: number | null } {
  const r = rateId == null ? null : rates.find((x) => x.id === rateId && x.enabled === 1 && x.doc_kind === "processing");
  return { name: r ? (r.tier_name || r.tier_code || `${(r.rate_fen / 100).toFixed(2)}元/吨档`) : null, rate_fen: r?.rate_fen ?? null };
}
