/** 通用人工费用（fee_*）前端类型，与 src-tauri/src/fees.rs DTO 同源。 */
export type ID = number;
export type FeeCalcUnit = "ton_net" | "ton_settlement" | "trip";
/** 费用流程原子（0073 起费用项目适用流程可多选） */
export type FeeDocKind = "inbound" | "outbound" | "processing";
/** 费用项目适用流程集合：规范化 CSV（成员固定顺序、去重、非空），如 "inbound,outbound" */
export type FeeDocScopeSet = string;
export type FeePayer = "station" | "counterparty";
export type FeeProviderType = "person" | "team" | "company";
export type FeeRateSource = "override" | "provider_rate" | "general_rate" | "item_default";
export type FeeStatus = "recorded" | "exempt" | "voided";
/** 0071 计费口径：weight＝单价×重量；fixed＝一口价（金额＝rate_fen，含项目级元/车次） */
export type FeeCalcMode = "weight" | "fixed";

export const FEE_CALC_UNIT: Record<FeeCalcUnit, string> = {
  ton_net: "元/吨（净重）",
  ton_settlement: "元/吨（结算重）",
  trip: "元/车次",
};
/** 流程原子的固定顺序：CSV 规范化与展示都按它排 */
export const FEE_DOC_KIND_ORDER: FeeDocKind[] = ["inbound", "outbound", "processing"];
export const FEE_DOC_KIND: Record<FeeDocKind, string> = {
  inbound: "入库单",
  outbound: "出库单",
  processing: "加工单",
};
/** 集合成员判定（与 Rust fees.rs::scope_has 同口径） */
export const feeScopeHas = (scope: string, kind: FeeDocKind): boolean => scope.split(",").includes(kind);
/** 勾选集合 → 落库 CSV：固定顺序、去重；空集合返回 ""（保存会被后端拒） */
export const feeScopeCanonical = (kinds: FeeDocKind[]): string => FEE_DOC_KIND_ORDER.filter((k) => kinds.includes(k)).join(",");
/** 台账/列表展示："入库单 + 加工单" */
export const feeScopeLabel = (scope: string): string => FEE_DOC_KIND_ORDER.filter((k) => feeScopeHas(scope, k)).map((k) => FEE_DOC_KIND[k]).join(" + ");
export const FEE_PAYER: Record<FeePayer, string> = {
  station: "粮站承担",
  counterparty: "对方承担（入库从粮款扣 / 出库记客户承担）",
};
export const FEE_PROVIDER_TYPE: Record<FeeProviderType, string> = {
  person: "个人",
  team: "班组",
  company: "公司/车队",
};
export const FEE_RATE_SOURCE: Record<FeeRateSource, string> = {
  override: "本单改价",
  provider_rate: "对象专属价",
  general_rate: "通用价",
  item_default: "项目默认价",
};
export const FEE_STATUS: Record<FeeStatus, string> = {
  recorded: "已登记",
  exempt: "免收",
  voided: "已作废",
};

export interface FeeItem {
  id: ID; station_id: ID; code: string; name: string; doc_scope: FeeDocScopeSet; calc_unit: FeeCalcUnit;
  default_rate_fen: number | null; default_payer: FeePayer;
  required_on_create: 0 | 1; required_on_confirm: 0 | 1; allow_exempt: 0 | 1; enabled: 0 | 1;
  sort_order: number; remark: string | null; created_at: string; updated_at: string;
}
export interface FeeItemFilters { doc_kind?: "inbound" | "outbound" | "processing" | null; enabled?: number | null; }
export interface FeeItemSaveInput {
  id?: ID | null; code: string; name: string; doc_scope: FeeDocScopeSet; calc_unit: FeeCalcUnit;
  default_rate_fen: number | null; default_payer: FeePayer;
  required_on_create: 0 | 1; required_on_confirm: 0 | 1; allow_exempt: 0 | 1; enabled: 0 | 1;
  sort_order: number; remark?: string | null; expected_updated_at?: string | null;
}

export interface FeeProvider {
  id: ID; station_id: ID; code: string; name: string; provider_type: FeeProviderType;
  contact_name: string | null; phone: string | null; enabled: 0 | 1; remark: string | null;
  created_at: string; updated_at: string;
}
export interface FeeProviderFilters { keyword?: string | null; enabled?: number | null; }
export interface FeeProviderSaveInput {
  id?: ID | null; code: string; name: string; provider_type: FeeProviderType;
  contact_name?: string | null; phone?: string | null; enabled: 0 | 1; remark?: string | null;
  expected_updated_at?: string | null;
}

