/**
 * Mock 层的 DTO，字段名与 docs/design/03 §9 表结构逐字对齐。
 *
 * 这样做的目的：将来把 `src/mock/api.ts` 换成 `invoke()` 实现时，
 * 页面与组件代码一行都不用改（见 05 文档 §8「lib/api.ts 是唯一出口」）。
 *
 * 数值一律为定点整数（03 §3.1）：`_01kg` / `_fen` / `_fen_per_ton` / `_001pct`。
 */
import type { FeeCreateAssignment, FeeDocLine } from "@/lib/fee-types";
import type {
  CardStatus,
  DeviceKind,
  DeviceStatus,
  Grade,
  OrderStatus,
  OutboundKind,
  OutboundStatus,
  CustomFieldType,
  PartyType,
  PaymentMethod,
  PaymentStatus,
  ProcessingOutputRole,
  ProcessingStatus,
  UnloadBearer,
  UnloadPaymentStatus,
  UnloadRateSource,
  UnloadStatus,
  UnloadType,
  UnloadWeightBasis,
   UnloadWorkerType,
   OutboundSaleMode,
  PrintChannel,
  PaperId,
  QcDecision,
  QuickOptionKind,
  Role,
  StockCountResult,
  StockCountStatus,
  StockLossCalcMode,
  StockLossStatus,
  StockLossType,
  StockTransferStatus,
  TestMethod,
  Tone,
  WeightSource,
  DisbursementContractStatus,
  DisbursementOrgStatus,
  PayeePurpose,
  SettlementPayeeChoice,
} from "@/lib/constants";

export type ID = number;

export interface Station {
  id: ID;
  code: string;
  name: string;
  address: string;
  phone: string;
}

export interface UserAccount {
  id: ID;
  username: string;
  display_name: string;
  role: Role;
  phone: string;
  is_active: 0 | 1;
  last_login_at: string | null;
}

export interface Party {
  id: ID;
  code: string;
  name: string;
  party_type: PartyType;
  /** 明文只在 mock 层存在；真实实现为密文 + fp，界面上那一格默认掩码、点开走 `party_id_card`（04 §3.3） */
  id_card_no: string;
  id_card_verified: 0 | 1;
  phone: string;
  address: string;
  bank_name: string | null;
  bank_account: string | null;
  bank_account_name?: string | null;
  default_agency_method_code?: string | null;
  credit_limit_fen: number;
  default_warehouse_id: ID | null;
  default_slot_id: ID | null;
  default_vehicle_no: string | null;
  last_tare_01kg: number | null;
  remark: string | null;
  status: "active" | "disabled";
  created_at: string;
  /** 人像照片所挂的附件 id（03 §9.6）。**选填**：null 就是"这张档案没有照片"，不是缺数据 */
  photo_attachment_id: number | null;
  /**
   * 站长按 03 §9.31 自定义字段填的值（含已停用字段的旧值，详情页与导出照旧展示）。
   * 与 Rust `orders::Party.custom_fields` 逐字一致。空数组＝这张档案一格都没填，
   * 不是"没有自定义字段这回事"——字段定义在 `CustomField` 那一侧。
   */
  custom_fields: CustomFieldValue[];
}

/**
 * 自定义字段的定义（03 §9.31，迁移 0043/0044 建表、0045 泛化成按对象分）。站长在
 * 「档案字段」页左侧选对象、右侧增删改，表单、详情、列表、CSV 与小票都跟着这份定义走。
 * DTO 字段与 Rust `masters::CustomField` 逐字一致。
 *
 * `dict_values` / `scope_values` 库里是 JSON 文本列，后端展开成数组再回给前端。
 * 值统一是字符串（`CustomFieldValue.value_text`），按 `data_type` 决定控件与格式化。
 */
export interface CustomField {
  id: ID;
  /** 对象码 = 表名，与后端 `CUSTOM_FIELD_ENTITIES` 同源；不在清单里的对象写接口一律拒 */
  entity: CustomFieldEntity;
  label: string;
  data_type: CustomFieldType;
  /** 数字单位后缀（亩 / 公斤…），仅屏显用，不参与换算 */
  unit: string | null;
  /** `select` 的候选；空数组＝下拉退化成可自造项 */
  dict_values: string[];
  /** 该对象内部的子集：对 `party` 就是五类身份 */
  scope_values: string[];
  /** 建档必填：只拦对象表单，不进磅单/结算闸门 */
  required: 0 | 1;
  sort_order: number;
  /** 停用＝不再出现在表单，已填的值原样保留并可展示/导出 */
  is_active: 0 | 1;
  /**
   * 建档人（0044）。0043 那批是 null，界面显示「--」——不替没有记录的过去编一个作者出来。
   * 姓名由前端 `useStaffNames()` 现查。
   */
  created_by: number | null;
  created_at: string;
  /** 这栏该填什么。表单那一格的提示文案吃它，留空＝没有提示 */
  description: string | null;
}

/** 某个对象行上某一栏的值（03 §9.32） */
export interface CustomFieldValue {
  field_id: ID;
  value_text: string;
}

/** 列表侧的批量值行：比 `CustomFieldValue` 多带对象坐标，与 Rust `CustomFieldValueRow` 同形 */
export interface CustomFieldValueRow extends CustomFieldValue {
  entity: CustomFieldEntity;
  entity_id: ID;
}

/**
 * 可加自定义字段的对象。值就是表名（与 `weigh_record.doc_kind`、`print_log.doc_type` 同一套说法）。
 * 与后端 `masters::CUSTOM_FIELD_ENTITIES` 同源，两边必须逐字一致：这里列出后端没有的对象，
 * 界面会让人建一根存不进去的字段；反过来则后端接了、界面上看不见。
 */
export type CustomFieldEntity = "party" | "grain_variety" | "weigh_order";

/** 对象在界面上的说法与是否已接通，照后端那份表写死一份给纯前端用（左侧列表、灰显、提示） */
export const CUSTOM_FIELD_ENTITY: Record<CustomFieldEntity, { label: string; enabled: boolean }> = {
  party: { label: "农户单位", enabled: true },
  grain_variety: { label: "商品", enabled: true },
  weigh_order: { label: "磅单", enabled: true },
};

export interface GrainVariety {
  id: ID;
  code: string;
  name: string;
  category: string;
  /** 五项国标基准在库里可空：种子刻意留 NULL 等现场按标准填（0002_seed 的口径）。
   *  界面一律走 `percent()` / `density()`，没填显示"—"，不能显示成"规定就是 0.00%"。 */
  std_moisture_001pct: number | null;
  std_impurity_001pct: number | null;
  std_unsound_001pct: number | null;
  std_bulk_density: number | null;
  reject_moisture_001pct: number | null;
  enabled_indicators: string[];
  default_package_deduct_01kg: number;
  /** 按比例扣包（0.01%）。非空且 >0 时赢过上一列，见 settle-defaults 的 varietyPackageDeduct01kg */
  default_package_deduct_001pct: number | null;
  sort_order: number;
  is_active: 0 | 1;
  /** 商品类型（0068）：raw 原料 / finished 成品 / byproduct 副产品 / goods 一般商品 */
  kind: "raw" | "finished" | "byproduct" | "goods";
  /**
   * 基本计量单位（0068 预留列）：kg / piece 件 / bag 袋。
   * 首期库存仍统一按 0.1kg 记账，界面不再展示，避免与「销售计量方式」重复。
   */
  base_unit?: "kg" | "piece" | "bag";
  /** 是否参与进货/收购场景（0068）；存量默认 1 */
  purchase_enabled: 0 | 1;
  /** 是否参与销售/出库场景（0068）；存量默认 1 */
  sale_enabled: 0 | 1;
  /** 进货画像：是否强制质检（关掉后检测项目可为空） */
  qc_required: 0 | 1;
  /** 销售画像：weight 按重量 / piece 按件或按袋 */
  sale_mode: "weight" | "piece";
  /**
   * 销售画像：默认袋型（bag_type.id，可空）。
   * 首期出库直接填每袋/每件重量，商品档案不再展示此字段；字段保留兼容历史数据。
   */
  default_bag_type_id?: number | null;
  /**
   * 销售画像：默认单件/单袋重量（0.1kg，可空）。
   * 首期界面不再填写，每袋重量统一取默认袋型；字段保留兼容旧数据。
   */
  default_piece_weight_01kg?: number | null;
  /**
   * 站长按 §9.31 给「商品」这个对象加的自定义字段值（停用字段的旧值保留）。
   * 与 Rust `masters::Variety.custom_fields` 逐字一致，也同 `entity="grain_variety"` 的值表。
   */
  custom_fields: CustomFieldValue[];
}

