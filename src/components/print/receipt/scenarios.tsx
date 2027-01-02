/**
 * 场景目录：每种小票「能打印哪些数据」与「怎么取数」都在这里登记。
 *
 * 这是整个自定义模板功能的单一事实来源——
 *  - 编辑器读 `fields` / `tables` 渲染「可选数据」面板（即动态挑选字段）；
 *  - 渲染器读 `resolveField` / `tableRows` 把上下文变成票面文字；
 *  - 预览读 `sampleContext` 给出不依赖接口的样例。
 *
 * 新增一种票据 = 在这里加一个 ScenarioSpec，渲染器与编辑器零改动。
 */
import type { ReactNode } from "react";
import {
  ORDER_STATUS,
  OUTBOUND_STATUS,
  PARTY_TYPE,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
  QC_DECISION,
  TEST_METHOD,
} from "@/lib/constants";
import {
  dateTime,
  density,
  maskIdCard,
  money,
  nowLocalISO,
  percent,
  priceNumber,
  rmbUpper,
  ton,
  toYuanPerKg,
  varietyLabel,
  weight,
} from "@/lib/format";
import { encodeOrderCode, encodeTicketCode } from "@/lib/ticket-code";
import { settlePreview, type SettlePreview } from "@/lib/settle-defaults";
import { customFieldBinding, readCustomFieldBinding } from "@/lib/custom-fields";
import { FEE_FIELD_GROUP, feeBinding, feeFieldLabel, readFeeBinding } from "@/lib/fee-binding";
import type { FeeDocLine, FeeItem } from "@/lib/fee-types";
import { EST_SUFFIX } from "./content";
import type {
  DailyReport,
  LedgerRow,
  OutboundDetail,
  Party,
  CustomField,
  PaymentRecord,
  QcReport,
  Settlement,
  Station,
  WeighOrder,
} from "@/mock/types";
import type { FieldDef, NameResolver, ReceiptContext, ReceiptScenario, ScenarioSpec } from "./types";

/* ----------------------------------------------------------------- 样例数据 */

const SAMPLE_STATION: Station = {
  id: 1,
  code: "BH2026",
  name: "滨河粮食收购站",
  address: "向阳路 18 号",
  phone: "0571-8800 1234",
};

const NAME_MAP: Record<number, string> = {
  1: "张伟（站长）",
  2: "李红（登记）",
  3: "王强（磅员）",
  4: "陈敏（化验）",
  5: "赵磊（出纳）",
};
const sampleNames: NameResolver = (id) => (id == null ? "—" : (NAME_MAP[id] ?? `员工${id}`));

const SAMPLE_ORDER: WeighOrder = {
  id: 1024,
  order_no: "01202609000317",
  business_date: "2026-09-12",
  status: "paid",
  party_id: 88,
  party_name: "周建国",
  party_type: "farmer",
  id_card_no: "330104197203054419",
  variety_id: 1,
  variety_code: "YG",
  variety_category: "主粮",
  variety_name: "晚粳稻",
  grade: "二等",
  warehouse_id: 2,
  warehouse_name: "3 号平房仓",
  slot_id: 5,
  slot_label: "A 区 2 垛",
  vehicle_no: "浙A·8F2K6",
  driver_name: "周建国",
  gross_weight_01kg: 61234,
  tare_weight_01kg: 15820,
  net_weight_01kg: 45414,
  package_deduct_01kg: 0,
  package_count: 0,
  moisture_deduct_01kg: 1816,
  impurity_deduct_01kg: 908,
  other_deduct_01kg: 0,
  deduct_total_01kg: 2724,
  settlement_weight_01kg: 42690,
  price_fen_per_ton: 286000,
  price_list_id: 12,
  price_override_reason: null,
  goods_amount_fen: 12213340,
  deduction_fee_fen: 0,
  // 人工费用（0064 费用引擎）：编辑器样例要把「合计 + 明细」都印出来，不能是「—」
  fee_total_fen: 32000,
  fee_pending_count: 0,
  fee_detail: "卸车费 320.00元（张三·粮站承担）",
  // 单项目 / 工人绑定（`fee:<id>:amount|provider`）的样例取值：id 1 对应迁移里预置的「卸车费」类费用项目
  fee_lines: [
    { fee_item_id: 1, fee_item_name: "卸车费", status: "confirmed", is_exempt: 0, provider_id: 1, provider_name: "张三", payer: "station", amount_fen: 32000 },
  ],
  advance_fee_fen: 0,
  payable_amount_fen: 12213340,
  paid_amount_fen: 12213340,
  payment_status: "paid",
  payment_method: "cash",
  weight_source: "scale",
  tare_override_by: null,
  tare_override_reason: "实测皮重 1582.0kg，较最近历史皮重 1450.0kg 偏差 +9.1%，超出容差 3.00%",
  is_manual_pricing: 0,
  reversed_order_id: null,
  reverse_of_id: null,
  qc_report_id: 551,
  registered_by: 2,
  registered_at: "2026-09-12T08:42:10+08:00",
  gross_at: "2026-09-12T08:40:02+08:00",
  tare_at: "2026-09-12T08:51:33+08:00",
  qc_at: "2026-09-12T08:47:15+08:00",
  settled_at: "2026-09-12T09:02:41+08:00",
  paid_at: "2026-09-12T09:03:05+08:00",
  voided_at: null,
  void_reason: null,
  weigher_id: 3,
  inspector_id: 4,
  keeper_id: null,
  remark: "农户自带编织袋，已当面点清。",
  created_at: "2026-09-12T08:42:10+08:00",
  // 站长自建的两栏磅单字段（字典见下面 SAMPLE_ORDER_FIELDS）：id 11/12，票面预览要看得出 cf: 确实取了磅单值
  custom_fields: [
    { field_id: 11, value_text: "代农收购" },
    { field_id: 12, value_text: "1" },
  ],
};

/** 收购凭证几格印的是售粮人档案真值，样例也走档案形状（与 SAMPLE_ORDER.party_id 同人） */
const SAMPLE_PARTY: Party = {
  id: 88,
  code: "NG0012",
  name: "周建国",
  party_type: "farmer",
  id_card_no: "330104197203054419",
  id_card_verified: 1,
  phone: "13812345678",
  address: "滨河镇三桥村 12 号",
  bank_name: "滨河农商银行三桥支行",
  bank_account: "6230 1234 5678 9012 345",
  credit_limit_fen: 0,
  default_warehouse_id: null,
  default_slot_id: null,
  default_vehicle_no: null,
  last_tare_01kg: 14500,
  remark: null,
  status: "active",
  created_at: "2026-08-01T09:00:00+08:00",
  photo_attachment_id: null,
  // 演示站长自建的两栏（字典见下面 SAMPLE_PARTY_FIELDS）：编辑器里「档案字段」那一组要有东西可选、
  // 票面预览也要看得出绑定确实取了值，而不是永远一条「—」
  custom_fields: [
    { field_id: 1, value_text: "三桥村集体经济" },
    // 库里存的是裸值：单位由字段定义的 `unit` 在出票那一刻补上（写「52 亩」会渲成「52 亩 亩」）
    { field_id: 2, value_text: "52" },
  ],
};

/**
 * 编辑器样例用的字段字典。
 *
 * 只给三条、且刻意带上一个已停用的：站长在「可选数据」面板里要能看出「停用不等于消失」，
 * 而第三条（`是否示范户`）故意不在上面那张档案里填值 —— 预览里那一格印「—」，
 * 这才是现场最常见的真实形状（字段建了、这户还没填）。
 */
const SAMPLE_PARTY_FIELDS: CustomField[] = [
  { id: 1, entity: "party", label: "所属村集体经济组织", data_type: "select", unit: null, dict_values: ["三桥村集体经济", "石桥村集体经济"], scope_values: ["farmer", "large_grower"], required: 0, sort_order: 10, is_active: 1, created_by: null, created_at: "2026-11-20T09:00:00+08:00", description: "本户粮款补贴归口的那个村集体经济组织" },
  { id: 2, entity: "party", label: "种植面积", data_type: "number", unit: "亩", dict_values: [], scope_values: ["farmer", "large_grower"], required: 0, sort_order: 20, is_active: 1, created_by: null, created_at: "2026-11-20T09:00:00+08:00", description: "本户自种加流转的合计面积" },
  // 第三条故意留空说明、且档案里没填值：预览里要看得出「没提示」与「没填」是两件事
  { id: 3, entity: "party", label: "是否示范户", data_type: "bool", unit: null, dict_values: [], scope_values: ["farmer"], required: 0, sort_order: 30, is_active: 1, created_by: null, created_at: "2026-11-20T09:00:00+08:00", description: null },
  { id: 4, entity: "party", label: "旧版粮号", data_type: "text", unit: null, dict_values: [], scope_values: ["farmer"], required: 0, sort_order: 40, is_active: 0, created_by: null, created_at: "2026-11-20T09:00:00+08:00", description: null },
];

/**
 * 磅单自身的自定义字段样例（03 §9.31，本轮接通 `weigh_order`）。
 *
 * 与农户那组同理：带上一个停用项（id 13）证明「停用不等于消失」，id 12 故意在 SAMPLE_ORDER 里填了值
 * （是），id 11 是文本。`scope_values` 一律空数组——磅单本轮没有子集维度。编辑器与预览把这两组合并
 * 进「档案字段」目录，`cf:<id>` 按字段所属 entity 分别去农户/磅单值里取（见 readCustomFieldBinding）。
 */
const SAMPLE_ORDER_FIELDS: CustomField[] = [
  { id: 11, entity: "weigh_order", label: "收购类别", data_type: "text", unit: null, dict_values: [], scope_values: [], required: 0, sort_order: 10, is_active: 1, created_by: null, created_at: "2026-12-01T09:00:00+08:00", description: "本车是代农收购还是自营收购" },
  { id: 12, entity: "weigh_order", label: "是否加急", data_type: "bool", unit: null, dict_values: [], scope_values: [], required: 0, sort_order: 20, is_active: 1, created_by: null, created_at: "2026-12-01T09:00:00+08:00", description: null },
  { id: 13, entity: "weigh_order", label: "旧版磅单号", data_type: "text", unit: null, dict_values: [], scope_values: [], required: 0, sort_order: 30, is_active: 0, created_by: null, created_at: "2026-12-01T09:00:00+08:00", description: null },
];