export interface FeeRate {
  id: ID; station_id: ID; fee_item_id: ID; fee_item_name: string; doc_kind: "" | "inbound" | "outbound" | "processing";
  variety_id: ID | null; variety_name: string | null; provider_id: ID | null; provider_name: string | null;
  /** 0072 价格档编码/名称：加工人工费可同项目同维度并存多档，入库/出库为空 */
  tier_code: string; tier_name: string;
  rate_fen: number; weight_basis: "net" | "settlement" | null; enabled: 0 | 1; remark: string | null;
  created_at: string; updated_at: string;
}
export interface FeeRateFilters { fee_item_id?: ID | null; doc_kind?: string | null; variety_id?: ID | null; provider_id?: ID | null; tier_code?: string | null; enabled?: number | null; }
export interface FeeRateSaveInput {
  id?: ID | null; fee_item_id: ID; doc_kind?: "" | "inbound" | "outbound" | "processing"; variety_id?: ID | null;
  provider_id?: ID | null; tier_code?: string | null; tier_name?: string | null;
  rate_fen: number; weight_basis?: "net" | "settlement" | null;
  enabled: 0 | 1; remark?: string | null; expected_updated_at?: string | null;
}

export interface RateDecision {
  rate_fen: number | null; weight_basis: "net" | "settlement" | null; rate_source: FeeRateSource | null;
  rate_id: ID | null; override_reason: string | null; message: string | null; calc_mode: FeeCalcMode;
}
export interface FeeEstimate {
  weight_01kg: number | null;
  weight_state: "awaiting_weigh" | "awaiting_settlement" | "no_rate" | "exempt" | "ready";
  amount_fen: number; deduction_fen: number; message: string | null;
}
export interface FeeRecord {
  id: ID; station_id: ID; doc_kind: "inbound" | "outbound" | "processing"; doc_id: ID; doc_no: string;
  vehicle_no: string | null; business_date: string; status: FeeStatus; fee_item_id: ID;
  fee_item_name: string; is_exempt: 0 | 1; provider_id: ID | null; provider_name: string | null;
  variety_id: ID | null; variety_name: string | null; payer: FeePayer | null;
  /** 0072 价格档快照：加工按档可能产生多条记录，入库/出库恒为空串 */
  rate_key: string;
  calc_mode: FeeCalcMode;
  weight_basis: "net" | "settlement" | null; weight_01kg: number | null; rate_id: ID | null;
  rate_source: FeeRateSource | null; rate_fen: number | null; override_reason: string | null;
  amount_fen: number; deduction_fen: number; operator_id: ID;
  version: number; created_at: string; updated_at: string;
  remark: string | null; paid_fen: number; unpaid_fen: number; payment_status: "unpaid" | "partial" | "paid";
}
export interface FeeItemView { item: FeeItem; record: FeeRecord | null; rate: RateDecision; estimate: FeeEstimate; }
/**
 * 单据详情带出的费用记录摘要（与 `fees.rs::FeeLine` 逐字一致）。
 * 打印模板按「单个费用项目 / 对应工人」取值时读它（`fee:<fee_item_id>:amount|provider`），
 * 与 `fee_detail` 那段中文明细同源，但不靠反解文本。已作废的记录不返回。
 */
export interface FeeDocLine {
  fee_item_id: ID; fee_item_name: string; status: FeeStatus; is_exempt: 0 | 1;
  provider_id: ID | null; provider_name: string | null; payer: FeePayer | null; amount_fen: number;
  /** 0074 加工单同项目多档时标出档名（其它单据恒为空） */
  tier_name?: string | null;
}
/** 0072 加工单按价格档汇总的投料重量（与 `fees.rs::ProcessingFeeGroup` 逐字一致） */
export interface ProcessingFeeGroup {
  fee_item_id: ID; fee_item_name: string; rate_id: ID | null; rate_key: string;
  rate_fen: number | null; weight_basis: "net" | "settlement" | null;
  rate_source: FeeRateSource | null; tier_name: string | null; weight_01kg: number;
}
export const FEE_PAY_STATUS: Record<FeeRecord["payment_status"], string> = { unpaid: "未付款", partial: "部分付款", paid: "已付清" };
export interface FeeDocView {
  doc_kind: "inbound" | "outbound" | "processing"; doc_id: ID; doc_no: string; business_date: string;
  status: string; open: boolean; items: FeeItemView[];
}
export interface FeeDocRef { doc_kind: "inbound" | "outbound" | "processing"; doc_id: ID; }
export interface FeePreviewInput { doc_kind: "inbound" | "outbound" | "processing"; doc_id: ID; weight_01kg?: number | null; settlement_weight_01kg?: number | null; }
export interface FeeCreateAssignment {
  fee_item_id: ID; exempt?: boolean; provider_id?: ID | null;
  /** 加工单随单授权改价（按 fee_record 同式 rate_key）；有值即须改价权限＋override_reason */
  rate_overrides?: { rate_key: string; rate_fen: number }[];
  override_reason?: string | null;
}
export interface FeeAssignInput {
  doc_kind: "inbound" | "outbound" | "processing"; doc_id: ID; fee_item_id: ID; expected_version: number;
  exempt?: boolean; provider_id?: ID | null;
  override_rate_fen?: number | null; override_reason?: string | null; remark?: string | null;
  /** 0071 本单一口价（分）：一车不论重量按此总价；须授权权限＋原因，与 override_rate_fen 二选一；加工单不支持 */
  fixed_amount_fen?: number | null;
  /** 加工单逐条改价指明目标价格档记录（fee_record.rate_key）；入库/出库不用传 */
  rate_key?: string | null;
}