export interface Warehouse {
  id: ID;
  code: string;
  name: string;
  /** 类型与容量都可为 NULL（历史/手工建行），界面显示"—"，合计按 0 计 */
  kind: "house" | "barn" | "shed" | "silo" | null;
  capacity_ton: number | null;
  // ------------------------------------------------ 库存那一格（读自流水，不是 warehouse 列）
  // 判据与 `masters.rs::Warehouse` / `stock::warehouse_totals` 逐字对齐：期初是 §9.23 那笔
  // `is_opening` 入库流水，结存含期初，待入账不并进结存但真实占容积。
  /** 期初建账量（0.1kg）。null＝从没申报过；0 是一句明确的「空仓起账」 */
  opening_01kg: number | null;
  /** 期初登记到哪个商品；null＝没细分（仓房总量照计，按商品的出库账面看不见它） */
  opening_variety_id: number | null;
  /** 账面结存（0.1kg）＝ Σ入 − Σ出，含期初 */
  balance_01kg: number;
  /** 已上磅未结算入账的部分：不计入 balance_01kg */
  pending_in_01kg: number;
  /** 剩余容量（0.1kg）＝ 核定容量 − 结存 − 待入账；容量未核定为 null。负数只是「超容」提示，不拦单 */
  remain_01kg: number | null;
  is_active: 0 | 1;
  slots: StorageSlot[];
}

export interface StorageSlot {
  id: ID;
  warehouse_id: ID;
  code: string;
  /** 库里 label 为空时后端回落成货位编码，界面拿到的永远是可显示的串 */
  label: string;
  is_active: 0 | 1;
}

/**
 * 事由/原因/结论类「自由文本 + 常用下拉」的一条候选（03 §9.27）。
 *
 * 落库仍是自由文本，本表只是给下拉框备一句现成的人话：`label` 是按钮/清单上看的短词，
 * `value` 是点一下真正填进文本框、最终进单据与审计的那句完整话。`kind` 归哪一类由
 * `QuickOptionKind` 白名单约束（不加 CHECK，扩一类只改代码不改表）。
 */
export interface QuickOption {
  id: ID;
  kind: QuickOptionKind;
  label: string;
  value: string;
  sort_order: number;
  is_active: 0 | 1;
}

/**
 * 商品等级字典（03 §9.29，迁移 0039/0040）。等级从前是写死的 5 档枚举，现在按商品各定
 * 一套：红枣可加「通货 / 混枣」，非粮品类各配各的。DTO 字段与 Rust `masters::VarietyGrade`
 * 逐字一致。业务表（价目 / 磅单 / 化验 / 出库）的 `grade` 列存的仍是这串文本本身，
 * 不引用本表行 id——删字典行不动历史。
 */
export interface VarietyGrade {
  id: ID;
  variety_id: ID;
  name: string;
  sort_order: number;
  is_active: 0 | 1;
}

/**
 * 商品分类字典（03 §9.30，迁移 0041）。「类别」这一级的可维护候选清单：站长在
 * 「基础档案 › 商品分类」增删改停用，商品的 `category` 文本就从这里选。DTO 字段与 Rust
 * `masters::VarietyCategory` 逐字一致。与 `variety_grade` 同构：业务表存文本、不引用本表行 id，
 * 删字典行不动历史、票面「货物类别」照旧印商品原来那串。报表按 category 文本 roll-up。
 */
export interface VarietyCategory {
  id: ID;
  name: string;
  sort_order: number;
  is_active: 0 | 1;
}

/**
 * 袋型字典（03 §9.52，迁移 0067）：出库按袋计量的固定规格袋子。
 * 站长在「基础档案 › 袋型」增删改停用；出库单存 `bag_type_id` 与当时的 `bag_type_name` 快照，
 * 单袋固定重量（`weight_01kg`，0.1kg）由服务端按本表取，前端传的重量不作数。
 * DTO 字段与 Rust `masters::BagType` 逐字一致。
 */
export interface BagType {
  id: ID;
  name: string;
  /** 单袋固定重量（0.1kg）：25kg 袋 = 250，1 吨袋 = 10000 */
  weight_01kg: number;
  remark: string | null;
  sort_order: number;
  is_active: 0 | 1;
}

/**
 * 开户银行字典（03 §9.33，迁移 0046）。两级级联：`parent_id` 为空是总行（如 中国农业银行），
 * 非空是其下属网点（如 中国农业银行西华县支行）——只此两级。站长在「基础档案 › 开户银行」
 * 增删改停用，农户档案的 `bank_name` 文本就从这里选。DTO 字段与 Rust `masters::Bank` 逐字一致。
 * 与 `variety_category` 同构：业务表存文本、不引用本表行 id，删字典行不动历史、付款导出不受影响。
 */
export interface Bank {
  id: ID;
  parent_id: ID | null;
  name: string;
  sort_order: number;
  is_active: 0 | 1;
}

export interface PriceList {
  id: ID;
  variety_id: ID;
  grade: Grade;
  price_fen_per_ton: number;
  effective_from: string;
  effective_to: string;
  basis: string;
  /** NULL 只可能是直接翻库留下的脏行 */
  made_by: ID | null;
  approved_by: ID | null;
  remark: string | null;
}

export interface WeighRecord {
  id: ID;
  seq: number;
  weigh_type: "gross" | "tare";
  weight_01kg: number;
  aligned_weight_01kg: number;
  is_adopted: 0 | 1;
  adopt_reason: string | null;
  source: WeightSource;
  device_code: string;
  raw_frame: string | null;
  stable: 0 | 1;
  captured_at: string;
  operator_id: ID;
  has_photo: boolean;
}

export interface QcIndicatorRow {
  code: string;
  name: string;
  value_num: number | null;
  value_text: string | null;
  unit: "0.01pct" | "gL" | "text";
  std_value: number | null;
  over_std: 0 | 1;
  sort_order: number;
}

export interface QcReport {
  id: ID;
  report_no: string;
  order_id: ID;
  order_no: string;
  party_name: string;
  sample_no: string;
  variety_id: ID;
  grade: Grade | null;
  decision: QcDecision;
  reject_reason: string | null;
  moisture_deduct_01kg: number;
  impurity_deduct_01kg: number;
  test_method: TestMethod;
  is_recheck: 0 | 1;
  first_report_id: ID | null;
  is_effective: 0 | 1;
  inspector_id: ID;
  inspected_at: string;
  retention_no: string | null;
  retention_until: string | null;
  indicators: QcIndicatorRow[];
  remark: string | null;
}

export interface WeighOrder {
  agency_payee_name?: string | null;
  id: ID;
  order_no: string;
  business_date: string;
  status: OrderStatus;
  party_id: ID;
  party_name: string;
  party_type: PartyType;
  id_card_no: string;
  /**
   * 收购商品：制单起必填（2026-09-14），这一列本身仍可空——存量单、以及事后被
   * `setOrderVariety` 清空的那类都在库里，空值界面一律显「未定商品」。
   * 结算与录化验前必填这两道闸也一条没撤。
   */
  variety_id: ID | null;
  variety_code: string | null;
  /** 商品归类（主粮/杂粮/油料）：票面「货物类别」那一格取它，不取编码 */
  variety_category: string | null;
  variety_name: string | null;
  grade: Grade | null;
  warehouse_id: ID | null;
  warehouse_name: string | null;
  slot_id: ID | null;
  slot_label: string | null;
  /** 当前绑定的流转卡号快照（06 篇）：发卡写、换卡改；占用真相以 card 表为准，可选以免强制后端 DTO 同批改 */
  card_no?: string | null;
  vehicle_no: string | null;
  driver_name: string | null;

  gross_weight_01kg: number | null;
  tare_weight_01kg: number | null;
  net_weight_01kg: number | null;
  package_deduct_01kg: number;
  package_count: number;
  moisture_deduct_01kg: number;
  impurity_deduct_01kg: number;
  other_deduct_01kg: number;
  deduct_total_01kg: number;
  settlement_weight_01kg: number | null;

  price_fen_per_ton: number | null;
  price_list_id: ID | null;
  price_override_reason: string | null;
  goods_amount_fen: number | null;
  deduction_fee_fen: number;
  /** 合计扣款中农户承担的卸货工费（0060；历史单为 0 表示未拆分） */
  fee_deduction_fen?: number;
  /** 人工费用合计（分）：已确认 fee_record 的 amount_fen 之和（列表/导出派生字段） */
  fee_total_fen?: number;
  /** 人工费用明细文本（金额已落定：项目 金额元（对象·承担方）；未结算：项目（对象·待结算）） */
  fee_detail?: string;
  /** 每条人工费用记录的结构化摘要（详情/出票才带）：打印模板按单个费用项目取金额与工人 */
  fee_lines?: FeeDocLine[];
  advance_fee_fen: number;
  payable_amount_fen: number | null;
  paid_amount_fen: number;
  payment_status: PaymentStatus;
  payment_method: PaymentMethod | null;

  weight_source: WeightSource;
  /** 旧「站长授权放行」遗留字段：授权路径移除后恒为 null，仅为兼容老数据保留 */
  tare_override_by: ID | null;
  /** 皮重偏差超容差的警示文案（捕获时自动生成）；null = 未超差 */
  tare_override_reason: string | null;
  is_manual_pricing: 0 | 1;
  reversed_order_id: ID | null;
  reverse_of_id: ID | null;
  qc_report_id: ID | null;

  registered_by: ID;
  registered_at: string;
  gross_at: string | null;
  tare_at: string | null;
  qc_at: string | null;
  settled_at: string | null;
  paid_at: string | null;
  voided_at: string | null;
  void_reason: string | null;
  weigher_id: ID | null;
  inspector_id: ID | null;
  keeper_id: ID | null;
  remark: string | null;
  created_at: string;
  updated_at?: string;