const SAMPLE_QC: QcReport = {
  id: 551,
  report_no: "01202609000402",
  order_id: 1024,
  order_no: "01202609000317",
  party_name: "周建国",
  sample_no: "YP0120260912000001",
  variety_id: 1,
  grade: "二等",
  decision: "accept",
  reject_reason: null,
  moisture_deduct_01kg: 1816,
  impurity_deduct_01kg: 908,
  test_method: "nir",
  is_recheck: 0,
  first_report_id: null,
  is_effective: 1,
  inspector_id: 4,
  inspected_at: "2026-09-12T08:47:15+08:00",
  retention_no: "LY0120260912000001",
  retention_until: "2027-03-12",
  indicators: [
    { code: "moisture", name: "水分", value_num: 1400, value_text: null, unit: "0.01pct", std_value: 1400, over_std: 0, sort_order: 1 },
    { code: "impurity", name: "杂质", value_num: 100, value_text: null, unit: "0.01pct", std_value: 100, over_std: 0, sort_order: 2 },
    { code: "unsound", name: "不完善粒", value_num: 320, value_text: null, unit: "0.01pct", std_value: 500, over_std: 0, sort_order: 3 },
    { code: "bulk_density", name: "容重", value_num: 760, value_text: null, unit: "gL", std_value: 720, over_std: 0, sort_order: 4 },
    { code: "odor", name: "气味", value_num: null, value_text: "正常无异味", unit: "text", std_value: null, over_std: 0, sort_order: 5 },
  ],
  remark: null,
};

const SAMPLE_SETTLEMENT: Settlement = {
  id: 77,
  settle_no: "01202609000009",
  party_id: 88,
  party_name: "周建国",
  business_date: "2026-09-12",
  period_from: "2026-09-12",
  period_to: "2026-09-12",
  order_count: 2,
  total_net_01kg: 90120,
  total_deduct_01kg: 5240,
  total_settle_01kg: 84880,
  total_goods_fen: 24270120,
  total_deduction_fen: 0,
  total_advance_fen: 0,
  payable_fen: 24270120,
  paid_fen: 24270120,
  payment_status: "paid",
  main_method: "cash",
  payee_name: "周建国",
  // 样例走"付给本人"那一档：编辑器预览里收款方与售粮人同名，代发的差别由站点自己的纸体现
  payee_choice: "self",
  payee_party_id: 88,
  payee_party_name: "周建国",
  contract_id: null,
  signed_by_party: 1,
  status: "normal",
  settled_at: "2026-09-12T17:20:09+08:00",
  settler_id: 5,
  orders: [
    { order_id: 1024, order_no: "01202609000317", goods_amount_fen: 12213340, price_fen_per_ton: 286000, settlement_weight_01kg: 42690, seq: 1 },
    { order_id: 1025, order_no: "01202609000335", goods_amount_fen: 12056780, price_fen_per_ton: 284000, settlement_weight_01kg: 42190, seq: 2 },
  ],
  remark: null,
};

const SAMPLE_PAYMENT: PaymentRecord = {
  id: 905,
  pay_no: "01202609000121",
  settlement_id: 77,
  settle_no: "01202609000009",
  order_id: null,
  order_no: null,
  party_id: 88,
  party_name: "周建国",
  amount_fen: 24270120,
  method: "cash",
  trade_no: null,
  payee_name: "周建国",
  payee_party_id: 88,
  payee_purpose: "self",
  paid_at: "2026-09-12T17:21:33+08:00",
  operator_id: 5,
  voucher_no: "PZ-20260912-121",
  reversed: 0,
  remark: "当日两单合并付清",
};

const SAMPLE_OUTBOUND: OutboundDetail = {
  id: 906,
  order_no: "01202609000003",
  business_date: "2026-09-12",
  kind: "sale",
  status: "done",
  party_id: 61,
  party_name: "宏达面粉厂",
  counterparty_label: null,
  variety_id: 2,
  variety_name: "小麦",
  grade: "二等",
  warehouse_id: 3,
  warehouse_name: "2号平房仓",
  slot_id: 7,
  slot_label: "C01-02",
  vehicle_no: "豫PA2317",
  driver_name: "刘师傅",
  net_weight_01kg: 184000,
  sale_mode: "weight",
  piece_count: null,
  price_fen_per_piece: null,
  piece_weight_01kg: null,
  bag_type_id: null,
  bag_type_name: null,
  weight_source: "scale",
  gross_weight_01kg: 250000,
  tare_weight_01kg: 66000,
  price_fen_per_ton: 268000,
  goods_amount_fen: 4931200,
  fee_total_fen: 15000,
  fee_pending_count: 0,
  fee_detail: "装车费 150.00元（李四·粮站承担）",
  fee_lines: [
    { fee_item_id: 2, fee_item_name: "装车费", status: "confirmed", is_exempt: 0, provider_id: 2, provider_name: "李四", payer: "station", amount_fen: 15000 },
  ],
  payment_status: "unpaid",
  stock_warning: null,
  void_reason: null,
  remark: "凭本单出大门",
  created_at: "2026-09-12T09:12:00+08:00",
  created_by: 2,
  created_name: "李红（登记）",
  completed_at: "2026-09-12T10:41:00+08:00",
  completed_by: 1,
  completed_name: "张伟（站长）",
  updated_at: "2026-09-12T10:41:00+08:00",
  movements: [],
  records: [],
  photos: [],
  prints: [],
};

/** 出库磅单的编辑器样例：带两条称重轨迹，毛检/皮检时间两栏才看得出样子 */
const SAMPLE_VOUCHER_OUTBOUND: OutboundDetail = {
  ...SAMPLE_OUTBOUND,
  records: [
    { id: 1, seq: 1, weigh_type: "gross", weight_01kg: 250000, aligned_weight_01kg: 250000, is_adopted: 1, adopt_reason: null, source: "scale", device_code: "scale1", raw_frame: null, stable: 1, captured_at: "2026-09-12T09:28:00+08:00", operator_id: 3, has_photo: false },
    { id: 2, seq: 2, weigh_type: "tare", weight_01kg: 66000, aligned_weight_01kg: 66000, is_adopted: 1, adopt_reason: null, source: "scale", device_code: "scale1", raw_frame: null, stable: 1, captured_at: "2026-09-12T09:32:00+08:00", operator_id: 3, has_photo: false },
  ],
};

const SAMPLE_LEDGER: LedgerRow[] = [
  {
    seq: 1, business_date: "2026-09-12", order_no: "01202609000317", party_name: "周建国", party_type: "farmer",
    id_card_no: "330104197203054419", party_id: 1, address: "城东村 3 组", variety_name: "晚粳稻", grade: "二等", vehicle_no: "浙A·8F2K6",
    warehouse_name: "3 号平房仓", gross_weight_01kg: 61234, tare_weight_01kg: 15820, net_weight_01kg: 45414,
    deduct_total_01kg: 2724, settlement_weight_01kg: 42690, moisture_001pct: 1400, impurity_001pct: 100,
    price_fen_per_ton: 286000, goods_amount_fen: 12213340, deduction_fee_fen: 0, payable_amount_fen: 12213340,
    paid_amount_fen: 12213340, credit_amount_fen: 0, payment_method: "cash", weight_source: "scale",
    weigher_name: "王强", inspector_name: "陈敏", settled: true,
  },
  {
    seq: 2, business_date: "2026-09-12", order_no: "01202609000335", party_name: "周建国", party_type: "farmer",
    id_card_no: "330104197203054419", party_id: 1, address: "城东村 3 组", variety_name: "晚粳稻", grade: "二等", vehicle_no: "浙A·8F2K6",
    warehouse_name: "3 号平房仓", gross_weight_01kg: 60410, tare_weight_01kg: 15820, net_weight_01kg: 44590,
    deduct_total_01kg: 2510, settlement_weight_01kg: 42190, moisture_001pct: 1410, impurity_001pct: 100,
    price_fen_per_ton: 284000, goods_amount_fen: 12056780, deduction_fee_fen: 0, payable_amount_fen: 12056780,
    paid_amount_fen: 12056780, credit_amount_fen: 0, payment_method: "cash", weight_source: "scale",
    weigher_name: "王强", inspector_name: "陈敏", settled: true,
  },
  {
    seq: 3, business_date: "2026-09-12", order_no: "01202609000340", party_name: "绿源合作社", party_type: "cooperative",
    id_card_no: "91330100MA2XXXXXX4", party_id: 2, address: "工业园 9 号", variety_name: "小麦", grade: "一等", vehicle_no: "浙B·6T9L1",
    warehouse_name: "立筒仓", gross_weight_01kg: 48900, tare_weight_01kg: 17200, net_weight_01kg: 31700,
    deduct_total_01kg: 1200, settlement_weight_01kg: 30500, moisture_001pct: 1250, impurity_001pct: 80,
    price_fen_per_ton: 272000, goods_amount_fen: 8296000, deduction_fee_fen: 0, payable_amount_fen: 8296000,
    paid_amount_fen: 5000000, credit_amount_fen: 3296000, payment_method: "transfer", weight_source: "scale",
    weigher_name: "王强", inspector_name: "陈敏", settled: true,
  },
];