export interface FeeRecordFilters {
  date_from?: string | null; date_to?: string | null; fee_item_id?: ID | null;
  doc_kind?: "inbound" | "outbound" | "processing" | null; provider_id?: ID | null; status?: FeeStatus | null;
  variety_id?: ID | null; payer?: FeePayer | null; unpaid_only?: boolean | null;
  payment_status?: "unpaid" | "partial" | "paid" | null;
  sort?: string | null; page?: number | null; page_size?: number | null;
}
export interface FeeRecordSummary {
  car_count: number; weight_01kg: number; amount_fen: number; deduction_fen: number;
  station_cost_fen: number; paid_fen: number; unpaid_fen: number;
}
export interface FeeRecordPage { rows: FeeRecord[]; total: number; page: number; page_size: number; summary: FeeRecordSummary; }
export interface FeeProviderSummaryRow {
  provider_id: ID; provider_name: string; provider_enabled: boolean; car_count: number;
  weight_01kg: number; amount_fen: number; paid_fen: number; unpaid_fen: number;
}

export interface FeePaymentRow {
  id: ID; station_id: ID; pay_no: string; request_id: string; provider_id: ID; provider_name: string;
  amount_fen: number; method: string; method_name: string; payer_account_id: ID | null;
  payer_account_name: string | null; payer_bank_name: string | null; payer_holder_name: string | null;
  payer_account_tail: string | null; trade_no: string | null; paid_at: string; operator_id: ID;
  operator_name: string; remark: string | null; status: "normal" | "revoked"; revoked_at: string | null;
  revoked_by: ID | null; revoke_reason: string | null; created_at: string; detail_count: number;
}
export interface FeePaymentDetailRow {
  id: ID; payment_id: ID; fee_record_id: ID; doc_no: string; business_date: string;
  vehicle_no: string | null; fee_item_name: string; weight_01kg: number | null; rate_fen: number | null;
  amount_fen: number; paid_fen_before: number; pay_amount_fen: number; balance_after_fen: number;
}
export interface FeePaymentDetailView { payment: FeePaymentRow; details: FeePaymentDetailRow[]; }
export interface FeePaymentSummary { paid_fen: number; today_paid_fen: number; month_paid_fen: number; unpaid_all_fen: number; }
export interface FeePaymentPage { rows: FeePaymentRow[]; total: number; page: number; page_size: number; summary: FeePaymentSummary; }
export interface FeePaymentFilters { date_from?: string | null; date_to?: string | null; provider_id?: ID | null; status?: string | null; page?: number | null; page_size?: number | null; }
export interface FeePayLine {
  record_id: ID; doc_no: string; business_date: string; vehicle_no: string | null; fee_item_name: string;
  weight_01kg: number | null; rate_fen: number | null; amount_fen: number; paid_fen: number;
  unpaid_fen: number; pay_amount_fen: number; balance_after_fen: number;
}
export interface FeePayPreview { provider_id: ID; provider_name: string; amount_fen: number; total_allocated_fen: number; lines: FeePayLine[]; }
export interface FeePayPreviewInput { provider_id: ID; record_ids: ID[]; amount_fen: number; }
export interface FeePayExpectedLine { record_id: ID; expected_unpaid_fen: number; expected_pay_fen: number; }
export interface FeePayInput {
  request_id: string; provider_id: ID; record_ids: ID[]; amount_fen: number; method: string;
  payer_account_id?: ID | null; trade_no?: string | null; remark?: string | null;
  expected_allocations: FeePayExpectedLine[];
}