  /** 详情用聚合，列表接口不返回以模拟"按需取" */
  records?: WeighRecord[];
  photos?: CapturePhoto[];
  prints?: PrintLog[];
  timeline?: TimelineEvent[];
  /**
   * 站长按 §9.31 给「磅单」这个对象加的自定义字段值（含已停用字段的旧值）。
   * 与 Rust `orders::WeighOrder.custom_fields` 逐字一致，`entity="weigh_order"` 那套值。
   * 列表接口不带（本轮不铺列），详情 `order_get` 与小票出票现场取。
   */
  custom_fields: CustomFieldValue[];
}

/** 卡池一行 / 单据侧展示（与 Rust `cards::CardPoolRow` 逐字一致） */
export interface CardPoolRow {
  card_no: string;
  label: string | null;
  status: CardStatus;
  order_no: string | null;
  issued_at: string | null;
  issued_by_name: string | null;
  remark: string | null;
}

export interface CardIssueResult {
  card: CardPoolRow;
  order_no: string;
}

/** 只读定位结果：编排器据此决定这一刷干什么（发卡 / 推进 / 拦下） */
export interface CardLocateResult {
  found: boolean;
  status: CardStatus | "unknown";
  order_no: string | null;
  party_name: string | null;
  order_status: OrderStatus | null;
}

export interface CapturePhoto {
  /** 有图＝attachment.id（读原图按它取）；缺图占位格＝ -称重记录 id（负数，与真实附件 id 不撞号） */
  id: ID;
  biz_type: "scale_capture" | "id_card_photo" | "signature" | "sample_photo";
  label: string;
  /** 这张属于哪一次称重（gross 毛重 / tare 皮重）。回皮比对（issue #5）靠它筛出首次毛重抓拍。 */
  weigh_type: "gross" | "tare";
  /** 这张是哪台相机拍的（相机台账名）；缺图占位格为 null */
  device_label: string | null;
  /** mock 用占位渐变，真实为 attachment.file_path */
  tone: Tone;
  captured_at: string;
  missing?: boolean;
}

export interface TimelineEvent {
  at: string;
  action: string;
  label: string;
  actor: string;
  tone: Tone;
  detail?: string;
}

export interface SettlementOrderRow {
  order_id: ID;
  order_no: string;
  goods_amount_fen: number;
  price_fen_per_ton: number;
  settlement_weight_01kg: number;
  seq: number;
}

export interface Settlement {
  agency_method_code?: string | null;
  /**
   * 收款选择（03 §9.16，迁移 0053）：`unset` 付款时再定 / `self` 本单付本人 / `org` 由签约组织代发。
   * 与 Rust `orders::Settlement.payee_choice` 逐字一致。指定组织只进待付清单，不记支出。
   */
  payee_choice?: SettlementPayeeChoice;
  /** 拟收款方档案 id：`self`＝售粮人本人，`org`＝代发组织，`unset`＝null */
  payee_party_id?: ID | null;
  /** 拟收款方现名（JOIN 现算）。`payee_name` 是结算那一刻的快照，两者不同＝组织后来改了全称 */
  payee_party_name?: string | null;
  /** 本单归属依据的签约记录（§9.38）。null＝旧数据回填或付款时现指定，属"缺依据" */
  contract_id?: ID | null;
  id: ID;
  settle_no: string;
  party_id: ID;
  party_name: string;
  business_date: string;
  period_from: string;
  period_to: string;
  order_count: number;
  total_net_01kg: number;
  total_deduct_01kg: number;
  total_settle_01kg: number;
  total_goods_fen: number;
  total_deduction_fen: number;
  total_advance_fen: number;
  payable_fen: number;
  paid_fen: number;
  payment_status: Exclude<PaymentStatus, "not_required">;
  main_method: PaymentMethod | null;
  payee_name: string;
  signed_by_party: 0 | 1;
  status: "normal" | "revoked";
  settled_at: string;
  settler_id: ID;
  orders: SettlementOrderRow[];
  remark: string | null;
}

export interface PaymentRecord {
  batch_no?: string | null;
  id: ID;
  pay_no: string;
  settlement_id: ID | null;
  settle_no: string | null;
  order_id: ID | null;
  order_no: string | null;
  party_id: ID;
  party_name: string;
  amount_fen: number;
  method: PaymentMethod;
  trade_no: string | null;
  payee_name: string;
  /** 转账付款选定的收款账号（对应库里的 `payment_record.account_enc`，只在写入路径，列表不外显） */
  account?: string | null;
  /**
   * 实际收款主体档案 id（03 §9.18，迁移 0053）。本人直付＝售粮人，代付粮款＝代发组织。
   * null＝历史行无从判定，界面显示「历史代收，渠道未记录」。
   */
  payee_party_id?: ID | null;
  /** 收款用途（本人直付 / 代付粮款）；null 同上 */
  payee_purpose?: PayeePurpose | null;
  /** 我方付款资金账户（0056）：id + 付款那一刻的账户快照；历史流水为 null（未登记） */
  payee_account_id?: ID | null;
  payer_account_id?: ID | null;
  payer_account_name?: string | null;
  payer_bank_name?: string | null;
  payer_holder_name?: string | null;
  payer_account_tail?: string | null;
  payee_account_tail?: string | null;
  payee_bank_name?: string | null;
  payee_holder_name?: string | null;
  paid_at: string;
  operator_id: ID;
  voucher_no: string | null;
  reversed: 0 | 1;
  remark: string | null;
}

/** 批量付款的一张票：结算单号 + 本次为它付的金额（默认 = 该票当前尚欠） */
export interface BatchPayLine {
  settle_no: string;
  amount_fen: number;
}

export interface BatchPayInput {
  lines: BatchPayLine[];
  method: PaymentMethod;
  trade_no?: string | null;
  /** 我方付款资金账户 id（0056）：同一汇总批次共用 */
  payee_account_id?: ID | null;
  payer_account_id?: ID | null;
  operator_id?: ID;
}

/** 批量付款回执：汇总付款单号（HZ）+ 本次合计 + 逐票写库后的最新状态（前端逐票出结算凭证用） */
export interface BatchPayResult {
  batch_no: string;
  total_fen: number;
  settlements: Settlement[];
}

/* ============================ 农户签约与粮款代发（03 §9.37/§9.38，首期） ============================
 * 与 `src-tauri/src/disbursement.rs` 的 DTO 逐字一致。口径要点（别在界面里重新发明）：
 *  - **组织与农户共用一份档案**：这里的 name/开户行/账号都来自 `party`，本模块只多一个"资格"；
 *  - **签约有效期不重叠**，到期不改 `status`，`state` 是按今天现算的那一档；
 *  - 指定组织只进待付清单、**不记支出**；`suggest`（待确认）不计入任何组织的待付。
 */

/** 代发组织一行（列表与详情头）。三段金额分别对应"两个用途分别统计"。 */
export interface DisbursementOrg {
  id: ID;
  party_id: ID;
  name: string;
  code: string;
  party_type: PartyType;
  township: string | null;
  village: string | null;
  bank_name: string | null;
  bank_account_name: string | null;
  /** 收款账户尾号（掩码后四位）。完整账号不经这条读路径出门 */
  account_tail: string | null;
  status: DisbursementOrgStatus;
  remark: string | null;
  created_at: string;
  /** 今天有效签约的户数 */
  contract_count: number;
  /** 其中挂着旧默认代收码、还没核对签约依据的户数 */
  pending_review_count: number;
  /** 受托代付未清合计（只数已指定本组织的单） */
  pending_fen: number;
  pending_count: number;
  /** 期间已付给本组织（按实际收款方与付款时间汇总） */
  paid_fen: number;
  paid_count: number;
  /** 本组织自己售粮挂着的未清额——与代发无关，分开看 */
  own_unpaid_fen: number;
}

/** 一份代发签约（农户端与组织端读的是同一行）。 */
export interface DisbursementContract {
  id: ID;
  farmer_party_id: ID;
  farmer_name: string;
  farmer_code: string;
  org_party_id: ID;
  org_name: string;
  effective_date: string;
  /** 含当日；null＝长期 */
  expiry_date: string | null;
  agreement_no: string | null;
  status: DisbursementContractStatus;
  /** 按今天现算：pending 未生效 / active 生效中 / expired 已过期 / terminated 已终止 */
  state: "pending" | "active" | "expired" | "terminated";
  terminated_at: string | null;
  terminate_reason: string | null;
  remark: string | null;
  created_at: string;
  created_by_name: string;
  /** 该户挂在这一家组织名下的代发未清合计（组织页签里给，农户履历为 0） */
  pending_fen: number;
}