const SAMPLE_DAILY: DailyReport = {
  date: "2026-09-12",
  rows: [
    {
      variety_name: "晚粳稻", variety_code: "YG", orders: 42, parties: 31, gross_01kg: 2560000, tare_01kg: 680000,
      net_01kg: 1880000, deduct_01kg: 112000, settle_01kg: 1768000, goods_fen: 505920000, deduction_fee_fen: 0,
      payable_fen: 505920000, paid_fen: 498200000, credit_fen: 7720000, avg_moisture_001pct: 1380, manual_count: 2, reject_count: 1,
    },
    {
      variety_name: "小麦", variety_code: "XM", orders: 18, parties: 12, gross_01kg: 980000, tare_01kg: 312000,
      net_01kg: 668000, deduct_01kg: 26000, settle_01kg: 642000, goods_fen: 174624000, deduction_fee_fen: 0,
      payable_fen: 174624000, paid_fen: 174624000, credit_fen: 0, avg_moisture_001pct: 1260, manual_count: 0, reject_count: 0,
    },
  ],
  total: {
    orders: 60, parties: 43, net_01kg: 2548000, settle_01kg: 2410000, goods_fen: 680544000, payable_fen: 680544000,
    paid_fen: 672824000, credit_fen: 7720000,
  },
  prevDayNet_01kg: 2390000,
  lastWeekNet_01kg: 2610000,
};

/* ----------------------------------------------------------------- 工具函数 */

function mk(key: string, label: string, group: string, kind: FieldDef["kind"]): FieldDef {
  return { key, label, group, kind };
}

/* ---------------------------------------------- 档案自定义字段（03 §9.31）接入 */

/** 「可选数据」面板里那一组的组名。与站点字段（售粮人 / 车辆 …）分开，站长一眼看得出这是自己加的那批 */
export const CUSTOM_FIELD_GROUP = "档案字段";

/**
 * 哪些场景可以把档案字段目录化。
 *
 * 判据只有一条：**这条打印路径的上下文里带不带 `party`**。磅单的两个人工入口（工作台、
 * 磅单详情）都取过档案、静默直打也沿用同一个 context，所以带得了；结算凭证 / 付款小票 /
 * 质检单这些入口压根没取档案，若把字段列进目录，站长选完打出来就是一排「—」——
 * 屏幕上挑得动、纸上打不出，是最该避免的那类坑。要扩场景先把 `party` / `customFields`
 * 带进那个入口，再往这个数组里加一项，别只改目录。
 */
export const CUSTOM_FIELD_SCENARIOS: ReceiptScenario[] = ["weigh_order"];

/**
 * 把站长字典里的字段折成场景目录的条目，接在 `spec.fields` 后面。
 *
 * 含**已停用**的字段：停用的意思是「建档时别再填」，而这张档案上从前填过的值照旧印得出来
 * （与详情页、导出 CSV 同一条口径）。真从字典里消失（删除）的不在这里，由
 * `render.tsx::kvClusters` 那一侧整行跳过。
 *
 * `kind` 一律给 `text`：这个字段只决定票面那格用不用等宽字体，而档案字段是站长自己建的，
 * 单位、格式都在内容串里写（`{{cf:12}} 亩`），不该替他把数字栏排成重量栏那种千分位。
 */
export function customFieldDefs(dict: readonly CustomField[] | undefined): FieldDef[] {
  if (!dict) return [];
  return dict
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id)
    .map((f) => mk(customFieldBinding(f.id), f.label, CUSTOM_FIELD_GROUP, "text"));
}

/** 这个场景要不要把档案字段并进目录 */
export const customFieldsInScope = (scenario: ReceiptScenario): boolean => CUSTOM_FIELD_SCENARIOS.includes(scenario);

/**
 * 把字典并进某个场景的目录，供编辑器与预览当"这一票能选哪些数据"用。
 *
 * 分组顺序追加一条「档案字段」，且只在字典非空时加——没有自建字段的站点，面板上根本不该
 * 多出这么一组空目录。返回的是新对象，不改 `SCENARIOS` 里那份静态规格（它是模块级共享的，
 * 改了会串到别的场景与别的字典快照上去）。
 */
export function withCustomFields(spec: ScenarioSpec, dict: readonly CustomField[] | undefined): ScenarioSpec {
  const defs = customFieldDefs(dict);
  if (defs.length === 0) return spec;
  return {
    ...spec,
    fields: [...spec.fields, ...defs],
    groups: spec.groups.includes(CUSTOM_FIELD_GROUP) ? spec.groups : [...spec.groups, CUSTOM_FIELD_GROUP],
  };
}

/* ------------------------------------------- 单个费用项目 / 对应工人（0064 费用引擎）接入 */

/**
 * 哪些场景能选「单个费用项目 / 对应工人」字段，以及它们各自属于入库还是出库费用。
 * 与档案字段同一条判据：**这条打印路径的上下文里带不带单据费用明细（`fee_lines`）**。
 * 其余场景（质检单 / 付款小票 / 结算凭证 / 台账 / 日报）压根没有人工费用这回事，不列。
 * 停用的出库码单（`outbound_order`）仍按老票种登记，老模板绑定它时也能取到值。
 */
const FEE_SCENARIO_DOC_KIND: Partial<Record<ReceiptScenario, "inbound" | "outbound">> = {
  weigh_order: "inbound",
  outbound_voucher: "outbound",
  outbound_order: "outbound",
};

/** 这个场景能用的费用项目：按适用单据过滤（`both` 两边都算），顺序照字典的排序 */
export function feeItemsInScope(items: readonly FeeItem[] | undefined, scenario: ReceiptScenario): FeeItem[] {
  const docKind = FEE_SCENARIO_DOC_KIND[scenario];
  if (!docKind || !items) return [];
  return items
    .filter((it) => it.doc_scope === "both" || it.doc_scope === docKind)
    .slice()
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
}

/**
 * 把费用项目字典折成字段目录条目：每个项目两项——本单金额（`fee:<id>:amount`）与
 * 对应工人（`fee:<id>:provider`，即该笔费用的收款对象）。字段名带「人工费用·」前缀，
 * 在单元格里打 `@人工` 就能把全部人工费用字段（含具体项目）一起筛出来。
 *
 * 含停用项目：停用只挡新单登记，历史单据上的费用与已经绑好的模板照旧要印得出来。
 */
export function feeItemDefs(items: readonly FeeItem[] | undefined, scenario: ReceiptScenario): FieldDef[] {
  return feeItemsInScope(items, scenario).flatMap((it) => [
    mk(feeBinding(it.id, "amount"), feeFieldLabel(it.name, "amount"), FEE_FIELD_GROUP, "money"),
    mk(feeBinding(it.id, "provider"), feeFieldLabel(it.name, "provider"), FEE_FIELD_GROUP, "text"),
  ]);
}

/**
 * 把费用项目并进某个场景的目录，供编辑器与预览当"这一票能选哪些数据"用。
 *
 * 与 `withCustomFields` 一样返回新对象，不改模块级共享的 `SCENARIOS`。样例上下文也一并包一层：
 * 编辑器里选中某个具体费用项目时，预览要能看出「这一格印的是它」而不是一排「—」——
 * 按当前字典里的每个项目合成一条已确认的样例记录（金额与默认收款对象都是假数据，仅供看版式）。
 */
export function withFeeItems(spec: ScenarioSpec, items: readonly FeeItem[] | undefined): ScenarioSpec {
  const defs = feeItemDefs(items, spec.id);
  const docKind = FEE_SCENARIO_DOC_KIND[spec.id];
  if (defs.length === 0 || !docKind || !items) return spec;
  const scoped = feeItemsInScope(items, spec.id);
  const sampleLine = (it: FeeItem): FeeDocLine => ({
    fee_item_id: it.id,
    fee_item_name: it.name,
    status: "confirmed",
    is_exempt: 0,
    provider_id: 1,
    provider_name: docKind === "inbound" ? "张三" : "李四",
    payer: it.default_payer,
    amount_fen: docKind === "inbound" ? 32000 : 15000,
  });
  return {
    ...spec,
    fields: [...spec.fields, ...defs],
    groups: spec.groups.includes(FEE_FIELD_GROUP) ? spec.groups : [...spec.groups, FEE_FIELD_GROUP],
    sampleContext: () => {
      const ctx = spec.sampleContext();
      const feeItems = [...items];
      const feeLines = scoped.map(sampleLine);
      return docKind === "inbound"
        ? { ...ctx, feeItems, order: ctx.order ? { ...ctx.order, fee_lines: feeLines } : ctx.order }
        : { ...ctx, feeItems, outbound: ctx.outbound ? { ...ctx.outbound, fee_lines: feeLines } : ctx.outbound };
    },
  };
}

/**
 * 单个费用项目 / 工人的取值，接在带费用上下文的场景 `resolveField` 兜底分支上。
 * 不是 `fee:` 绑定（或字典与记录里都查无此项目）回 null，交回调用方走「—」。
 */
function resolveFeeBinding(key: string, ctx: ReceiptContext): string | null {
  const read = readFeeBinding(key, ctx);
  return read.state === "ok" ? read.text : null;
}

/**
 * 档案字段绑定的取值，接在各场景 `resolveField` 的兜底分支上。
 *
 * 三种情形分开：不是 `cf:` 键（交回调用方继续走「—」）、这个场景压根没带字典（同样给「—」，
 * 但界面上根本不会让人选出这种绑定）、字段还在（给格式化好的值，没填过印「—」）。
 */
function resolveCustomFieldBinding(key: string, ctx: ReceiptContext): string | null {
  const read = readCustomFieldBinding(key, ctx);
  if (read.state === "off") return null;
  // 字段被删了：票上留一行「已删除的档案字段 —」比这一行直接消失更糟，取值给空串，
  // 于是内容模板里的「整串不印」规则（`content.ts::renderContent` 第 3 条）把它自然吃掉
  if (read.state === "deleted") return "";
  return read.text === "" ? "—" : read.text;
}

function indicatorValue(qc: QcReport | null | undefined, code: string): number | null {
  return qc?.indicators.find((i) => i.code === code)?.value_num ?? null;
}

/* ----------------------------------------------------------- 场景 1：过磅单 */

/**
 * 票面「结算前 / 结算后」两种读法：结算后印磅单上落定的值，结算前印预估值并**一律挂上「（预估）」**。
 *
 * 02 §F1.4 允许码单印预估应付，但明写"必须标明是预估"——票是给客户看的，不标清楚就是拿一个
 * 还没算定的数当承诺。后缀挂在**值本身**上而不是靠票面某处的一句说明：说明可以被模板编辑器删掉，
 * 后缀删不掉，客户手里的那张纸永远自证。
 *
 * 判据用 `payable_amount_fen` 是否为 null（结算那一条 UPDATE 会连它一起写），与
 * `settlePreview` 里"磅单还没记＝未结算"读的是同一件事。
 *
 * 单位挪到版式上之后这枚标记仍然留在值里（拼接顺序由 `content.ts::renderContent` 定：单位贴着数字、
 * 标记在最外层）——它是数据状态，不是版式措辞，站长把单位删了它也还在。
 */
function settledOrPreview(o: WeighOrder, qc: QcReport | null | undefined, settled: string, preview: (p: SettlePreview) => string): string {
  if (o.payable_amount_fen != null) return settled;
  const p = settlePreview(o, qc);
  return p == null ? settled : `${preview(p)}${EST_SUFFIX}`;
}

/**
 * 分/吨 → 市斤价的**数值**：元/吨 ÷ 2000。只给收购凭证这类印「市斤价」的票面用。
 * 「元/斤」是单位，写在版式上（`defaults.ts::FIELD_AFFIX`），不在这里补。
 */
function pricePerJin(fenPerTon: number | null | undefined): string {
  if (fenPerTon == null) return "—";
  const yuanPerJin = fenPerTon / 100 / 2000;
  return (Math.round(yuanPerJin * 1000) / 1000).toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 3,
  });
}

const WEIGH_FIELDS: FieldDef[] = [
  mk("party_name", "售粮人", "售粮人", "text"),
  mk("id_card_masked", "身份证号(脱敏)", "售粮人", "text"),
  mk("party_type_label", "身份", "售粮人", "enum"),
  // 收购凭证的卖方电话 / 银行 / 地址印的是售粮人档案真值（磅单不存这几项，由打印入口带 party）
  mk("party_phone", "售粮人电话", "售粮人", "text"),
  mk("party_address", "售粮人地址", "售粮人", "text"),
  mk("bank_name", "银行名称", "售粮人", "text"),
  mk("bank_account", "银行卡号", "售粮人", "text"),
  mk("party_contact", "地址及电话", "售粮人", "text"),
  mk("vehicle_no", "车牌", "车辆", "text"),
  mk("driver_name", "驾驶员", "车辆", "text"),
  mk("variety_name", "商品", "商品等级", "text"),
  // 粮站票样常把「货物类别」与「品名」分两格：类别印商品归类（主粮/杂粮/油料），
  // 品名仍印 variety_name。站里没维护归类时印「—」，站长可把那格改成手写空白。
  // 编码（DG/XM）以前占用这一格，看着像把 id 印上去了，现另立「商品编码」字段。
  mk("goods_type", "货物类别", "商品等级", "text"),
  mk("variety_code", "商品编码", "商品等级", "text"),
  mk("grade", "等级(业务)", "商品等级", "enum"),
  mk("grade_from_qc", "等级(化验)", "商品等级", "enum"),
  mk("moisture_pct", "水分", "商品等级", "percent"),
  mk("impurity_pct", "杂质", "商品等级", "percent"),
  // 收购凭证票面上的化验三项：容重 / 霉变 / 不完善粒都读质检指标，没化验过的指标印「—」
  mk("bulk_density", "容重(g/L)", "商品等级", "text"),
  mk("mold_pct", "霉变", "商品等级", "percent"),
  mk("unsound_pct", "不完善粒", "商品等级", "percent"),
  mk("warehouse", "仓房/货位", "仓储状态", "text"),
  mk("status_label", "状态", "仓储状态", "enum"),
  mk("weight_source_label", "称重方式", "仓储状态", "enum"),
  mk("gross_weight", "毛重", "重量明细", "weight"),
  mk("tare_weight", "皮重", "重量明细", "weight"),
  mk("net_weight", "净重", "重量明细", "weight"),
  mk("package_deduct", "默认扣包", "重量明细", "weight"),
  mk("moisture_deduct", "扣水", "重量明细", "weight"),
  mk("impurity_deduct", "扣杂", "重量明细", "weight"),
  mk("other_deduct", "其他扣", "重量明细", "weight"),
  mk("deduct_total", "扣重合计", "重量明细", "weight"),
  mk("settlement_weight", "结算重量", "重量明细", "weight"),
  mk("settlement_weight_ton", "结算重量(吨)", "重量明细", "ton"),
  // 皮重偏差超容差的醒目提醒：捕获不被拦下，但票面必须印得出来（迎检与事后核对都看这一栏）
  mk("tare_warning", "皮重警示", "重量明细", "text"),
  mk("price_per_kg", "单价(元/公斤)", "金额", "money"),
  mk("price_per_jin", "市斤价(元/斤)", "金额", "money"),
  mk("goods_amount", "粮款", "金额", "money"),
  mk("deduction_fee", "合计扣款", "金额", "money"),
  mk("unload_deduction", "卸货扣款（农户代扣）", "金额", "money"),
  mk("other_deduction", "其他扣款", "金额", "money"),
  mk("advance_fee", "预付款", "金额", "money"),
  mk("payable_amount", "应付", "金额", "money"),
  mk("paid_amount", "已付", "金额", "money"),
  mk("payable_upper", "应付大写", "金额", "text"),
  mk("payment_status_label", "付款状态", "金额", "enum"),
  mk("payment_method_label", "付款方式", "金额", "enum"),
  mk("price_override_reason", "改价原因", "金额", "text"),
  // 人工费用（0064 费用引擎）：票面读磅单 DTO 上已按 fee_record 聚合好的派生字段，与台账列表/导出同口径
  mk("fee_total", "人工费用合计", "人工费用", "money"),
  mk("fee_detail", "人工费用明细", "人工费用", "text"),
  mk("fee_pending_count", "待确认人工费用笔数", "人工费用", "enum"),
  mk("business_date", "业务日期", "时间线", "text"),
  mk("qc_report_no", "检质证号", "时间线", "text"),
  // 「打印时间」是出票那一刻（每次补打都不同），「称重时间」取首磅时刻；
  // 业务日期与制单时间另有一栏，别把这几个词当同一个东西。
  mk("print_at", "打印时间", "时间线", "datetime"),
  mk("print_number", "打印序次", "时间线", "text"),
  mk("weigh_at", "称重时间", "时间线", "datetime"),
  mk("registered_at", "制单时间", "时间线", "datetime"),
  mk("gross_at", "毛重时间", "时间线", "datetime"),
  mk("tare_at", "皮重时间", "时间线", "datetime"),
  mk("qc_at", "化验时间", "时间线", "datetime"),
  mk("settled_at", "结算时间", "时间线", "datetime"),
  mk("paid_at", "付款时间", "时间线", "datetime"),
  mk("weigher", "磅员", "署名", "text"),
  // 结算单样票上有「收款人」，磅单上下文里只有结算后才带 settlement；没结算印「—」
  mk("payee", "收款人", "署名", "text"),
  mk("inspector", "化验员", "署名", "text"),
  mk("registered_by_label", "登记/结算员", "署名", "text"),
  mk("remark", "备注", "署名", "text"),
  // 不是给人读的一栏：码单右下角那个码的内容，结算窗口扫它定位本单（02 §F1.4 先打票后集中结算）。
  // 本版的载荷就是票面那行单号本体，一位前缀都不加——所以这串与票面「单号」逐字相同，
  // 码磨花了照字敲也进得了窗口（字段键仍叫 ticket_code：存量自定义模板按它取值，改名等于让那些票打空码）
  mk("ticket_code", "凭票码载荷（＝单号）", "凭据", "text"),
];

const WEIGH_GROUPS = ["售粮人", "车辆", "商品等级", "仓储状态", "重量明细", "金额", "人工费用", "时间线", "署名", "凭据"];

/* ----------------------------------------------------------- 场景 2：质检单 */

const QC_FIELDS: FieldDef[] = [
  mk("order_no", "对应磅单", "基本信息", "text"),
  mk("party_name", "售粮人", "基本信息", "text"),
  mk("sample_no", "样品号", "基本信息", "text"),
  mk("test_method_label", "检测方法", "基本信息", "enum"),
  mk("grade", "等级", "判定", "enum"),
  mk("decision_label", "判定", "判定", "enum"),
  mk("moisture_deduct", "扣水", "判定", "weight"),
  mk("impurity_deduct", "扣杂", "判定", "weight"),
  mk("reject_reason", "拒收原因", "判定", "text"),
  mk("retention_no", "留样号", "留样", "text"),
  mk("retention_until", "留样至", "留样", "text"),
  mk("is_recheck", "是否复检", "留样", "enum"),
  mk("inspector", "化验员", "署名", "text"),
  mk("weigher", "司磅员确认", "署名", "text"),
];

const QC_TABLES: ScenarioSpec["tables"] = [
  {
    dataset: "indicators",
    label: "质检指标",
    columns: [
      { key: "name", label: "指标", kind: "text" },
      { key: "value", label: "实测", kind: "text" },
      { key: "std", label: "国标基准", kind: "text" },
      { key: "over", label: "比较", kind: "enum" },
      { key: "note", label: "说明", kind: "text" },
    ],
  },
];

/* ------------------------------------------------------- 场景 3：结算凭证 */