/** 待付清单的一行（一张结算单）。 */
export interface OrgPendingRow {
  settlement_id: ID;
  settle_no: string;
  party_id: ID;
  party_name: string;
  party_code: string;
  business_date: string;
  settled_at: string;
  order_count: number;
  payable_fen: number;
  paid_fen: number;
  unpaid_fen: number;
  /** true＝单上已指定本组织（计入组织待付）；false＝待确认 */
  designated: boolean;
  /** 依据：designated 齐 / active 今天有约 / expired 约过期 / terminated 已解约 / notstarted 未生效 / none 无约 */
  basis: "designated" | "active" | "expired" | "terminated" | "notstarted" | "none" | "legacy";
  /** 旧代收方式票（只读兼容，不能在这条路上付） */
  legacy: boolean;
}

export interface OrgPendingResult {
  org: DisbursementOrg;
  designated: OrgPendingRow[];
  suggest: OrgPendingRow[];
}

/** 一次组织汇款（同 `batch_no` 合并成一行）。 */
export interface OrgPaymentBatch {
  batch_no: string | null;
  paid_at: string;
  method: PaymentMethod;
  method_name: string;
  trade_no: string | null;
  pay_no_first: string;
  total_fen: number;
  party_count: number;
  settle_count: number;
  account_tail: string | null;
  reversed: number;
}

/** 分户清单一行（按组织 + 汇总单号出具；不含证号/手机号/完整账号）。 */
export interface OrgBreakdownRow {
  pay_no: string;
  batch_no: string | null;
  paid_at: string;
  party_id: ID;
  party_name: string;
  party_code: string;
  settle_no: string;
  order_no_first: string | null;
  amount_fen: number;
  remaining_fen: number;
  method: PaymentMethod;
  method_name: string;
  trade_no: string | null;
  /** 实际收款方＝组织全称。凭证上「售粮人 / 实际收款方 / 支付渠道」分三列印 */
  payee_name: string;
}

/** 存量待核对一行：档案挂着旧默认代收方式、库里却没有在册签约。 */
export interface ReconcileRow {
  party_id: ID;
  name: string;
  code: string;
  org_party_id: ID;
  org_name: string;
  method_code: string;
  method_name: string;
  unpaid_fen: number;
  unpaid_count: number;
}

export interface ReconcileSkip {
  farmer_party_id: ID;
  farmer_name: string;
  reason: string;
}

export interface ReconcileResult {
  created: number;
  skipped: ReconcileSkip[];
  remaining: number;
}

/** 组织简表（选一个代发组织用）。 */
export interface OrgOption {
  party_id: ID;
  name: string;
  township: string | null;
  village: string | null;
  account_tail: string | null;
  bank_name: string | null;
}

export interface OrgRegionRow {
  township: string | null;
  village: string | null;
  org_count: number;
}

/** 按组织汇总登记付款的入参。`total_fen` 是界面「本次登记」那一格，逐票合计必须等于它。 */
export interface OrgPayInput {
  org_party_id: ID;
  lines: BatchPayLine[];
  method: PaymentMethod;
  total_fen: number;
  trade_no?: string | null;
  /** 解约/换签后仍登记该户代发粮款的复核确认（默认 false＝无生效协议即拦） */
  confirm_terminated?: boolean;
  /** P0-05：弹窗核对的组织账户尾号；提交时档案改卡即整批退回重确认 */
  expected_account_tail?: string | null;
  operator_id?: ID;
  remark?: string | null;
  /** 我方付款资金账户 id（0056）：整批共用 */
  payee_account_id?: ID | null;
  payer_account_id?: ID | null;
}

/** 单据上改收款方。已付过款的单会被命令层拒绝（部分付款后锁定收款主体）。 */
export interface DesignateInput {
  settle_no: string;
  payee_choice: SettlementPayeeChoice;
  org_party_id?: ID | null;
  /** 已经指定过一家组织时，改付必须说明依据 */
  reason?: string | null;
}

/** 新建/启用一家代发组织（从已有单位启用资格时只带 party_id + 地区） */
export interface OrgEnableInput {
  party_id: ID;
  township?: string | null;
  village?: string | null;
  remark?: string | null;
}

export interface OrgUpdateInput extends OrgEnableInput {}

export interface OrgStatusInput {
  party_id: ID;
  status: DisbursementOrgStatus;
  /** 还有有效签约或未清单据时的二次确认 */
  force?: boolean;
  reason?: string | null;
}

/** 签约入参。`replace=true` 才允许把区间重叠的在册旧约终止后另建（换签），否则一律拒绝。 */
export interface ContractSaveInput {
  farmer_party_id: ID;
  org_party_id: ID;
  effective_date: string;
  expiry_date?: string | null;
  agreement_no?: string | null;
  remark?: string | null;
  replace?: boolean;
}

export interface ContractTerminateInput {
  id: ID;
  reason: string;
}

export interface ReconcileConfirmInput {
  items: { farmer_party_id: ID; org_party_id: ID; effective_date: string }[];
}

export interface PrintLog {
  id: ID;
  /**
   * 打印的单据种类。**值域就是 `print_log.doc_type` 那一列的 CHECK**（03 §9.19），
   * 也与前端场景 id `ReceiptScenario` 逐字相同——`silent.ts` 把 scenario 原样写进这一列，
   * 中间没有第二份映射，所以三处必须一起改（钉它的是 receipt-code 自检 N 段）。
   */
  doc_type: "weigh_order" | "quality_report" | "settlement_voucher" | "payment_receipt" | "outbound_order" | "outbound_voucher" | "ledger" | "daily_report";
  doc_no: string;
  copies: number;
  paper: PaperId;
  printer_name: string;
  channel: PrintChannel;
  is_reprint: 0 | 1;
  authorized_by: ID | null;
  result: "success" | "failed";
  error_msg: string | null;
  printed_at: string;
  operator_id: ID;
}

export interface DeviceConfig {
  id: ID;
  code: string;
  name: string;
  kind: DeviceKind;
  driver: string;
  /** 已解析的展示用配置（真实实现是 config_json 文本） */
  config: Record<string, string | number | boolean>;
  is_enabled: 0 | 1;
  is_mock: 0 | 1;
  is_default: 0 | 1;
  last_status: DeviceStatus;
  last_ok_at: string | null;
  last_error: string | null;
  err_count: number;
}

export interface AuditLog {
  id: ID;
  at: string;
  actor_id: ID;
  actor_name: string;
  action: string;
  entity: string;
  entity_no: string | null;
  reason: string | null;
  /** 物理删除前的整行快照（真库 audit_log.before_json，仅 order.delete 写） */
  before_json?: string | null;
  authorized_by: string | null;
  result: "ok" | "denied" | "error";
}

export interface AppSetting {
  key: string;
  value: string;
  label: string;
  group: "doc" | "weigh" | "settle" | "print" | "retain" | "session" | "other";
  /**
   * 纯展示层控件类型（与库里 value_type 是两回事）；warehouse＝候选取自仓房档案，参数页现取现列；
   * custom_papers＝自定义纸型登记表（json），参数页只给摘要与「管理…」入口，增删改名走弹窗
   */
  kind: "text" | "number" | "bool" | "select" | "warehouse" | "custom_papers";
  options?: { value: string; label: string }[];
  hint?: string;
}

/* ---------------------------------------------------------------------- 查询 */

export interface PageResult<T> {
  rows: T[];
  total: number;
  /** 合计行，来自与列表同一趟扫描（真实实现为窗口函数） */
  summary: {
    count: number;
    net_01kg: number;
    settle_01kg: number;
    goods_fen: number;
    payable_fen: number;
  };
}

export interface OrderFilters {
  dateFrom?: string;
  dateTo?: string;
  status?: OrderStatus | "all";
  varietyId?: ID | "all";
  /** 按商品的「类别」（商品多级分类的父级文本）过滤；"all" / 缺省 = 不筛。与 varietyId 各自独立 */
  category?: string | "all";
  /** 按质检等级（磅单 `grade` 文本）过滤；"all" / 缺省 = 不筛。等级字典按商品各定一套，跨商品时比的是等级名本身 */
  grade?: string | "all";
  paymentStatus?: PaymentStatus | "all";
  weightSource?: WeightSource | "all";
  partyId?: ID | "all";
  /**
   * 按**代发组织**过滤（进货台账「代发组织」查询项）：磅单归属的代发组织 = 该组织档案 id。
   * 口径与票面 agency_payee_name 同源（已结算看结算单收款组织，未结算看生效签约/默认代发方式）。
   * "all" / 缺省 = 不筛。与真库 `list_orders` 同源。
   */
  agencyOrgId?: ID | "all";
  keyword?: string;
  page?: number;
  pageSize?: number;
  sort?: "registered_at" | "payable_amount_fen" | "settlement_weight_01kg" | "order_no";
  order?: "asc" | "desc";
}