const SETTLE_FIELDS: FieldDef[] = [
  mk("seller_name", "售粮人", "基本信息", "text"),
  mk("payee_name", "收款方", "基本信息", "text"),
  mk("period", "覆盖期间", "基本信息", "text"),
  mk("order_count", "磅单数", "基本信息", "enum"),
  mk("status_label", "状态", "基本信息", "enum"),
  // 本版的结算凭证**不打码**（02 §F1.4：磅房作业只认磅单码）。顶栏这里从前是 `settle_code`
  // （凭单二维码载荷），撤它不是嫌它难看：扫结算凭证核销那条入口已经没了，这张纸上的码没有
  // 任何东西会去扫，而它装的又是与磅单同形的纯数字号——留着就是"扫错一张纸、结错一笔钱"的口子。
  // 号照旧要印，而且要明文一行：财务入账、客户回头对账、窗口按号查都靠它。
  mk("settle_no", "结算单号", "基本信息", "text"),
  mk("total_goods", "粮款合计", "金额", "money"),
  mk("total_deduction", "扣款合计", "金额", "money"),
  mk("payable", "应付合计", "金额", "money"),
  mk("paid", "已付合计", "金额", "money"),
  mk("unpaid", "未付合计", "金额", "money"),
  mk("payable_upper", "应付大写", "金额", "text"),
  mk("main_method_label", "付款方式", "金额", "enum"),
  mk("settler", "结算员", "署名", "text"),
  mk("settled_at", "结算时间", "时间线", "datetime"),
];

const SETTLE_TABLES: ScenarioSpec["tables"] = [
  {
    dataset: "orders",
    label: "结算磅单明细",
    columns: [
      { key: "order_no", label: "磅单号", kind: "text" },
      { key: "settlement_weight", label: "结算重量", kind: "weight" },
      { key: "price", label: "单价", kind: "money" },
      { key: "goods_amount", label: "金额", kind: "money" },
    ],
  },
];

/* ------------------------------------------------------- 场景 4：付款小票 */

const PAY_FIELDS: FieldDef[] = [
  mk("pay_no", "付款流水号", "基本信息", "text"),
  mk("paid_at", "付款时间", "基本信息", "datetime"),
  mk("party_name", "售粮人", "基本信息", "text"),
  mk("payee_name", "实际收款方", "基本信息", "text"),
  mk("payee_purpose_label", "收款性质", "基本信息", "enum"),
  mk("method_label", "支付方式", "基本信息", "enum"),
  mk("payee_account_label", "收款账户", "基本信息", "text"),
  mk("payer_account_label", "付款账户", "基本信息", "text"),
  mk("trade_no", "交易流水", "关联", "text"),
  mk("voucher_no", "凭证号", "关联", "text"),
  mk("settle_no", "结算单号", "关联", "text"),
  mk("order_no", "磅单号", "关联", "text"),
  mk("amount", "金额", "金额", "money"),
  mk("amount_upper", "金额大写", "金额", "text"),
  mk("operator", "经手人", "署名", "text"),
  mk("reversed_label", "状态", "署名", "enum"),
];

/* ----------------------------------------------------------- 场景 5：台账 */

const LEDGER_TABLES: ScenarioSpec["tables"] = [
  {
    dataset: "ledgerRows",
    label: "台账明细行",
    columns: [
      { key: "business_date", label: "业务日期", kind: "text" },
      { key: "order_no", label: "磅单号", kind: "text" },
      { key: "party_name", label: "售粮人", kind: "text" },
      { key: "variety_name", label: "商品", kind: "text" },
      { key: "net", label: "净重", kind: "weight" },
      { key: "payable", label: "应付", kind: "money" },
      { key: "paid", label: "已付", kind: "money" },
      { key: "weigher", label: "磅员", kind: "text" },
    ],
  },
];

const LEDGER_FIELDS: FieldDef[] = [
  mk("period", "统计期间", "汇总", "text"),
  mk("row_count", "台账行数", "汇总", "enum"),
  mk("sum_net", "净重合计", "汇总", "weight"),
  mk("sum_settle", "结算重量合计", "汇总", "weight"),
  mk("sum_goods", "粮款合计", "汇总", "money"),
  mk("sum_payable", "应付合计", "汇总", "money"),
  mk("sum_paid", "已付合计", "汇总", "money"),
  mk("sum_credit", "未付合计", "汇总", "money"),
];

/* ----------------------------------------------------------- 场景 6：日报 */

const DAILY_TABLES: ScenarioSpec["tables"] = [
  {
    dataset: "dailyVariety",
    label: "分商品日报",
    columns: [
      { key: "variety_name", label: "商品", kind: "text" },
      { key: "orders", label: "单数", kind: "enum" },
      { key: "net", label: "净重", kind: "weight" },
      { key: "goods", label: "粮款", kind: "money" },
      { key: "payable", label: "应付", kind: "money" },
      { key: "paid", label: "已付", kind: "money" },
      { key: "credit", label: "挂账", kind: "money" },
      { key: "manual", label: "手录", kind: "enum" },
      { key: "reject", label: "拒收", kind: "enum" },
    ],
  },
];

const DAILY_FIELDS: FieldDef[] = [
  mk("date", "业务日期", "汇总", "text"),
  mk("orders", "单数", "汇总", "enum"),
  mk("parties", "售粮人数", "汇总", "enum"),
  mk("net", "净重合计", "汇总", "weight"),
  mk("settle", "结算重量合计", "汇总", "weight"),
  mk("goods", "粮款合计", "汇总", "money"),
  mk("payable", "应付合计", "汇总", "money"),
  mk("paid", "已付合计", "汇总", "money"),
  mk("credit", "挂账合计", "汇总", "money"),
];

/* ------------------------------------------------------ 场景 7：出库码单 */

const OUTBOUND_FIELDS: FieldDef[] = [
  mk("order_no", "出库单号", "基本信息", "text"),
  mk("business_date", "业务日期", "基本信息", "text"),
  mk("kind_label", "出库性质", "基本信息", "enum"),
  mk("status_label", "单据状态", "基本信息", "enum"),
  mk("party_name", "领出方", "基本信息", "text"),
  mk("counterparty_label", "领用方 / 用途", "基本信息", "text"),
  mk("variety_name", "商品", "基本信息", "text"),
  mk("grade", "等级", "基本信息", "text"),
  mk("warehouse", "出仓仓房 / 货位", "基本信息", "text"),
  mk("vehicle_no", "车牌", "基本信息", "text"),
  mk("driver_name", "司机名", "基本信息", "text"),
  mk("stock_warning", "超库存警示", "基本信息", "text"),
  mk("gross_weight", "毛重", "重量", "weight"),
  mk("tare_weight", "皮重", "重量", "weight"),
  mk("net_weight", "出库净重", "重量", "weight"),
  mk("net_weight_ton", "出库净重（吨）", "重量", "ton"),
  mk("weight_source_label", "重量来源", "重量", "enum"),
  mk("weigh_note", "称重说明", "重量", "text"),
  mk("price_per_kg", "单价", "金额", "money"),
  mk("goods_amount", "货款", "金额", "money"),
  mk("goods_amount_upper", "货款大写", "金额", "text"),
  mk("payment_status_label", "付款状态", "金额", "enum"),
  mk("fee_total", "人工费用合计", "人工费用", "money"),
  mk("fee_detail", "人工费用明细", "人工费用", "text"),
  mk("fee_pending_count", "待确认人工费用笔数", "人工费用", "enum"),
  mk("created_name", "制单人", "署名", "text"),
  mk("created_at", "制单时间", "署名", "datetime"),
  mk("completed_name", "值仓确认", "署名", "text"),
  mk("completed_at", "完成出库时间", "署名", "datetime"),
  mk("remark", "备注", "署名", "text"),
  mk("ticket_code", "票面码（= 单号）", "基本信息", "text"),
];

/* ------------------------------------------------------ 场景 8：出库磅单 */

/**
 * 出库磅单的字段目录。出库从前打两种纸，现在**只打这一张**（详情页与工作台 F9 都走它），
 * 所以它兼了从前码单的分工：既是给收货方随车走的交接表单，也是这张出库单在纸上的唯一凭据。
 * 票样上没有数据源的栏（合同号、司机电话、箱封号、运费、水分）**解析成空串留白手填**，
 * 不印「—」——印了反而没处下笔。毛检/皮检时间从称重轨迹里取（优先当前采用的那一捕）。
 *
 * 出厂版式不带码（照现场那张纸的格线排），要找回这张单靠顶行那格「凭证号」在检索框里输。
 * 站里要扫码定位的，在模板编辑器里加一个码区块绑「凭证号」就行——出库那枚码的载荷就是单号本体。
 */
const VOUCHER_FIELDS: FieldDef[] = [
  mk("order_no", "凭证号", "基本信息", "text"),
  mk("business_date", "日期", "基本信息", "text"),
  mk("variety_name", "商品", "基本信息", "text"),
  mk("vehicle_no", "车号", "基本信息", "text"),
  mk("moisture_pct", "水分(%)", "基本信息", "percent"),
  mk("grade", "等级", "基本信息", "enum"),
  mk("receiver", "收货方", "基本信息", "text"),
  mk("contract_no", "合同号", "基本信息", "text"),
  mk("warehouse", "出库仓号", "基本信息", "text"),
  mk("gross_weight", "毛重", "重量", "weight"),
  mk("tare_weight", "皮重", "重量", "weight"),
  mk("net_weight", "净重", "重量", "weight"),
  mk("piece_count", "件数", "重量", "text"),
  mk("piece_weight", "每件折算", "重量", "weight"),
  mk("gross_at", "毛检时间", "重量", "datetime"),
  mk("tare_at", "皮检时间", "重量", "datetime"),
  mk("price_per_kg", "公斤价", "金额", "money"),
  mk("price_per_piece", "件价", "金额", "money"),
  mk("price_per_jin", "市斤价", "金额", "money"),
  mk("goods_amount_upper", "总金额大写", "金额", "text"),
  mk("goods_amount", "金额", "金额", "money"),
  mk("fee_total", "人工费用合计", "人工费用", "money"),
  mk("fee_detail", "人工费用明细", "人工费用", "text"),
  mk("fee_pending_count", "待确认人工费用笔数", "人工费用", "enum"),
  mk("driver_name", "司机名称", "车辆", "text"),
  mk("driver_phone", "司机电话", "车辆", "text"),
  mk("front_box_no", "前箱号", "箱封", "text"),
  mk("rear_box_no", "后箱号", "箱封", "text"),
  mk("front_seal_no", "前封号", "箱封", "text"),
  mk("rear_seal_no", "后封号", "箱封", "text"),
  mk("remark", "备注", "备注", "text"),
  mk("freight", "运费", "备注", "money"),
];

/* ----------------------------------------------------------- 解析器实现 */

const WEIGH_SPEC: ScenarioSpec = {
  id: "weigh_order",
  label: "收购磅单",
  entry: "工作台过磅完成 / 磅单详情 / 快捷详情",
  fields: WEIGH_FIELDS,
  groups: WEIGH_GROUPS,
  sampleContext: () => ({ station: SAMPLE_STATION, names: sampleNames, order: SAMPLE_ORDER, qc: SAMPLE_QC, party: SAMPLE_PARTY, customFields: [...SAMPLE_PARTY_FIELDS, ...SAMPLE_ORDER_FIELDS], printNumber: 1 }),
  resolveField: (key, ctx) => {
    const o = ctx.order;
    if (!o) return "—";
    const qc = ctx.qc;
    // 一律裸值：单位写在版式的内容模板里（`GridCell.content`、`fieldContents`），见 content.ts
    switch (key) {
      case "party_name": return o.party_name;
      case "id_card_masked": return maskIdCard(o.id_card_no);
      case "party_type_label": return PARTY_TYPE[o.party_type];
      // 收购凭证四格：档案没取到（老库缺档案/接口失败）就印「—」，比留空诚实——票上那一格
      // 本来就不该给客户手写补白
      case "party_phone": return ctx.party?.phone ?? "—";
      case "party_address": return ctx.party?.address || "—";
      case "bank_name": return ctx.party?.bank_name ?? "—";
      case "bank_account": return ctx.party?.bank_account ?? "—";
      case "party_contact": return ctx.party ? `${ctx.party.address} ${ctx.party.phone}` : "—";
      case "vehicle_no": return o.vehicle_no ?? "—";
      case "driver_name": return o.driver_name ?? "—";
      case "variety_name": return varietyLabel(o.variety_name);
      case "goods_type": return o.variety_category || "—";
      case "variety_code": return o.variety_code || "—";
      case "grade": return o.grade ?? "未定级";
      case "grade_from_qc": return qc?.grade ?? "未化验";
      case "moisture_pct": return percent(indicatorValue(qc, "moisture"), "");
      case "impurity_pct": return percent(indicatorValue(qc, "impurity"), "");
      // 收购凭证化验三项：容重与百分数都只给数字，单位在表头那一格（「容重(g/L)」「水分(%)」）
      case "bulk_density": return density(indicatorValue(qc, "bulk_density"), false);
      case "mold_pct": return percent(indicatorValue(qc, "mold"), "");
      case "unsound_pct": return percent(indicatorValue(qc, "unsound"), "");
      case "warehouse": return `${o.warehouse_name ?? "—"}${o.slot_label ? ` / ${o.slot_label}` : ""}`;
      case "status_label": return ORDER_STATUS[o.status].label;
      case "weight_source_label": return o.weight_source === "scale" ? "地磅读数" : "人工手录";
      // 超容差皮重：捕获仍有效，但票面必须把提醒印出来（与详情页醒目条同源，读 tare_override_reason）
      case "tare_warning": return o.tare_override_reason ?? "—";
      case "gross_weight": return weight(o.gross_weight_01kg, false);
      case "tare_weight": return weight(o.tare_weight_01kg, false);
      case "net_weight": return weight(o.net_weight_01kg, false);
      // 袋重与其他扣没有第二个来源（结算那一刻由人当场填），票面照磅单现值印，不标预估
      case "package_deduct": return weight(o.package_deduct_01kg, false);
      // 扣水/扣杂在未结算时磅单那两列还是 0，而真实会扣的是**化验建议**（`settleDefaults` 的
      // 兜底顺序就是"磅单值优先、化验建议其次"）。若不印化验建议，票面会出现"扣水 0.0kg
      // 却按 12.5kg 扣了钱"——预估应付与扣重栏当场自相矛盾，所以整组一起走预估。
      case "moisture_deduct": return settledOrPreview(o, qc, weight(o.moisture_deduct_01kg, false), (p) => weight(p.moisture_deduct_01kg, false));
      case "impurity_deduct": return settledOrPreview(o, qc, weight(o.impurity_deduct_01kg, false), (p) => weight(p.impurity_deduct_01kg, false));
      case "other_deduct": return weight(o.other_deduct_01kg, false);
      case "deduct_total": return settledOrPreview(o, qc, weight(o.deduct_total_01kg, false), (p) => weight(p.deduct_total_01kg, false));
      case "settlement_weight": return settledOrPreview(o, qc, weight(o.settlement_weight_01kg, false), (p) => weight(p.settlement_weight_01kg, false));
      case "settlement_weight_ton": return settledOrPreview(o, qc, ton(o.settlement_weight_01kg, false), (p) => ton(p.settlement_weight_01kg, false));
      // 单价是**确定值**：制单那一刻就按价目表落过价，磅房事后改的也落在这同一列上
      // （见 `orders.rs::create_order` / `set_price`）。所以票面这一栏不再是"—"。
      case "price_per_kg": return priceNumber(o.price_fen_per_ton);
      case "price_per_jin": return pricePerJin(o.price_fen_per_ton);
      case "goods_amount": return settledOrPreview(o, qc, money(o.goods_amount_fen, false), (p) => money(p.goods_amount_fen, false));
      case "deduction_fee": return money(o.deduction_fee_fen, false);
      case "unload_deduction": return money(o.fee_deduction_fen ?? 0, false);
      case "other_deduction": return money(o.deduction_fee_fen - (o.fee_deduction_fen ?? 0), false);
      case "advance_fee": return money(o.advance_fee_fen, false);
      case "payable_amount": return settledOrPreview(o, qc, money(o.payable_amount_fen, false), (p) => money(p.payable_amount_fen, false));
      case "paid_amount": return money(o.paid_amount_fen, false);
      case "payable_upper": return settledOrPreview(o, qc, rmbUpper(o.payable_amount_fen), (p) => rmbUpper(p.payable_amount_fen));
      // 未结算的单印"无需付款"是错的（客户正是要来领钱）；它此刻的真实状态就是"待结算"
      case "payment_status_label": return o.payable_amount_fen == null ? "待结算" : o.agency_payee_name ? (o.payment_status === "paid" ? "已代付" : "待代付") : PAYMENT_STATUS[o.payment_status].label;
      case "payment_method_label": return o.agency_payee_name ? "代收付 · " + o.agency_payee_name : o.payment_method ? PAYMENT_METHOD[o.payment_method] : "—";
      case "price_override_reason": return o.price_override_reason ?? "—";
      case "fee_total": return money(o.fee_total_fen ?? 0, false);
      case "fee_detail": return o.fee_detail || "—";
      case "fee_pending_count": return `${o.fee_pending_count ?? 0}`;
      case "business_date": return o.business_date;
      // 检质证号 = 这张磅单关联的质检报告号；没化验过印「—」（票面与窗口口径一致）
      case "qc_report_no": return qc?.report_no ?? "—";
      // 打印时间是渲染这一刻，补打就换成补打时刻；预览里看到的时间与刚打出的那张一致
      case "print_at": return dateTime(nowLocalISO());
      case "print_number": return ctx.printNumber == null ? "" : `第 ${ctx.printNumber} 次打印`;
      case "weigh_at": return o.gross_at ? dateTime(o.gross_at) : "—";
      case "registered_at": return dateTime(o.registered_at);
      case "gross_at": return dateTime(o.gross_at);
      case "tare_at": return dateTime(o.tare_at);
      case "qc_at": return dateTime(o.qc_at);
      case "settled_at": return dateTime(o.settled_at);
      case "paid_at": return dateTime(o.paid_at);
      case "weigher": return ctx.names(o.weigher_id);
      case "payee": return ctx.settlement?.payee_name ?? "—";
      case "inspector": return ctx.names(o.inspector_id);
      case "registered_by_label": return ctx.names(o.registered_by);
      case "remark": return o.remark ?? "—";
      // 载荷就是本单的单号，一字不加（02 §F1.4 本版契约）：票面那行「单号」与右下角的码是同一串。
      // 金额、扣量、证号照旧不进码——票先打、价后算，金额进码等于允许客户自己改价
      case "ticket_code": return encodeOrderCode(o.order_no);
      // 站长自建的档案字段（`cf:<id>`，03 §9.31）：磅单是五类票里唯一带档案上下文的，
      // 所以只有这一场景的目录里会出现它们（见 CUSTOM_FIELD_SCENARIOS 的说明）；
      // 单个费用项目 / 工人（`fee:<id>:amount|provider`，0064）同理走动态字典
      default: return resolveFeeBinding(key, ctx) ?? resolveCustomFieldBinding(key, ctx) ?? "—";
    }
  },
};