export interface Dashboard {
  /**
   * 选定区间（business_date 闭区间 from~to）的汇总。字段名不叫 `today`：
   * 看板已支持今天/昨天/近 7 天/近 30 天/本月/上月，这里始终是"当前所选区间"的值，
   * 区间文案由页面的时间选择器承载，不写死在字段名里（05 §3）。
   */
  summary: {
    orders: number;
    net_01kg: number;
    settle_01kg: number;
    goods_fen: number;
    payable_fen: number;
    paid_fen: number;
    credit_fen: number;
    manualCount: number;
    rejectCount: number;
  };
  openOrders: {
    order_no: string;
    party_name: string;
    status: OrderStatus;
    variety_name: string;
    since_minutes: number;
    overdue: boolean;
  }[];
  alerts: {
    level: Tone;
    title: string;
    detail: string;
    action: string;
    href: string;
  }[];
  trend: { date: string; net_01kg: number; goods_fen: number; orders: number }[];
  byVariety: { variety_code: string; variety_name: string; net_01kg: number; goods_fen: number }[];
  byPartyType: { type: PartyType; label: string; orders: number; net_01kg: number }[];
  hourCurve: { hour: number; orders: number }[];
  /**
   * 看板设备面板：桌面端来自真库 `device_config`（启用设备），与上方告警同源。
   * 设备中心整模块换真库前，页面不再借道 `listDevices`（mock），
   * 避免出现"面板一套设备、告警另一套"的分裂口径。
   */
  devices: {
    code: string;
    name: string;
    kind: DeviceKind;
    is_enabled: 0 | 1;
    last_status: DeviceStatus;
    last_error: string | null;
  }[];
}

export interface DailyReport {
  date: string;
  rows: {
    variety_name: string;
    variety_code: string;
    orders: number;
    parties: number;
    gross_01kg: number;
    tare_01kg: number;
    net_01kg: number;
    deduct_01kg: number;
    settle_01kg: number;
    goods_fen: number;
    deduction_fee_fen: number;
    payable_fen: number;
    paid_fen: number;
    credit_fen: number;
    avg_moisture_001pct: number | null;
    manual_count: number;
    reject_count: number;
  }[];
  total: {
    orders: number;
    parties: number;
    net_01kg: number;
    settle_01kg: number;
    goods_fen: number;
    payable_fen: number;
    paid_fen: number;
    credit_fen: number;
  };
  prevDayNet_01kg: number;
  lastWeekNet_01kg: number;
}

export interface QualityReport {
  dateFrom: string;
  dateTo: string;
  byVariety: {
    variety_name: string;
    variety_code: string;
    /** 期间内该商品全部磅单数（含拒收），拒收率的分母 */
    orders: number;
    /** 有生效质检单的样本数，超基准率的分母 */
    samples: number;
    avg_moisture: number | null;
    avg_impurity: number | null;
    avg_unsound: number | null;
    over_moisture: number;
    over_impurity: number;
    /** 水分/杂质/不完善粒任一超国标的样本数（已去重，≤ samples） */
    over_any: number;
    reject: number;
    /** 以下两项仅统计参与汇总的完成单，扣量率 = deduct / net */
    net_01kg: number;
    deduct_01kg: number;
  }[];
  /** 按上级分类 roll-up（03 §9.30）：字段与 byVariety 同构、去掉商品编码；未归类并入「未分类」。
   *  各分类之和 == byVariety 全体之和。 */
  byCategory: {
    category_name: string;
    orders: number;
    samples: number;
    avg_moisture: number | null;
    avg_impurity: number | null;
    avg_unsound: number | null;
    over_moisture: number;
    over_impurity: number;
    over_any: number;
    reject: number;
    net_01kg: number;
    deduct_01kg: number;
  }[];
  gradeDist: { variety_name: string; grades: { grade: Grade; count: number }[] }[];
  moistureBuckets: { label: string; count: number }[];
}

export interface PartyRankRow {
  party_id: ID;
  name: string;
  party_type: PartyType;
  orders: number;
  net_01kg: number;
  goods_fen: number;
  paid_fen: number;
  credit_fen: number;
  last_date: string;
  avg_tare_01kg: number | null;
}

export interface StaffLoadRow {
  user_id: ID;
  name: string;
  role: Role;
  orders: number;
  manual_count: number;
  manual_ratio: number;
  void_count: number;
  override_count: number;
  reprint_count: number;
}

export interface LedgerRow {
  seq: number;
  business_date: string;
  order_no: string;
  party_name: string;
  party_type: PartyType;
  id_card_no: string;
  /** 台账那一格证号点开看全号走的就是这条键（`party_id_card`），与 Rust `LedgerRow.party_id` 同序 */
  party_id: number;
  address: string;
  variety_name: string;
  grade: Grade | null;
  vehicle_no: string | null;
  warehouse_name: string | null;
  gross_weight_01kg: number | null;
  tare_weight_01kg: number | null;
  net_weight_01kg: number | null;
  deduct_total_01kg: number;
  settlement_weight_01kg: number | null;
  moisture_001pct: number | null;
  impurity_001pct: number | null;
  price_fen_per_ton: number | null;
  goods_amount_fen: number | null;
  deduction_fee_fen: number;
  payable_amount_fen: number | null;
  paid_amount_fen: number;
  credit_amount_fen: number;
  payment_method: PaymentMethod | null;
  weight_source: WeightSource;
  weigher_name: string;
  inspector_name: string;
  settled: boolean;
}

/* =============================================================== 粮食出库（02 §M11） */

/** 出库单行。字段与 `src-tauri/src/outbound.rs::OutboundOrder` 逐字一致。 */
export interface OutboundOrder {
  id: number;
  order_no: string;
  business_date: string;
  kind: OutboundKind;
  status: OutboundStatus;
  party_id: number | null;
  party_name: string | null;
  /** 非档案领出方（部门/用途对象），登记出库可只填这一栏 */
  counterparty_label: string | null;
  variety_id: number | null;
  variety_name: string | null;
  grade: Grade | null;
  warehouse_id: number;
  warehouse_name: string;
  slot_id: number | null;
  slot_label: string | null;
  vehicle_no: string | null;
  net_weight_01kg: number | null;
  /** 手填那格写 manual；上过磅之后看「当前采用的那一捕是不是手录」——被复称换掉的手录行不再决定性质 */
  weight_source: WeightSource;
  price_fen_per_ton: number | null;
  goods_amount_fen: number | null;
  payment_status: PaymentStatus;
  /** 超库存出库时服务端复算后自动写入的那句警示；null＝账面够用 */
  stock_warning: string | null;
  void_reason: string | null;
  remark: string | null;
  created_at: string;
  created_by: number;
  created_name: string;
  completed_at: string | null;
  completed_by: number | null;
  completed_name: string | null;
  /** 最后一次改动时间；作废单的时间轴节点取它（表里没有单独的作废时间列） */
  updated_at: string | null;
  /**
   * 毛重 / 皮重（0.1kg，当前采用值）。与 §9.11 磅单同名同单位。
   * 两者都在＝这一单上过磅，净重由 毛 − 皮 得出、`weight_source` 标「地磅」；
   * 都为空＝纯手填那一条老路。挂在末尾与 Rust `OutboundOrder` 的字段序一致。
   */
  gross_weight_01kg: number | null;
  tare_weight_01kg: number | null;
  /** 司机名（0035，选填）：出库现场车来车走，没有司机信息留空照常出库。与 Rust 一样追加在尾 */
  driver_name: string | null;
  /**
   * 销售计价方式（0066）：`weight` 称重（缺省档，存量单全在这一档）| `piece` 按件。
   * 按件时货款 = 件数 × 元/件，净重 = 件数 × 每件折算重量（照写进 net_weight_01kg，
   * 库存账不分叉）。与 Rust `OutboundOrder` 一样追加在尾。
   */
  sale_mode: OutboundSaleMode;
  /** 按件销售：件数（件）。称重档恒 null */
  piece_count: number | null;
  /** 按件销售：单价（分/件）。称重档恒 null */
  price_fen_per_piece: number | null;
  /** 按件销售：每件折算净重（0.1kg）。称重档恒 null */
  piece_weight_01kg: number | null;
  /** 按袋计量（0067）：所选袋型 id；非按袋档恒 null */
  bag_type_id: number | null;
  /** 袋型名称快照（0067）：保存当时的袋型名，之后改名/停用不动历史票面 */
  bag_type_name: string | null;
  /** 人工费用合计（分）：已确认 fee_record 的 amount_fen 之和（列表/导出派生字段） */
  fee_total_fen?: number;
  /** 人工费用明细文本，与入站侧同口径 */
  fee_detail?: string;
  /** 每条人工费用记录的结构化摘要（详情/出票才带）：打印模板按单个费用项目取金额与工人 */
  fee_lines?: FeeDocLine[];
}

/** 一条库存流水。字段与 `src-tauri/src/stock.rs::MovementRow` 逐字一致。 */
export interface StockMovementRow {
  id: number;
  kind: "in" | "out" | "transfer" | "loss" | "adjust";
  /** 带符号变动量（0.1kg）：入库为正、出库为负 */
  signed_01kg: number;
  weight_01kg: number;
  order_id: number | null;
  order_no: string | null;
  outbound_id: number | null;
  outbound_no: string | null;
  party_id: number | null;
  party_name: string | null;
  variety_id: number | null;
  variety_name: string | null;
  grade: string | null;
  warehouse_id: number | null;
  warehouse_name: string | null;
  from_warehouse_id: number | null;
  from_warehouse_name: string | null;
  to_warehouse_id: number | null;
  to_warehouse_name: string | null;
  amount_fen: number | null;
  business_date: string;
  operated_at: string;
  operator_name: string;
  /** 红冲的对称入库行指回被它冲掉的那条出库行 */
  reversal_of_id: number | null;
  remark: string | null;
  /** 库存调拨单（0061）：调拨原行与红冲行都挂它，普通入出库行为空 */
  transfer_id: number | null;
  transfer_no: string | null;
  /** 库存盘点单（0062）：盘盈/盘亏及其红冲挂它；账平盘点不产流水 */
  count_id: number | null;
  count_no: string | null;
  /** 损耗单（0062）：损耗出仓及其红冲回仓挂它 */
  loss_id: number | null;
  loss_no: string | null;
  /** 加工单（0065）：加工领料（out）/加工产出（in）及其红冲挂它，一张单多条流水 */
  processing_id: number | null;
  processing_no: string | null;
  /** 红冲行指回的原流水方向：业务定名按原业务算（盘亏的红冲行 kind=in，仍叫「盘亏红冲」） */
  reversal_of_kind: string | null;
}