const QC_SPEC: ScenarioSpec = {
  id: "quality_report",
  label: "质检单",
  entry: "化验完成 / 质检详情 / 快捷详情",
  fields: QC_FIELDS,
  groups: ["基本信息", "判定", "留样", "署名"],
  tables: QC_TABLES,
  sampleContext: () => ({ station: SAMPLE_STATION, names: sampleNames, qc: SAMPLE_QC, order: SAMPLE_ORDER }),
  resolveField: (key, ctx) => {
    const r = ctx.qc;
    if (!r) return "—";
    switch (key) {
      case "order_no": return r.order_no;
      case "party_name": return r.party_name;
      case "sample_no": return r.sample_no;
      case "test_method_label": return TEST_METHOD[r.test_method];
      case "grade": return r.grade || "未定级";
      case "decision_label": return QC_DECISION[r.decision].label;
      case "moisture_deduct": return weight(r.moisture_deduct_01kg, false);
      case "impurity_deduct": return weight(r.impurity_deduct_01kg, false);
      case "reject_reason": return r.reject_reason ?? "—";
      case "retention_no": return r.retention_no ?? "—";
      case "retention_until": return r.retention_until ?? "—";
      case "is_recheck": return r.is_recheck ? "复检单" : "首检";
      case "inspector": return ctx.names(r.inspector_id);
      case "weigher": return ctx.names(r.order_id ? ctx.order?.weigher_id : null);
      default: return "—";
    }
  },
  tableRows: (dataset, ctx) => {
    if (dataset !== "indicators" || !ctx.qc) return [];
    return ctx.qc.indicators.map((it) => {
      // 一行一种量纲：水分/杂质按百分数、容重按 g/L、气味是文字。从前这里不分量纲一律走
      // `percent()`，容重那行的国标基准（存的是 720 g/L）会印成「7.20 %」——按 `it.unit` 分支，
      // 与化验详情页同一口径（`QcDetailPage` 里同样是 gL 走 `density()`）
      const number = (v: number | null) => (it.unit === "gL" ? density(v, false) : percent(v, ""));
      return {
        name: it.name,
        value: it.unit === "text" ? (it.value_text ?? "—") : number(it.value_num),
        std: it.std_value == null ? "—" : number(it.std_value),
        /**
         * 这一行的单位，给「实测 / 国标基准」两列的内容模板 `{{unit}}` 取值。
         *
         * 串**带着与数字之间那个空格**（" %"/" g/L"）：单位在内容模板里写成 `{{value}}{{unit}}` 才正好是
         * 票面上「14.00 %」那个样子；文字项（气味）留空，那一格跟着什么都不印，不会拖出一截空位。
         * 它不是一列（不在这张表的 `columns` 里），只是给内容模板填槽的那一格。
         */
        unit: it.unit === "gL" ? " g/L" : it.unit === "text" ? "" : " %",
        over: it.over_std === 1 ? (it.unit === "gL" ? "↓ 低" : "↑ 超") : "合格",
        note: it.code === "odor" ? (it.value_text ?? "—") : "按 GB 2715 限量",
      } satisfies Record<string, ReactNode>;
    });
  },
};

const SETTLE_SPEC: ScenarioSpec = {
  id: "settlement_voucher",
  label: "结算凭证",
  entry: "结算单生成 / 结算单详情",
  fields: SETTLE_FIELDS,
  groups: ["基本信息", "金额", "署名", "时间线"],
  tables: SETTLE_TABLES,
  sampleContext: () => ({ station: SAMPLE_STATION, names: sampleNames, settlement: SAMPLE_SETTLEMENT }),
  resolveField: (key, ctx) => {
    const s = ctx.settlement;
    if (!s) return "—";
    switch (key) {
      /**
       * 售粮人与收款方分开印：代发那张纸上「收款方」是三桥村，粮仍是张三卖的。
       * 判据先读新列 `payee_choice`（0053），再兜旧 `agency_method_code`——存量未清单据只有后者。
       */
      case "seller_name": return s.party_name;
      case "payee_name": return s.payee_choice === "org" || (!s.payee_choice && s.agency_method_code) ? `${s.payee_name}（代${s.party_name}领粮款）` : s.payee_name;
      case "period": return `${s.period_from} 至 ${s.period_to}`;
      case "order_count": return `${s.order_count}`;
      case "status_label": return s.payee_choice === "org" || (!s.payee_choice && s.agency_method_code) ? (s.payment_status === "paid" ? "已代付" : "待代付") : s.payment_status === "paid" ? "已付清" : s.payment_status === "partial" ? "部分付款" : "未付款";
      // 结算凭证不再打码（02 §F1.4：磅房只认磅单码），号本体照旧由票头明文印一行。
      // 从前这里是 `settle_code`：把种类写进载荷第 2 位给窗口分"来结算的"与"来付尾款的"——
      // 那条扫码核销的路撤了，载荷里就没有种类可写，留着只会打出一串与磅单同形的废码
      case "settle_no": return s.settle_no;
      case "total_goods": return money(s.total_goods_fen, false);
      case "total_deduction": return money(s.total_deduction_fen, false);
      case "payable": return money(s.payable_fen, false);
      case "paid": return money(s.paid_fen, false);
      case "unpaid": return money(s.payable_fen - s.paid_fen, false);
      case "payable_upper": return rmbUpper(s.payable_fen);
      case "main_method_label": return s.main_method ? PAYMENT_METHOD[s.main_method] : "挂账";
      case "settler": return ctx.names(s.settler_id);
      case "settled_at": return dateTime(s.settled_at);
      default: return "—";
    }
  },
  tableRows: (dataset, ctx) => {
    if (dataset !== "orders" || !ctx.settlement) return [];
    return ctx.settlement.orders.map((o) => ({
      order_no: o.order_no,
      settlement_weight: weight(o.settlement_weight_01kg, false),
      price: priceNumber(o.price_fen_per_ton),
      goods_amount: money(o.goods_amount_fen, false),
    }));
  },
};

const PAY_SPEC: ScenarioSpec = {
  id: "payment_receipt",
  label: "付款小票",
  entry: "出纳登记付款 / 付款与挂账页",
  fields: PAY_FIELDS,
  groups: ["基本信息", "关联", "金额", "署名"],
  sampleContext: () => ({ station: SAMPLE_STATION, names: sampleNames, payment: SAMPLE_PAYMENT, settlement: SAMPLE_SETTLEMENT }),
  resolveField: (key, ctx) => {
    const p = ctx.payment;
    if (!p) return "—";
    switch (key) {
      case "pay_no": return p.pay_no;
      case "paid_at": return dateTime(p.paid_at);
      /**
       * 售粮人与实际收款方**分两列印**（规划文档 §页面与操作 末段）：这张纸可能记的是
       * "粮站付给三桥村"，而粮是张三的——把「农户本人已收款」印在付给组织的凭证上就是假凭证。
       * 从前这一格靠 `batch_no` 是不是 DF 开头来猜主体，批次实体 0049 已撤，如今读的是
       * `payment_record.payee_purpose`（0053）。
       */
      case "party_name": return p.party_name;
      case "payee_name": return p.payee_name || p.party_name;
      case "payee_purpose_label":
        return p.payee_purpose === "agency" ? "代付粮款（由代发组织领取）" : p.payee_purpose === "self" ? "付给售粮人本人" : "历史代收，渠道未记录";
      case "method_label": return PAYMENT_METHOD[p.method];
      case "payee_account_label":
        return p.payee_account_tail
          ? [p.payee_bank_name, p.payee_holder_name, "尾号 " + p.payee_account_tail].filter(Boolean).join(" · ")
          : "—";
      case "payer_account_label":
        return p.payer_account_name
          ? `${p.payer_account_name}${p.payer_account_tail ? `（尾号 ${p.payer_account_tail}）` : ""}`
          : "未登记";
      case "trade_no": return p.trade_no ?? "—";
      case "voucher_no": return p.voucher_no ?? "—";
      case "settle_no": return p.settle_no ?? "—";
      case "order_no": return p.order_no ?? "—";
      case "amount": return money(p.amount_fen, false);
      case "amount_upper": return rmbUpper(p.amount_fen);
      case "operator": return ctx.names(p.operator_id);
      case "reversed_label": return p.reversed === 1 ? "已冲销" : "有效";
      default: return "—";
    }
  },
};

const OUTBOUND_SPEC: ScenarioSpec = {
  id: "outbound_order",
  label: "出库码单",
  /**
   * 出库单详情的「打印码单」与工作台 F9 已合一进出库磅单（现场只印一张纸），这一页因此也不在
   * 模板编辑器的标签排里（`TemplateEditor` 的 `SCENARIO_LIST` 点名摘掉）。注册表与 `doc_type`
   * 值域都留着：老纸的**历史留痕**要能按票种读回当时那套版式，删了它等于把旧单据的来路抹掉。
   */
  entry: "已并入「销售单」：不出票，编辑器里也没有这一页",
  fields: OUTBOUND_FIELDS,
  groups: ["基本信息", "重量", "金额", "人工费用", "署名"],
  sampleContext: () => ({ station: SAMPLE_STATION, names: sampleNames, outbound: SAMPLE_OUTBOUND }),
  resolveField: (key, ctx) => {
    const o = ctx.outbound;
    if (!o) return "—";
    switch (key) {
      case "order_no": return o.order_no;
      case "business_date": return o.business_date;
      // 已退役的码单按旧版票面留档。
      case "kind_label": return o.kind === "sale" ? "销售出库" : "登记出库";
      case "status_label": return OUTBOUND_STATUS[o.status].label;
      case "party_name": return o.party_name ?? "—";
      case "counterparty_label": return o.counterparty_label ?? "—";
      case "variety_name": return varietyLabel(o.variety_name);
      case "grade": return o.grade ?? "未定级";
      case "warehouse": return `${o.warehouse_name}${o.slot_label ? ` / ${o.slot_label}` : ""}`;
      case "vehicle_no": return o.vehicle_no ?? "—";
      case "driver_name": return o.driver_name ?? "—";
      // 超库存不拦车（03 §9.28），但这句话必须跟着粮出门：账面不够这一格是服务端复算写进去的，
      // 票上印出来，事后对账的人才知道这一车出的是"未结算入仓量不算数"的那部分
      case "stock_warning": return o.stock_warning ?? "—";
      case "gross_weight": return o.gross_weight_01kg == null ? "—" : weight(o.gross_weight_01kg, false);
      case "tare_weight": return o.tare_weight_01kg == null ? "—" : weight(o.tare_weight_01kg, false);
      case "net_weight": return o.net_weight_01kg == null ? "—" : weight(o.net_weight_01kg, false);
      case "net_weight_ton": return o.net_weight_01kg == null ? "—" : ton(o.net_weight_01kg, false);
      case "weight_source_label": return o.weight_source === "scale" ? "地磅读数" : "人工手录";
      // 「这重量怎么来的」整句给迎检看：两次称重 / 只称了一项 / 压根没上磅，三种情形分开说
      case "weigh_note": {
        const n = (o.records ?? []).length;
        if (o.gross_weight_01kg != null && o.tare_weight_01kg != null) {
          return `净重 = 毛重 − 皮重，来源${o.weight_source === "scale" ? "地磅" : "手录"}${n > 2 ? `；共称重 ${n} 次（含复称）` : ""}`;
        }
        if (o.gross_weight_01kg != null || o.tare_weight_01kg != null) return "只称了一项，净重仍是先前填写的数";
        return n ? `共称重 ${n} 次` : "未过磅，净重为人工填写";
      }
      case "price_per_kg": return priceNumber(o.price_fen_per_ton);
      case "goods_amount": return o.goods_amount_fen == null ? "—" : money(o.goods_amount_fen, false);
      // 登记出库不计价（票面就该空着，不是 0 元）；销售出库的大写与磅单同一份实现
      case "goods_amount_upper": return o.goods_amount_fen == null ? "—" : rmbUpper(o.goods_amount_fen);
      case "payment_status_label": return PAYMENT_STATUS[o.payment_status].label;
      case "fee_total": return money(o.fee_total_fen ?? 0, false);
      case "fee_detail": return o.fee_detail || "—";
      case "fee_pending_count": return `${o.fee_pending_count ?? 0}`;
      case "created_name": return o.created_name;
      case "created_at": return dateTime(o.created_at);
      case "completed_name": return o.completed_name ?? "—";
      case "completed_at": return o.completed_at ? dateTime(o.completed_at) : "—";
      case "remark": return o.remark ?? "—";
      // 载荷就是本单的单号，一字不加——与磅单那枚码同一条契约（本文件顶部那份）。
      // 出库这张纸的码只用来**定位这张单**（扫进任意检索框查到它），不进结算窗口那条路：
      // 结算框只认磅单（`settleable()`），出库的收款核销是波 3 的事。
      case "ticket_code": return encodeTicketCode(o.order_no);
      default: return resolveFeeBinding(key, ctx) ?? "—";
    }
  },
};

/** 毛检/皮检时间：先认「当前采用」的那一捕，没有就退回该类型最近一次；没上过磅留白 */
function voucherWeighTime(o: OutboundDetail, type: "gross" | "tare"): string {
  const recs = o.records ?? [];
  const hit = [...recs].reverse().find((r) => r.weigh_type === type && r.is_adopted === 1) ??
    [...recs].reverse().find((r) => r.weigh_type === type);
  return hit ? dateTime(hit.captured_at) : "";
}

const VOUCHER_SPEC: ScenarioSpec = {
  id: "outbound_voucher",
  label: "销售台账",
  entry: "销售台账详情或工作台 F9，登记出库单共用此版式",
  fields: VOUCHER_FIELDS,
  groups: ["基本信息", "重量", "金额", "人工费用", "车辆", "箱封", "备注"],
  sampleContext: () => ({ station: SAMPLE_STATION, names: sampleNames, outbound: SAMPLE_VOUCHER_OUTBOUND }),
  resolveField: (key, ctx) => {
    const o = ctx.outbound;
    if (!o) return "—";
    switch (key) {
      case "order_no": return o.order_no;
      case "business_date": return o.business_date;
      case "variety_name": return varietyLabel(o.variety_name);
      case "vehicle_no": return o.vehicle_no ?? "";
      // 出库单不化验水分、不记合同/司机电话/箱封/运费：这些栏留白给现场手填，不印「—」占位
      case "moisture_pct": return "";
      case "grade": return o.grade ?? "";
      case "receiver": return o.kind === "sale" ? o.counterparty_label || o.party_name || "" : o.party_name ?? o.counterparty_label ?? "";
      case "contract_no": return "";
      case "warehouse": return `${o.warehouse_name}${o.slot_label ? ` / ${o.slot_label}` : ""}`;
      case "gross_weight": return weight(o.gross_weight_01kg, false);
      case "tare_weight": return weight(o.tare_weight_01kg, false);
      case "net_weight": return weight(o.net_weight_01kg, false);
      // 按件档（0066）三格只在按件单上有值：称重单留白（照水分那格的纪律，留白手填，不印「—」）
      case "piece_count": return o.sale_mode === "piece" && o.piece_count != null ? `${o.piece_count}` : "";
      case "piece_weight": return o.sale_mode === "piece" && o.piece_weight_01kg != null ? weight(o.piece_weight_01kg, false) : "";
      case "gross_at": return voucherWeighTime(o, "gross");
      case "tare_at": return voucherWeighTime(o, "tare");
      case "price_per_kg": return priceNumber(o.price_fen_per_ton);
      case "price_per_piece": return o.sale_mode === "piece" && o.price_fen_per_piece != null ? priceNumber(o.price_fen_per_piece) : "";
      // 市斤价 = 公斤价 ÷ 2，与价目表同一处换算（分/吨 → 元/公斤），位数口径照 priceNumber
      case "price_per_jin": {
        if (o.price_fen_per_ton == null) return "";
        const perJin = toYuanPerKg(o.price_fen_per_ton) / 2;
        return (Math.round(perJin * 1000) / 1000).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 3 });
      }
      case "goods_amount_upper": return o.goods_amount_fen == null ? "" : rmbUpper(o.goods_amount_fen);
      case "goods_amount": return money(o.goods_amount_fen, false);
      case "fee_total": return money(o.fee_total_fen ?? 0, false);
      case "fee_detail": return o.fee_detail || "—";
      case "fee_pending_count": return `${o.fee_pending_count ?? 0}`;
      case "driver_name": return o.driver_name ?? "";
      case "driver_phone": return "";
      case "front_box_no": return "";
      case "rear_box_no": return "";
      case "front_seal_no": return "";
      case "rear_seal_no": return "";
      case "remark": return o.remark ?? "";
      case "freight": return "";
      default: return resolveFeeBinding(key, ctx) ?? "—";
    }
  },
};

const LEDGER_SPEC: ScenarioSpec = {
  id: "ledger",
  label: "收购明细台账",
  entry: "报表中心 → 收购明细台账打印",
  fields: LEDGER_FIELDS,
  groups: ["汇总"],
  tables: LEDGER_TABLES,
  sampleContext: () => ({ station: SAMPLE_STATION, names: sampleNames, ledgerRows: SAMPLE_LEDGER }),
  resolveField: (key, ctx) => {
    const rows = ctx.ledgerRows ?? [];
    const sum = (f: (r: LedgerRow) => number) => rows.reduce((n, r) => n + f(r), 0);
    switch (key) {
      case "period": return rows.length ? `${rows[0].business_date} 起` : "—";
      case "row_count": return `${rows.length}`;
      case "sum_net": return weight(sum((r) => r.net_weight_01kg ?? 0), false);
      case "sum_settle": return weight(sum((r) => r.settlement_weight_01kg ?? 0), false);
      case "sum_goods": return money(sum((r) => r.goods_amount_fen ?? 0), false);
      case "sum_payable": return money(sum((r) => r.payable_amount_fen ?? 0), false);
      case "sum_paid": return money(sum((r) => r.paid_amount_fen ?? 0), false);
      case "sum_credit": return money(sum((r) => r.credit_amount_fen ?? 0), false);
      default: return "—";
    }
  },
  tableRows: (dataset, ctx) => {
    if (dataset !== "ledgerRows") return [];
    return (ctx.ledgerRows ?? []).map((r) => ({
      business_date: r.business_date,
      order_no: r.order_no,
      party_name: r.party_name,
      variety_name: r.variety_name,
      net: weight(r.net_weight_01kg, false),
      payable: money(r.payable_amount_fen, false),
      paid: money(r.paid_amount_fen, false),
      weigher: r.weigher_name,
    }));
  },
};

const DAILY_SPEC: ScenarioSpec = {
  id: "daily_report",
  label: "收购日报表",
  entry: "报表中心 → 日报打印",
  fields: DAILY_FIELDS,
  groups: ["汇总"],
  tables: DAILY_TABLES,
  sampleContext: () => ({ station: SAMPLE_STATION, names: sampleNames, daily: SAMPLE_DAILY }),
  resolveField: (key, ctx) => {
    const d = ctx.daily;
    if (!d) return "—";
    const t = d.total;
    switch (key) {
      case "date": return d.date;
      case "orders": return `${t.orders}`;
      case "parties": return `${t.parties}`;
      case "net": return weight(t.net_01kg, false);
      case "settle": return weight(t.settle_01kg, false);
      case "goods": return money(t.goods_fen, false);
      case "payable": return money(t.payable_fen, false);
      case "paid": return money(t.paid_fen, false);
      case "credit": return money(t.credit_fen, false);
      default: return "—";
    }
  },
  tableRows: (dataset, ctx) => {
    if (dataset !== "dailyVariety" || !ctx.daily) return [];
    return ctx.daily.rows.map((r) => ({
      variety_name: r.variety_name,
      orders: `${r.orders}`,
      net: weight(r.net_01kg, false),
      goods: money(r.goods_fen, false),
      payable: money(r.payable_fen, false),
      paid: money(r.paid_fen, false),
      credit: money(r.credit_fen, false),
      manual: `${r.manual_count}`,
      reject: `${r.reject_count}`,
    }));
  },
};

export const SCENARIOS: Record<ReceiptScenario, ScenarioSpec> = {
  weigh_order: WEIGH_SPEC,
  quality_report: QC_SPEC,
  settlement_voucher: SETTLE_SPEC,
  payment_receipt: PAY_SPEC,
  outbound_order: OUTBOUND_SPEC,
  outbound_voucher: VOUCHER_SPEC,
  ledger: LEDGER_SPEC,
  daily_report: DAILY_SPEC,
};

/** 触发点清单（规划用）：场景 → 业务入口 */
export const SCENARIO_ENTRIES: { scenario: ReceiptScenario; label: string; entry: string }[] = (
  Object.values(SCENARIOS) as ScenarioSpec[]
).map((s) => ({ scenario: s.id, label: s.label, entry: s.entry }));

export function getSpec(scenario: ReceiptScenario): ScenarioSpec {
  return SCENARIOS[scenario];
}