/** 出库单详情：单据本身 + 它在库存账上留下的流水 + 它的称重轨迹。 */
export interface OutboundDetail extends OutboundOrder {
  movements: StockMovementRow[];
  /**
   * 称重轨迹（0029 起与磅单共用 `weigh_record`，按 `doc_kind` 各取各家）。
   * 空数组＝这一单没上过磅（纯手填净重），不是"读不到"——界面对这两种要分开说。
   */
  records: WeighRecord[];
  /**
   * 过磅抓拍墙（与磅单侧同判据：attachment 按 `biz_type='scale_capture'` 挂在 adopted 轨迹上）。
   * 空数组＝没有已被采纳的轨迹挂图。
   */
  photos: CapturePhoto[];
  /**
   * 这张出库单打过的票（0030 / F11.7 出库码单，出库磅单起另有 `outbound_voucher`）。
   * 详情页据此显示「已打 N 张」并决定下一次算不算补打。
   * 后端按 `doc_type IN ('outbound_order','outbound_voucher')` + 单号查，不是只按号——
   * 同站同月的磅单与出库单会撞成同一串数字。
   */
  prints: PrintLog[];
}

/** 结存矩阵一行（仓房 × 商品）。与 `stock.rs::BalanceRow` 逐字一致。 */
export interface StockBalanceRow {
  warehouse_id: number;
  warehouse_code: string;
  warehouse_name: string;
  variety_id: number | null;
  variety_code: string | null;
  variety_name: string | null;
  /** 账面结存（0.1kg）= Σ入 − Σ出 */
  balance_01kg: number;
  in_01kg: number;
  out_01kg: number;
  /** 已称完但还没结算入账、去向定到本仓房的部分（不计入 balance_01kg） */
  pending_in_01kg: number;
  last_move_at: string | null;
}

/** 制单/改单入参。order_no 空＝新建，带单号＝改草稿。 */
export interface OutboundSaveInput {
  order_no?: string | null;
  kind: OutboundKind;
  business_date?: string | null;
  party_id?: number | null;
  counterparty_label?: string | null;
  variety_id?: number | null;
  grade?: string | null;
  warehouse_id: number;
  slot_id?: number | null;
  vehicle_no?: string | null;
  /** 司机名（0035，选填）：不填留空，照常保存出库 */
  driver_name?: string | null;
  net_weight_01kg?: number | null;
  price_fen_per_ton?: number | null;
  /** 计量方式（0066/0067）：缺省 weight；`piece` 为按件/按袋，数量×单件（袋）重量折净重，销售可按件[袋]价或按公斤价二选一 */
  sale_mode?: OutboundSaleMode;
  piece_count?: number | null;
  price_fen_per_piece?: number | null;
  piece_weight_01kg?: number | null;
  /** 按袋计量（0067）：所选袋型 id；仅 `sale_mode='piece'` 时允许 */
  bag_type_id?: number | null;
  remark?: string | null;
  /** 建单必填费用项目的选择（收款对象或免收）；仅新建/改草稿时生效 */
  fees?: { fee_item_id: number; exempt?: boolean; provider_id?: number | null }[];
  operator_id: number;
}

/** 完成出库入参（净重已在制单/改单时填好）。 */
export interface OutboundCompleteInput {
  order_no: string;
  operator_id: number;
}

/** 作废 / 红冲入参，reason ≥6 字。 */
export interface OutboundCloseInput {
  order_no: string;
  reason: string;
  operator_id: number;
}

/**
 * 出库单称重入参（0029）。与磅单侧 `CaptureInput` 同形但窄两处：没有皮重容差、
 * 也没有历史授权放行（理由见 `outbound.rs` 模块头）。抓拍这一段与磅单侧同构：
 * 本机 USB 摄像头帧由前端就地取（`frames`），IP 摄像机靠 `has_photo` 声明在线后
 * 由服务端自行 HTTP 抓图。
 */
export interface OutboundCaptureInput {
  order_no: string;
  /** gross＝重车（毛重）/ tare＝空车（皮重），值域同 §9.12 `weigh_type` */
  weigh_type: "gross" | "tare";
  weight_01kg: number;
  /** scale＝捕获仪表读数；manual＝人照着装磅显/小票敲的数（永久标记，迎检必查） */
  source: WeightSource;
  /** 仪表原始帧，迎检时对回仪表报文；手录不传 */
  raw_frame?: string | null;
  operator_id: number;
  /** 抓拍开关的自我声明（当时摄像头在线），离线时不堵那几秒网络 */
  has_photo?: boolean;
  /** 本机 USB 摄像头的帧（空串由后端逐条丢弃）；IP 摄像机不在此列 */
  frames?: { device_id: number; b64: string }[];
}

export interface OutboundFilters {
  date_from?: string;
  date_to?: string;
  status?: OutboundStatus | "all";
  kind?: OutboundKind | "all";
  warehouse_id?: number | null;
  variety_id?: number | null;
  /** 净重精确匹配（损耗弹窗「同日同量」查重服务端过滤，复查 §6） */
  net_weight_01kg?: number | null;
  keyword?: string;
  page?: number;
  page_size?: number;
}

export interface OutboundPage {
  rows: OutboundOrder[];
  total: number;
  summary: { count: number; net_01kg: number; goods_fen: number };
}

export interface MovementFilters {
  warehouse_id?: number | null;
  variety_id?: number | null;
  kind?: StockMovementRow["kind"] | "all";
  date_from?: string;
  date_to?: string;
  page?: number;
  page_size?: number;
}

export interface MovementPage {
  rows: StockMovementRow[];
  total: number;
  /** 筛选范围内全部流水的带符号净变动（0.1kg），与 total 同口径，不分页（复查 §6） */
  net_01kg: number;
}

/* ------------------------------------------------------------------ 库存调拨
 * 与 src-tauri/src/stock_transfer.rs 的 DTO 逐字同源（0061）。
 */

export interface StockTransferRow {
  id: number;
  transfer_no: string;
  business_date: string;
  from_warehouse_id: number;
  from_warehouse_name: string;
  to_warehouse_id: number;
  to_warehouse_name: string;
  variety_id: number;
  variety_name: string;
  /** 调拨重量（0.1kg，恒正数；方向由仓房端别决定） */
  weight_01kg: number;
  status: StockTransferStatus;
  remark: string | null;
  operator_id: number;
  operator_name: string;
  operated_at: string;
  reverse_reason: string | null;
  reversed_by: number | null;
  reversed_by_name: string | null;
  reversed_at: string | null;
}

/** 单据 + 关联流水：确认两条（out→in），红冲后四条。 */
export interface StockTransferDetail extends StockTransferRow {
  movements: StockMovementRow[];
}

export interface StockTransferFilters {
  date_from?: string;
  date_to?: string;
  warehouse_id?: number | null;
  variety_id?: number | null;
  page?: number;
  page_size?: number;
}

export interface StockTransferPage {
  rows: StockTransferRow[];
  total: number;
}

export interface StockTransferCreateInput {
  request_id: string;
  business_date: string;
  from_warehouse_id: number;
  to_warehouse_id: number;
  variety_id: number;
  weight_01kg: number;
  remark?: string | null;
}

export interface StockTransferReverseInput {
  transfer_id: number;
  request_id: string;
  reason: string;
}

/* ---------------------------------------------------------- 库存盘点与损耗（0062）
 * 与 src-tauri/src/stock_count.rs / stock_loss.rs / stock.rs 的 DTO 逐字同源。
 */

/** `stock_snapshot` 返回：弹窗取数快照。加载失败禁止制单（§6.1/§7.1）。 */
export interface StockSnapshot {
  warehouse_id: number;
  variety_id: number;
  /** 账面结存（0.1kg），与结存矩阵同一判据 */
  balance_01kg: number;
  /** 待入账量（0.1kg）：实盘口径要排除的部分 */
  pending_in_01kg: number;
  /** 库存版本指纹：确认时原样带回，服务端重算比对（§8.2） */
  revision: string;
  fetched_at: string;
}

export interface StockCountRow {
  id: number;
  count_no: string;
  business_date: string;
  warehouse_id: number;
  warehouse_name: string;
  variety_id: number;
  variety_name: string;
  /** 确认那一刻的账面快照（0.1kg） */
  book_01kg: number;
  /** 确认那一刻的待入账量（0.1kg） */
  pending_in_01kg: number;
  /** 「实盘已排除待入账粮食」勾选留痕（0/1） */
  pending_excluded: number;
  counted_01kg: number;
  /** 有符号差异 = 实盘 − 账面：正盘盈、负盘亏、零账平 */
  diff_01kg: number;
  diff_reason: string | null;
  status: StockCountStatus;
  remark: string | null;
  operator_id: number;
  operator_name: string;
  operated_at: string;
  reverse_reason: string | null;
  reversed_by: number | null;
  reversed_by_name: string | null;
  reversed_at: string | null;
}

/** 单据 + 关联流水：账平零条；有差异一条；红冲再补一条反向行。 */
export interface StockCountDetail extends StockCountRow {
  movements: StockMovementRow[];
}

export interface StockCountFilters {
  date_from?: string;
  date_to?: string;
  warehouse_id?: number | null;
  variety_id?: number | null;
  /** gain 盘盈 / loss 盘亏 / flat 账平 */
  result?: StockCountResult | "all";
  status?: StockCountStatus | "all";
  /** |差异| 精确匹配（损耗弹窗同日同量查重的服务端过滤） */
  diff_abs_01kg?: number | null;
  page?: number;
  page_size?: number;
}

export interface StockCountPage {
  rows: StockCountRow[];
  total: number;
  /** 有效盘盈合计（全筛选范围，排除已红冲） */
  gain_01kg: number;
  /** 有效盘亏合计（正数） */
  loss_01kg: number;
}

export interface StockCountCreateInput {
  request_id: string;
  warehouse_id: number;
  variety_id: number;
  revision: string;
  counted_01kg: number;
  diff_reason?: string | null;
  remark?: string | null;
  pending_excluded: boolean;
}

export interface StockCountReverseInput {
  count_id: number;
  request_id: string;
  reason: string;
}

export interface StockLossRow {
  id: number;
  loss_no: string;
  business_date: string;
  warehouse_id: number;
  warehouse_name: string;
  variety_id: number;
  variety_name: string;
  loss_type: StockLossType;
  calc_mode: StockLossCalcMode;
  /** 作业前重量（direct 录入为空） */
  before_weight_01kg: number | null;
  /** 作业后重量——本次作业产出，不是整仓实盘数 */
  after_weight_01kg: number | null;
  loss_01kg: number;
  moisture_before: number | null;
  moisture_after: number | null;
  /** 确认前后的整仓结存快照 */
  balance_before_01kg: number;
  balance_after_01kg: number;
  status: StockLossStatus;
  remark: string | null;
  operator_id: number;
  operator_name: string;
  operated_at: string;
  reverse_reason: string | null;
  reversed_by: number | null;
  reversed_by_name: string | null;
  reversed_at: string | null;
}

/** 单据 + 关联流水：确认一条 out；红冲再补一条 in。 */
export interface StockLossDetail extends StockLossRow {
  movements: StockMovementRow[];
}

export interface StockLossFilters {
  date_from?: string;
  date_to?: string;
  warehouse_id?: number | null;
  variety_id?: number | null;
  loss_type?: StockLossType | "all";
  status?: StockLossStatus | "all";
  /** 损耗量精确匹配（同日同量查重的服务端过滤） */
  loss_01kg?: number | null;
  page?: number;
  page_size?: number;
}

export interface StockLossPage {
  rows: StockLossRow[];
  total: number;
  /** 有效损耗合计（全筛选范围，排除已红冲） */
  loss_sum_01kg: number;
}

export interface StockLossCreateInput {
  request_id: string;
  business_date: string;
  warehouse_id: number;
  variety_id: number;
  revision: string;
  loss_type: StockLossType;
  calc_mode: StockLossCalcMode;
  before_weight_01kg?: number | null;
  after_weight_01kg?: number | null;
  loss_01kg?: number | null;
  moisture_before?: number | null;
  moisture_after?: number | null;
  remark?: string | null;
  /** 全部损耗（= 当前可用量）的二次确认标记 */
  confirm_full: boolean;
}

export interface StockLossReverseInput {
  loss_id: number;
  request_id: string;
  reason: string;
}

/* ------------------------------------------------------------------ 加工业务（0065）
 * 与 src-tauri/src/processing.rs 的 DTO 逐字同源。
 * 记账只写 stock_movement 的 in/out 真方向，「加工」语义由 processing_id 反查。
 */

/** 加工单台账行（不含明细）。与 Rust `ProcessingRow` 逐字一致。 */
export interface ProcessingOrderRow {
  id: number;
  processing_no: string;
  business_date: string;
  batch_no: string | null;
  workshop: string | null;
  status: ProcessingStatus;
  total_input_01kg: number;
  total_output_01kg: number;
  loss_01kg: number;
  stock_warning: string | null;
  remark: string | null;
  operator_id: number;
  operator_name: string;
  created_at: string;
  updated_at: string | null;
  confirmed_by_name: string | null;
  confirmed_at: string | null;
  void_reason: string | null;
  voided_by_name: string | null;
  voided_at: string | null;
  reverse_reason: string | null;
  reversed_by_name: string | null;
  reversed_at: string | null;
  /** 0072 完工落定的人工费用合计（分）；草稿为 0 */
  fee_total_fen: number;
}

export interface ProcessingInputRow {
  id: number;
  warehouse_id: number;
  warehouse_name: string;
  variety_id: number;
  variety_name: string;
  grade: string | null;
  weight_01kg: number;
  /** 0072 本行投料所选人工费用价格档 */
  fee_rate_id: number | null;
  fee_rate_name: string | null;
  fee_rate_fen: number | null;
}

export interface ProcessingOutputRow {
  id: number;
  warehouse_id: number;
  warehouse_name: string;
  variety_id: number;
  variety_name: string;
  grade: string | null;
  output_role: ProcessingOutputRole;
  weight_01kg: number;
  /** 实际出成率（万分比）= 本行产出 ÷ 投入合计 × 10000，服务端重算 */
  yield_001pct: number;
}

/** 加工单详情：主表 + 投入 + 产出 + 关联库存流水。 */
export interface ProcessingDetail extends ProcessingOrderRow {
  inputs: ProcessingInputRow[];
  outputs: ProcessingOutputRow[];
  movements: StockMovementRow[];
  /** 0072 人工费用明细行（与 fees.rs::FeeLine 同源） */
  fee_lines: FeeDocLine[];
}

export interface ProcessingFilters {
  status?: ProcessingStatus | "all";
  date_from?: string;
  date_to?: string;
  /** 匹配加工单号 / 批号 / 车间班组 */
  keyword?: string;
  page?: number;
  page_size?: number;
}

export interface ProcessingPage {
  rows: ProcessingOrderRow[];
  total: number;
  /** 以下合计是当前筛选范围内**已完工（done）**单据的量，红冲/作废/草稿不进统计 */
  total_input_01kg: number;
  total_output_01kg: number;
  total_loss_01kg: number;
  /** 0072 已完工单据的人工费用合计（分） */
  total_fee_fen: number;
}

export interface ProcessingInputLine {
  warehouse_id: number;
  variety_id: number;
  grade?: string | null;
  weight_01kg: number;
  /** 0072 本行指定价格档；留空走默认规则解析 */
  fee_rate_id?: number | null;
}

export interface ProcessingOutputLine {
  warehouse_id: number;
  variety_id: number;
  grade?: string | null;
  output_role: ProcessingOutputRole;
  weight_01kg: number;
}

/** 新建（id 空）或改草稿（带 id）；仅 draft 可保存。明细整单替换，合计服务端重算。 */
export interface ProcessingSaveInput {
  id?: number | null;
  business_date: string;
  batch_no?: string | null;
  workshop?: string | null;
  remark?: string | null;
  inputs: ProcessingInputLine[];
  outputs: ProcessingOutputLine[];
  /** 0072 人工费用分配；不传则仅校验投料行价格档与默认规则 */
  fee_assignments?: FeeCreateAssignment[] | null;
}

export interface ProcessingConfirmInput {
  id: number;
  /** 幂等键：开窗生成一次，失败重试原样回发；同键已完工直接取回原详情 */
  request_id: string;
}

export interface ProcessingVoidInput {
  id: number;
  reason: string;
}

export interface ProcessingReverseInput {
  id: number;
  request_id: string;
  reason: string;
}

/* ------------------------------------------------------------------ 卸货管理
 * 与 src-tauri/src/unload.rs 的 DTO 逐字同源（0060 迁移）。
 */

export interface UnloadConfig {
  enabled: boolean;
  default_bearer: UnloadBearer;
  weight_basis: UnloadWeightBasis;
  default_rate_fen_per_ton: number | null;
  /** 建单时是否强制选择卸货人/班组（或农户自理） */
  worker_required: boolean;
  updated_at?: string | null;
}

export interface UnloadConfigSaveInput {
  enabled: boolean;
  default_bearer: UnloadBearer;
  weight_basis: UnloadWeightBasis;
  default_rate_fen_per_ton: number | null;
  worker_required: boolean;
  expected_updated_at?: string | null;
}

export interface UnloadWorker {
  id: ID;
  station_id: ID;
  code: string;
  name: string;
  worker_type: UnloadWorkerType;
  contact_name: string | null;
  phone: string | null;
  enabled: 0 | 1;
  remark: string | null;
  created_at: string;
  updated_at: string;
}

export interface UnloadWorkerFilters {
  keyword?: string | null;
  enabled?: number | null;
}

export interface UnloadWorkerSaveInput {
  id?: ID | null;
  code: string;
  name: string;
  worker_type: UnloadWorkerType;
  contact_name?: string | null;
  phone?: string | null;
  enabled: number;
  remark?: string | null;
  expected_updated_at?: string | null;
}

export interface UnloadRate {
  id: ID;
  station_id: ID;
  variety_id: ID;
  variety_name: string;
  worker_id: ID | null;
  worker_name: string | null;
  rate_fen_per_ton: number;
  weight_basis: UnloadWeightBasis;
  enabled: 0 | 1;
  remark: string | null;
  created_at: string;
  updated_at: string;
}

export interface UnloadRateFilters {
  variety_id?: ID | null;
  worker_id?: ID | null;
  enabled?: number | null;
}

export interface UnloadRateSaveInput {
  id?: ID | null;
  variety_id: ID;
  worker_id?: ID | null;
  rate_fen_per_ton: number;
  weight_basis: UnloadWeightBasis;
  enabled: number;
  remark?: string | null;
  expected_updated_at?: string | null;
}

export interface RateDecision {
  rate_fen_per_ton: number | null;
  weight_basis: UnloadWeightBasis;
  rate_source: UnloadRateSource | null;
  rate_id: ID | null;
  override_reason: string | null;
  message: string | null;
}

export interface UnloadRecord {
  id: ID;
  station_id: ID;
  order_id: ID;
  order_no: string;
  vehicle_no: string | null;
  business_date: string;
  status: UnloadStatus;
  unload_type: UnloadType;
  worker_id: ID | null;
  worker_name: string | null;
  variety_id: ID | null;
  variety_name: string | null;
  bearer: UnloadBearer | null;
  weight_basis: UnloadWeightBasis | null;
  weight_01kg: number | null;
  rate_id: ID | null;
  rate_source: UnloadRateSource | null;
  rate_fen_per_ton: number | null;
  override_reason: string | null;
  amount_fen: number;
  deduction_fen: number;
  operator_id: ID;
  confirmed_by: ID | null;
  confirmed_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  remark: string | null;
  paid_fen: number;
  unpaid_fen: number;
  payment_status: PaymentStatus;
}

export interface UnloadEstimate {
  weight_01kg: number | null;
  weight_state: "awaiting_weigh" | "awaiting_settlement" | "no_rate" | "ready" | "self";
  amount_fen: number;
  deduction_fen: number;
  other_deduction_fen: number;
  total_deduction_fen: number;
  goods_amount_fen: number | null;
  payable_amount_fen: number | null;
  message: string | null;
}

export interface UnloadView {
  order_id: ID;
  order_no: string;
  business_date: string;
  order_status: OrderStatus;
  vehicle_no: string | null;
  variety_id: ID | null;
  variety_name: string | null;
  price_fen_per_ton: number | null;
  net_weight_01kg: number | null;
  settlement_weight_01kg: number | null;
  package_deduct_01kg: number;
  moisture_deduct_01kg: number;
  impurity_deduct_01kg: number;
  other_deduct_01kg: number;
  deduction_fee_fen: number;
  fee_deduction_fen: number;
  record: UnloadRecord | null;
  config: UnloadConfig;
  rate: RateDecision;
  estimate: UnloadEstimate;
  paid_fen: number;
  unpaid_fen: number;
  payment_status: PaymentStatus;
}

export interface UnloadAssignInput {
  order_id: ID;
  expected_version: number;
  unload_type: UnloadType;
  worker_id?: ID | null;
  bearer?: UnloadBearer | null;
  override_rate_fen_per_ton?: number | null;
  override_reason?: string | null;
  remark?: string | null;
}

export interface UnloadPreviewInput {
  order_id: ID;
  expected_version: number;
  package_deduct_01kg: number;
  moisture_deduct_01kg: number;
  impurity_deduct_01kg: number;
  other_deduct_01kg: number;
  other_deduction_fen: number;
}

export interface UnloadPreview {
  expected_version: number;
  status: UnloadStatus;
  unload_type: UnloadType;
  bearer: UnloadBearer | null;
  worker_id: ID | null;
  worker_name: string | null;
  weight_basis: UnloadWeightBasis | null;
  rate_id: ID | null;
  rate_source: UnloadRateSource | null;
  rate_fen_per_ton: number | null;
  override_reason: string | null;
  estimate: UnloadEstimate;
  paid_fen: number;
  unpaid_fen: number;
  payment_status: PaymentStatus;
}

export interface UnloadSettleInput {
  expected_version: number;
  other_deduction_fen: number;
  weight_01kg: number;
  rate_fen_per_ton: number | null;
  amount_fen: number;
  deduction_fen: number;
}

export interface UnloadRecordFilters {
  date_from?: string | null;
  date_to?: string | null;
  worker_id?: ID | null;
  status?: UnloadStatus | null;
  variety_id?: ID | null;
  bearer?: UnloadBearer | null;
  /** 仅已确认且当前仍有未付余额的作业（工费结算选车次用） */
  unpaid_only?: boolean | null;
  /** asc 按业务日、磅单升序；默认 desc */
  sort?: "asc" | "desc" | null;
  page?: number | null;
  page_size?: number | null;
}

export interface UnloadRecordSummary {
  car_count: number;
  weight_01kg: number;
  amount_fen: number;
  deduction_fen: number;
  station_cost_fen: number;
  paid_fen: number;
  unpaid_fen: number;
  pending_count: number;
  pending_weight_01kg: number;
}

export interface UnloadRecordPage {
  rows: UnloadRecord[];
  total: number;
  page: number;
  page_size: number;
  summary: UnloadRecordSummary;
}

export interface UnloadWorkerSummaryRow {
  worker_id: ID;
  worker_name: string;
  worker_enabled: number;
  car_count: number;
  weight_01kg: number;
  amount_fen: number;
  paid_fen: number;
  unpaid_fen: number;
  pending_count: number;
}

export interface UnloadPayExpectedLine {
  record_id: ID;
  expected_unpaid_fen: number;
  expected_pay_fen: number;
}

export interface UnloadPayPreviewInput {
  worker_id: ID;
  record_ids: ID[];
  amount_fen: number;
}

export interface UnloadPayLine {
  record_id: ID;
  order_id: ID;
  order_no: string;
  business_date: string;
  vehicle_no: string | null;
  weight_01kg: number | null;
  rate_fen_per_ton: number | null;
  amount_fen: number;
  paid_fen: number;
  unpaid_fen: number;
  pay_amount_fen: number;
  balance_after_fen: number;
}

export interface UnloadPayPreview {
  worker_id: ID;
  worker_name: string;
  amount_fen: number;
  total_allocated_fen: number;
  lines: UnloadPayLine[];
}

export interface UnloadPayInput extends UnloadPayPreviewInput {
  request_id: string;
  method: string;
  payer_account_id?: ID | null;
  trade_no?: string | null;
  remark?: string | null;
  expected_allocations?: UnloadPayExpectedLine[];
}

export interface UnloadPaymentRow {
  id: ID;
  station_id: ID;
  pay_no: string;
  request_id: string;
  worker_id: ID;
  worker_name: string;
  amount_fen: number;
  method: string;
  method_name: string;
  payer_account_id: ID | null;
  payer_account_name: string | null;
  payer_bank_name: string | null;
  payer_holder_name: string | null;
  payer_account_tail: string | null;
  trade_no: string | null;
  paid_at: string;
  operator_id: ID;
  operator_name: string;
  remark: string | null;
  status: UnloadPaymentStatus;
  revoked_at: string | null;
  revoked_by: ID | null;
  revoke_reason: string | null;
  created_at: string;
  detail_count: number;
}

export interface UnloadPaymentDetailRow {
  id: ID;
  payment_id: ID;
  unload_record_id: ID;
  order_no: string;
  business_date: string;
  vehicle_no: string | null;
  weight_01kg: number | null;
  rate_fen_per_ton: number | null;
  amount_fen: number;
  paid_fen_before: number;
  pay_amount_fen: number;
  balance_after_fen: number;
}

export interface UnloadPaymentDetailView {
  payment: UnloadPaymentRow;
  details: UnloadPaymentDetailRow[];
}

export interface UnloadPaymentFilters {
  date_from?: string | null;
  date_to?: string | null;
  worker_id?: ID | null;
  status?: UnloadPaymentStatus | null;
  page?: number | null;
  page_size?: number | null;
}

export interface UnloadPaymentSummary {
  paid_fen: number;
  today_paid_fen: number;
  month_paid_fen: number;
  unpaid_all_fen: number;
}

export interface UnloadPaymentPage {
  rows: UnloadPaymentRow[];
  total: number;
  page: number;
  page_size: number;
  summary: UnloadPaymentSummary;
}
