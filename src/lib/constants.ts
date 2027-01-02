/**
 * 业务枚举的中文标签与语义色，与 docs/design/03 §3.6、§4.1 同源。
 * SQLite 用 TEXT + CHECK 存枚举原文，因此这里的 value 必须与库中字符串完全一致。
 *
 * 色板规范见 05 文档 §6.2：颜色之外必须同时有中文文字，黑白打印与色弱场景要能判读。
 */

/* ------------------------------------------------------------------ 磅单状态 */

export type OrderStatus =
  | "draft"
  | "registered"
  | "qc_done"
  | "gross_weighed"
  | "tare_weighed"
  | "reweigh"
  | "to_settle"
  | "settled"
  | "paid"
  | "archived"
  | "voided"
  | "reversed"
  | "rejected";

/** tone 只描述语义，具体样式由 OrderStatusBadge 决定 */
export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

export const ORDER_STATUS: Record<
  OrderStatus,
  { label: string; tone: Tone; desc: string }
> = {
  draft: { label: "草稿", tone: "neutral", desc: "已取号未补全信息" },
  registered: { label: "已登记", tone: "neutral", desc: "农户、商品、车辆齐备，等待化验或过磅" },
  qc_done: { label: "已化验", tone: "info", desc: "化验完成，尚无重量" },
  gross_weighed: { label: "待皮重", tone: "info", desc: "已取毛重，缺皮重" },
  tare_weighed: { label: "待毛重", tone: "info", desc: "已取皮重，缺毛重" },
  reweigh: { label: "复称中", tone: "warning", desc: "净重已定但正在复称调整" },
  to_settle: { label: "待结算", tone: "info", desc: "净重与结算重量确定，待结算" },
  settled: { label: "已结算", tone: "info", desc: "已生成结算单，未必付清" },
  paid: { label: "已付清", tone: "success", desc: "粮款全部付清" },
  archived: { label: "已归档", tone: "neutral", desc: "日结后终态" },
  voided: { label: "已作废", tone: "danger", desc: "不计入任何汇总；事由与经办人永久保留" },
  reversed: { label: "已红冲", tone: "danger", desc: "被红冲单抵消的原单" },
  rejected: { label: "拒收退粮", tone: "danger", desc: "目测或化验判定拒收" },
};

/** 在途状态：看板与底栏"未完成作业"用 */
export const OPEN_STATUSES: OrderStatus[] = [
  "draft",
  "registered",
  "qc_done",
  "gross_weighed",
  "tare_weighed",
  "reweigh",
  "to_settle",
];

/** 参与汇总统计的状态（红冲单在内，其负值抵消原单；作废剔除）——03 §4.3 不变式 4 */
export const STAT_STATUSES: OrderStatus[] = [
  "to_settle",
  "settled",
  "paid",
  "archived",
  "reversed",
];

/* ---------------------------------------------------------------- 粮食出库单 */

/**
 * 出库性质。与 `domain/enums.rs::OutboundKind` 逐字同源。
 * `sale`＝销售出库（有领出方与单价、产生货款）；`record`＝登记出库
 * （领用/自用/损耗，粮出仓但不产生钱）。
 */
export type OutboundKind = "sale" | "record";

export const OUTBOUND_KIND: Record<OutboundKind, { label: string; desc: string }> = {
  sale: { label: "销售单", desc: "按净重和单价计算销售额，扣库存并挂应收" },
  record: { label: "登记出库单", desc: "领用、自用、损耗等，只记出仓，不计价，不产生应收" },
};

/**
 * 出库的计量方式（0066 按件，0067 扩展袋型与登记出库）。与 `outbound.rs::validate_save` 的
 * 值域逐字同源：`weight`＝称重（净重 × 元/吨，缺省档，存量单全在这一档）；`piece`＝按件/按袋
 * （数量 × 单件/单袋折算重量 折净重；选了袋型用固定单袋重量；销售可按件[袋]价或按公斤价，
 * 登记出库只计量不计价）。
 */
export type OutboundSaleMode = "weight" | "piece";

export const OUTBOUND_SALE_MODE: Record<OutboundSaleMode, { label: string; desc: string }> = {
  weight: { label: "称重", desc: "过磅/手填净重，货款 = 净重 × 元/公斤" },
  piece: { label: "按件 / 按袋", desc: "填件数或选袋型填袋数，净重 = 数量 × 单件/单袋重量；销售可按件[袋]价或按公斤价" },
};

/** 按件/按袋档（piece）的销售计价口径：按件[袋]价 或 按公斤价（二选一，对应后端 price_fen_per_piece / price_fen_per_ton） */
export type OutboundPiecePriceMode = "piece" | "weight";

/** 老数据/老前端可能不带这个字段：认不出来就落称重档，与后端 `clean` 缺省同一口径。 */
export function saleModeOf(mode: string | null | undefined): OutboundSaleMode {
  return mode === "piece" ? "piece" : "weight";
}

/** 出库单状态。与 `domain/enums.rs::OutboundStatus` 逐字同源。 */
export type OutboundStatus = "draft" | "done" | "voided" | "reversed";

export const OUTBOUND_STATUS: Record<
  OutboundStatus,
  { label: string; tone: Tone; desc: string }
> = {
  draft: { label: "草稿", tone: "neutral", desc: "已制单未过账，可改可废" },
  done: { label: "已出库", tone: "success", desc: "已扣库存，销售单已挂应收" },
  voided: { label: "已作废", tone: "danger", desc: "过账前作废，不动库存" },
  reversed: { label: "已红冲", tone: "warning", desc: "过账后红冲，另补一条回仓记录" },
};

/* -------------------------------------------------------------- 库存调拨 */

/** 库存调拨单状态。与 `domain/enums.rs::StockTransferStatus` 逐字同源（0061）。 */
export type StockTransferStatus = "done" | "reversed";

export const STOCK_TRANSFER_STATUS: Record<
  StockTransferStatus,
  { label: string; tone: Tone; desc: string }
> = {
  done: { label: "已完成", tone: "success", desc: "两仓已过账，只能红冲更正" },
  reversed: { label: "已红冲", tone: "warning", desc: "按原单反向冲回，原始流水保留" },
};

/* ------------------------------------------------------- 库存盘点与损耗（0062） */

/** 盘点单状态。与 `domain/enums.rs::StockCountStatus` 逐字同源。 */
export type StockCountStatus = "done" | "reversed";

export const STOCK_COUNT_STATUS: Record<
  StockCountStatus,
  { label: string; tone: Tone; desc: string }
> = {
  done: { label: "已完成", tone: "success", desc: "差额已过账，只能红冲更正；账平单本就无流水" },
  reversed: { label: "已红冲", tone: "warning", desc: "按原差额反向冲回，原始流水保留" },
};

/** 损耗单状态。与 `domain/enums.rs::StockLossStatus` 逐字同源。 */
export type StockLossStatus = "done" | "reversed";

export const STOCK_LOSS_STATUS: Record<
  StockLossStatus,
  { label: string; tone: Tone; desc: string }
> = {
  done: { label: "已完成", tone: "success", desc: "损耗已扣减，只能红冲更正" },
  reversed: { label: "已红冲", tone: "warning", desc: "损耗已回仓，原始流水保留" },
};

/** 损耗类型。与 `domain/enums.rs::StockLossType` 逐字同源（§7.1 七类）。 */
export type StockLossType =
  | "drying"
  | "sunning"
  | "screening"
  | "natural"
  | "mold"
  | "transport"
  | "other";

export const STOCK_LOSS_TYPE: Record<StockLossType, { label: string; desc: string; moisture: boolean }> = {
  drying: { label: "烘干损耗", desc: "烘干作业前后重量相减", moisture: true },
  sunning: { label: "晾晒损耗", desc: "晾晒作业前后重量相减", moisture: true },
  screening: { label: "筛选除杂", desc: "筛选/除杂作业前后重量相减", moisture: false },
  natural: { label: "自然损耗", desc: "已知损耗量直接登记", moisture: false },
  mold: { label: "霉变报损", desc: "霉变部分报损，直接登记损耗量", moisture: false },
  transport: { label: "运输损耗", desc: "站内转运产生的损耗", moisture: false },
  other: { label: "其他", desc: "直接登记损耗量，必须填写说明", moisture: false },
};

/** 损耗计算方式。与 `domain/enums.rs::StockLossCalcMode` 逐字同源。 */
export type StockLossCalcMode = "before_after" | "direct";

export const STOCK_LOSS_CALC_MODE: Record<StockLossCalcMode, { label: string; desc: string }> = {
  before_after: { label: "前后重量计算", desc: "填作业前后重量，损耗 = 前重 − 后重" },
  direct: { label: "直接填损耗量", desc: "已知损耗多少直接填，损耗率显示「—」" },
};

/* ------------------------------------------------------------ 加工业务（0065） */

/** 加工单状态。与 `domain/enums.rs::ProcessingStatus` 逐字同源（0065，与出库单同族四态）。 */
export type ProcessingStatus = "draft" | "done" | "voided" | "reversed";

export const PROCESSING_STATUS: Record<
  ProcessingStatus,
  { label: string; tone: Tone; desc: string }
> = {
  draft: { label: "草稿", tone: "neutral", desc: "已开单未过账，投入/产出可改，可作废" },
  done: { label: "已完工", tone: "success", desc: "领料已扣、产出已入仓，只能红冲更正" },
  voided: { label: "已作废", tone: "danger", desc: "过账前作废，不产生任何库存流水" },
  reversed: { label: "已红冲", tone: "warning", desc: "逐条反向冲回，原始流水保留" },
};

/** 加工产出行角色。与 `domain/enums.rs::ProcessingOutputRole` 逐字同源。 */
export type ProcessingOutputRole = "main" | "byproduct";

export const PROCESSING_OUTPUT_ROLE: Record<ProcessingOutputRole, { label: string; desc: string }> = {
  main: { label: "主产品", desc: "本次加工的目标产品（大豆油、大米、面粉）" },
  byproduct: { label: "副产品", desc: "顺带产出（油饼、油渣、米糠），同样入仓可售" },
};

/** 盘点结果（对 diff_01kg 符号的界面口径，不是库表枚举）。 */
export type StockCountResult = "gain" | "loss" | "flat";

export const STOCK_COUNT_RESULT: Record<StockCountResult, { label: string; tone: Tone }> = {
  gain: { label: "盘盈", tone: "success" },
  loss: { label: "盘亏", tone: "danger" },
  flat: { label: "账实相符", tone: "neutral" },
};

/* -------------------------------------------------------------- 磅单作废事由 */

/** 事由最短字数，与真库闸门同源（`orders.rs::void_order` 的 6 个字） */
export const VOID_REASON_MIN = 6;

/**
 * 常用作废事由的快捷选项：磅房现场一只手扶卡一只手敲字，废单来去就那么几句，
 * 先点按钮填一句完整的话，仍可手改补细节。落库的是自由文本，不是枚举码。
 * label 只给按钮上看，reason 才是进审计日志的那句话——每条都必须够
 * [`VOID_REASON_MIN`] 字，点一下就能直接提交。
 */
export const VOID_REASONS: { label: string; reason: string }[] = [
  { label: "农户取消售粮", reason: "农户临时取消售粮，车辆已卸离磅面" },
  { label: "登记信息有误", reason: "售粮人或车牌登记错误，需重新制单" },
  { label: "商品选错", reason: "粮食商品选错，需重新制单" },
  { label: "同一车重复制单", reason: "同一车辆重复制单，本单作废" },
  { label: "误触发称重", reason: "车辆未实际过磅，误触发称重" },
  { label: "读数异常", reason: "磅面读数异常，需重新过磅" },
  { label: "流转卡绑错", reason: "流转卡绑定错误，需重新发单" },
  { label: "取样与本单不符", reason: "化验取样与本单不符，需重采重检" },
];

/* ------------------------------------------------- 其余事由的快捷选项（同 VOID_REASONS 口径）
   磅房里这些话来去就那么几句，且多为闸门必填项；让不会打字的操作员现敲，
   只会得到"便宜点""质量差"这种迎检看不懂的话。点一下即填一句完整的人话，仍可手改。 */

/**
 * 事由最短字数，与 `QcPanel`（拒收原因）、`CardsPage`（卡注销原因）前端闸门同源（后端对拒收也按此卡）。
 * 改价事由已是**选填**，不再按这个字数卡提交——它只约束"写了就写完整"。
 */
export const REASON_MIN = 4;

/**
 * 改价事由快捷选项：**选填**（2026-09-14 起改的口径）。偏离价目表现行价时点一下就留一句完整人话，
 * 票面把这个价印给客户，事后才翻得到「凭什么」；不点也不拦提交（`orders.rs::settle` 与 `set_price`
 * 同口径，照价目执行的那一遍即便写了也清成 NULL）。
 * 每条仍是够 [`REASON_MIN`] 字的一句完整人话：要么写清楚，要么干脆不写，别留半句。
 */
export const PRICE_REASONS: { label: string; value: string }[] = [
  { label: "水分超扣价", value: "水分超基准，按本站扣价下调" },
  { label: "杂质超扣价", value: "杂质超基准，按本站扣价下调" },
  { label: "等级下调", value: "化验等级下调，按低一等计价" },
  { label: "外观欠佳", value: "外观色差霉粒偏多，现场议价下调" },
  { label: "无生效价目", value: "该商品该等级暂无生效价目，手工定价" },
  { label: "随行就市议价", value: "与售粮人现场议价，价格与价目表不同" },
];

/** 拒收原因：判定拒收时必填（`QcPanel`） */
export const REJECT_REASONS: { label: string; value: string }[] = [
  { label: "水分超高", value: "水分超过拒收上限，现场退粮" },
  { label: "霉变超标", value: "霉变粒超标，现场退粮" },
  { label: "气味异常", value: "气味异常有异味，现场退粮" },
  { label: "杂质太多", value: "杂质过多含土含秆，现场退粮" },
  { label: "掺假掺杂", value: "疑似掺假掺杂，现场退粮并报站长" },
  { label: "商品不符", value: "实物与登记商品不符，现场退粮" },
];

/** 流转卡注销原因（`CardsPage`，服务端要求 ≥4 字） */
export const CARD_RETIRE_REASONS: { label: string; value: string }[] = [
  { label: "农户领走遗失", value: "农户领走后遗失，已挂失停用" },
  { label: "卡面损坏", value: "流转卡破损，感应失灵无法使用" },
  { label: "升级换发新卡", value: "卡面信息过期，注销后换发新卡" },
  { label: "卡池清点回收", value: "日结账卡卡数不符，注销留存根" },
];

/** 制单备注常用语（可空，纯省手） */
export const ORDER_REMARK_PRESETS: { label: string; value: string }[] = [
  { label: "带皮带", value: "带皮带过磅" },
  { label: "需复检", value: "需复检" },
  { label: "自带编织袋", value: "自带编织袋装粮" },
  { label: "换车再来", value: "本车未卸完，换车继续售粮" },
  { label: "司机代售", value: "农户未到场，司机代售" },
];

/** 气味等文本型化验指标的常用结论（仍可手改补细节） */
export const ODOR_PRESETS: { label: string; value: string }[] = [
  { label: "正常", value: "正常" },
  { label: "无异味", value: "无异味" },
  { label: "轻微异味", value: "轻微异味" },
  { label: "有霉味", value: "有霉味" },
  { label: "异味明显", value: "异味明显" },
];

/* ------------------------------------------------ 常用语快捷选项（可后台自定义维护）
   上面那几组 presets 是「首版种子」：装库时由 0015 迁移灌进 `quick_option` 表，
   之后由站长在「基础档案 › 常用语/快捷选项」里增删改（03 §9.27、05 §3）。
   这里同时是浏览器预览 mock 的种子源，两边共用这一份默认话术。 */

/** 一句常用语归哪一类；与 Rust `masters::QUICK_OPTION_KINDS`、§9.27 的 kind 值域逐字一致 */
export type QuickOptionKind =
  | "void"
  | "price"
  | "reject"
  | "card_retire"
  | "remark"
  | "odor";

/** 后台分区里的分组名，与展示顺序（按此数组序，不按字母序） */
export const QUICK_OPTION_KINDS: { kind: QuickOptionKind; label: string; where: string }[] = [
  { kind: "void", label: "作废事由", where: "工作台 / 磅单详情作废弹窗" },
  { kind: "price", label: "改价·改判事由", where: "结算改价、磅单改判等级" },
  { kind: "reject", label: "拒收原因", where: "化验区判定拒收" },
  { kind: "card_retire", label: "流转卡注销原因", where: "流转卡页注销" },
  { kind: "remark", label: "制单备注常用语", where: "工作台登记表备注" },
  { kind: "odor", label: "气味化验结论", where: "化验区气味指标" },
];

/**
 * 车牌省份简称（民用车口径）。
 *
 * 车牌栏看着短，对不会中文输入法的人却是全场最难的一格：第一位必须是汉字。
 * 给一排点选键，剩下的字母数字用软键盘，整格就不必碰输入法。
 */
export const PLATE_PROVINCES = [
  "豫", "冀", "晋", "鲁", "皖", "苏", "京", "津", "沪", "浙", "闽", "赣", "鄂",
  "湘", "粤", "桂", "琼", "渝", "川", "贵", "云", "藏", "陕", "甘", "青", "宁",
  "新", "蒙", "辽", "吉", "黑",
];

/** 发牌机关代号字母 + 数字：按 GB 917 口径不含易混的 I、O */
export const PLATE_ALNUM = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789".split("");

/* --------------------------------------------------------------- 售粮人类型 */

export type PartyType = "farmer" | "large_grower" | "broker" | "cooperative" | "company" | "village_collective";

export const PARTY_TYPE: Record<PartyType, string> = {
  farmer: "农户",
  large_grower: "种粮大户",
  broker: "经纪人",
  cooperative: "合作社",
  company: "企业",
  village_collective: "村集体经济组织",
};

/**
 * 档案自定义字段的控件类型（03 §9.31，迁移 0043）。值域与后端
 * `domain::enums::CustomFieldType::VALUES`、库里 `data_type` 的 CHECK 三处同源，
 * 由 `tests/schema_contract.rs` 逐值比对——加一个类型必须同时补控件，否则表单里会出现填不进去的一格。
 */
export type CustomFieldType = "text" | "textarea" | "number" | "date" | "select" | "bool";

/** 维护页上给站长看的话术（不是值域，只是标签） */
export const CUSTOM_FIELD_TYPE: Record<CustomFieldType, string> = {
  text: "单行文本",
  textarea: "多行文本",
  number: "数字",
  date: "日期",
  select: "下拉选择",
  bool: "是 / 否",
};

/* ------------------------------------------------------------------ 岗位角色 */

export type Role =
  | "station_master"
  | "registrar"
  | "weigher"
  | "inspector"
  | "keeper"
  | "cashier"
  | "viewer";

export const ROLE: Record<Role, string> = {
  station_master: "站长",
  registrar: "登记员",
  weigher: "磅员",
  inspector: "化验员",
  keeper: "保管员",
  cashier: "出纳",
  viewer: "查询审计",
};

/* -------------------------------------------------------------------- 付款 */

/**
 * 付款方式码自 0047 起是开放外键（`payment_method_def`，见 §9.36），不再是固定联合类型。
 * 这里保留 `PaymentMethod = string` 与下面的兜底映射：注册表整表还没到位（首帧、浏览器预览、
 * 历史脏码）时用它显示内置渠道中文名；正常运行时应优先用 `usePaymentMethodLabel()` 取注册表名。
 */
export type PaymentMethod = string;

/** 内置 6 种渠道的兜底标签；真值以注册表为准，这里只防"取不到就显示空白" */
export const PAYMENT_METHOD: Record<string, string> = {
  cash: "现金",
  bank: "银行转账",
  wechat: "微信",
  alipay: "支付宝",
  transfer: "社保卡/一卡通",
  credit_writeoff: "挂账核销",
};

/**
 * 与 Rust `payment_methods::MethodDef` 对齐（snake_case 序列化，见 src-tauri/src/payment_methods.rs）。
 * `group` 是 0051 的分组节点、0055 起不再产生：库里删净了它，但 `kind` 的 CHECK 值域仍留着这个值
 * （重建被外键指向的表不值当），所以类型上保留它，界面按「不认识的历史行」过滤掉即可。
 */
export type MethodKind = "direct" | "agency" | "group";
export interface PaymentMethodDef {
  id: number;
  code: string;
  name: string;
  kind: MethodKind;
  through_party_id: number | null;
  through_party_name: string;
  tone: string | null;
  is_system: number;
  is_active: number;
  sort: number;
  remark: string | null;
}
export const METHOD_KIND: Record<MethodKind, string> = { direct: "直接付款", agency: "代收付", group: "分组" };

/* -------------------------------------------------------------------- 资金账户（§9.39，0056） */

/** 企业银行账户性质；值域与 Rust `FundAccountType::VALUES`、库内 CHECK 三处同源。非银行账户为空。 */
export type FundAccountType = "basic" | "general" | "special" | "temporary" | "other";

export const FUND_ACCOUNT_TYPE: Record<FundAccountType, string> = {
  basic: "基本存款账户",
  general: "一般存款账户",
  special: "专用存款账户",
  temporary: "临时存款账户",
  other: "其他账户",
};

/** 与 Rust `fund_accounts::FundAccount` 对齐（snake_case）；完整账号永不回传，只给尾号。 */
export interface FundAccount {
  id: number;
  code: string;
  name: string;
  method_code: string;
  method_name: string;
  bank_account_type: FundAccountType | null;
  bank_name: string | null;
  account_name: string | null;
  account_tail: string | null;
  is_default: number;
  enabled: number;
  sort_order: number;
  remark: string | null;
  created_at: string;
  updated_at: string | null;
  today_out_fen: number;
  month_out_fen: number;
}

/** 新增/修改资金账户的入参（缺省字段＝不修改；修改时 account_no 留空＝保持原账号）。 */
export interface FundAccountSaveInput {
  id?: number;
  code?: string;
  name: string;
  method_code: string;
  bank_account_type?: FundAccountType | null;
  bank_name?: string | null;
  account_name?: string | null;
  account_no?: string | null;
  is_default?: boolean;
  enabled?: boolean;
  sort_order?: number;
  remark?: string | null;
}

export type PaymentStatus = "unpaid" | "partial" | "paid" | "not_required";

export const COLLECTION_LABEL: Record<PaymentStatus, string> = {
  unpaid: "未收款",
  partial: "部分收款",
  paid: "已收清",
  not_required: "无需收款",
};

export const PAYMENT_STATUS: Record<PaymentStatus, { label: string; tone: Tone }> = {
  unpaid: { label: "未付款", tone: "danger" },
  partial: { label: "部分付款", tone: "warning" },
  paid: { label: "已付清", tone: "success" },
  not_required: { label: "无需付款", tone: "neutral" },
};

/* ------------------------------------------------- 农户签约与粮款代发（03 §9.37/§9.38） */

/**
 * 结算单的收款选择（03 §9.16 `settlement.payee_choice`，迁移 0053）。
 * 值域与 `domain::enums::SettlementPayeeChoice::VALUES` 及库内 CHECK 三处同源。
 * 「付款时再定」是有意保留的一档：指定组织只进待付清单、不记支出，而挂账当时常常还没定收款方。
 */
export type SettlementPayeeChoice = "unset" | "self" | "org";

export const PAYEE_CHOICE: Record<SettlementPayeeChoice, { label: string; short: string; tone: Tone }> = {
  unset: { label: "付款时再定", short: "待确认", tone: "neutral" },
  self: { label: "付给本人", short: "本人", tone: "success" },
  org: { label: "由代发组织收款", short: "代发", tone: "info" },
};

/** 付款流水的收款用途（03 §9.18 `payment_record.payee_purpose`）。NULL＝历史无从判定。 */
export type PayeePurpose = "self" | "agency";

export const PAYEE_PURPOSE: Record<PayeePurpose, { label: string; tone: Tone }> = {
  self: { label: "付给售粮人", tone: "success" },
  agency: { label: "代付粮款", tone: "info" },
};

/** 代发组织资格启停（03 §9.37）。与档案停用互不等价：停资格只管"还能不能被指定为收款方"。 */
export type DisbursementOrgStatus = "active" | "disabled";

export const DISBURSEMENT_ORG_STATUS: Record<DisbursementOrgStatus, { label: string; tone: Tone }> = {
  active: { label: "启用中", tone: "success" },
  disabled: { label: "已停用", tone: "neutral" },
};

/** 代发签约在册状态（03 §9.38）。到期不翻这一列——今天有没有效按生效/到期日现算。 */
export type DisbursementContractStatus = "active" | "terminated";

export const DISBURSEMENT_CONTRACT_STATUS: Record<DisbursementContractStatus, { label: string; tone: Tone }> = {
  active: { label: "在册", tone: "info" },
  terminated: { label: "已终止", tone: "neutral" },
};

/* ------------------------------------------------------------------ 等级/判定 */

/**
 * 等级从前是写死的 5 档枚举（`GRADES`），0039 起改为**按商品各定一套**存 `variety_grade`
 * 字典（03 §9.29）：红枣可加「通货 / 混枣」、非粮品类各配各的，界面下拉与校验都按所选
 * 商品取数（见 `useGradesForVariety`）。这里只留一份「新建商品时自动补齐」的默认模板，
 * 与后端 `masters::DEFAULT_GRADE_TEMPLATE` 逐字一致，不再是值域上限。
 */
export const DEFAULT_GRADE_TEMPLATE = ["一等", "二等", "三等", "四等", "等外"];
/** 等级是自由文本（值域由商品字典在应用层约束），不再是固定联合类型。 */
export type Grade = string;

/**
 * 商品「类别」的预置候选，只是下拉的默认项：现场能新建别的值，库里存的仍是自由文本。
 * 不建 `variety_category` 字典表——这一列目前唯一的消费者是票面「货物类别」那一格。
 */
export const VARIETY_CATEGORIES = ["主粮", "杂粮", "油料", "其它"] as const;

export type QcDecision = "accept" | "conditional" | "reject";

export const QC_DECISION: Record<QcDecision, { label: string; tone: Tone }> = {
  accept: { label: "接收", tone: "success" },
  conditional: { label: "条件接收", tone: "warning" },
  reject: { label: "拒收", tone: "danger" },
};

export type TestMethod = "nir" | "lab" | "visual";

export const TEST_METHOD: Record<TestMethod, string> = {
  nir: "近红外",
  lab: "化验室",
  visual: "目测",
};

/* -------------------------------------------------------------------- 化验指标 */

export type IndicatorUnit = "0.01pct" | "gL" | "text";

export type IndicatorMeta = {
  code: string;
  name: string;
  unit: IndicatorUnit;
  /** 国标基准限量（0.01% 或 g/L），仅用于提示色，不参与扣量计算 */
  std?: number;
  /** true = 越低越好（超基准为 ↑）；false = 越高越好 */
  lowerBetter: boolean;
};

/**
 * 指标字典。计价引擎首版不做（02 文档 F4.4），因此这里只驱动"超标提示"，
 * 绝对不允许在此处或任何前端代码里算扣量。
 */
export const INDICATORS: Record<string, IndicatorMeta> = {
  moisture: { code: "moisture", name: "水分", unit: "0.01pct", std: 1400, lowerBetter: true },
  impurity: { code: "impurity", name: "杂质", unit: "0.01pct", std: 100, lowerBetter: true },
  unsound: { code: "unsound", name: "不完善粒", unit: "0.01pct", std: 500, lowerBetter: true },
  bulk_density: { code: "bulk_density", name: "容重", unit: "gL", std: 720, lowerBetter: false },
  mold: { code: "mold", name: "霉变粒", unit: "0.01pct", std: 200, lowerBetter: true },
  yellow_grain: { code: "yellow_grain", name: "黄粒米", unit: "0.01pct", std: 200, lowerBetter: true },
  head_rice: { code: "head_rice", name: "整精米率", unit: "0.01pct", std: 3800, lowerBetter: false },
  odor: { code: "odor", name: "气味", unit: "text", lowerBetter: true },
};

export const INDICATOR_ORDER = [
  "moisture",
  "impurity",
  "unsound",
  "bulk_density",
  "mold",
  "yellow_grain",
  "head_rice",
  "odor",
];

/* -------------------------------------------------------------------- 称重来源 */

export type WeightSource = "scale" | "manual";

export const WEIGHT_SOURCE: Record<WeightSource, { label: string; tone: Tone }> = {
  scale: { label: "地磅读数", tone: "neutral" },
  manual: { label: "手录", tone: "warning" },
};

/**
 * 枚举值 → 中文标签。
 *
 * 界面上拿到的常常是 DTO 里那个 `string`（`weigh_order.weight_source`、皮重历史的 `source`），
 * 不是收窄过的 `WeightSource`，所以这里兜一下：认不出来就原样显示，别拿 `undefined` 去取 `.label`。
 * **反方向不通**：把中文标签喂进来是认不出来的——以前档案页那两处就是这么比的，
 * 判据恒假，手录照旧进了均值、来源列还每行都染成警示色。
 */
export function weightSourceLabel(source: string): string {
  return WEIGHT_SOURCE[source as WeightSource]?.label ?? source;
}

/** 是否手录（`0001_init.sql` 的 CHECK 只有 `scale` / `manual` 两个值；除地磅读数外一律按不可信处理） */
export function isManualWeightSource(source: string): boolean {
  return source !== "scale";
}

/* -------------------------------------------------------------------- 设备 */

export type DeviceKind = "scale" | "idcard" | "camera" | "printer" | "scanner" | "led" | "cashbox" | "signpad";

export const DEVICE_KIND: Record<DeviceKind, string> = {
  scale: "称重仪表",
  // 枚举值是数据库 CHECK 约束里的 'idcard'，改它要重建 device_config；精伦这台机兼读
  // 身份证与 IC 卡，所以文案按能力说，具体能读哪几种由 lib/card-reader 的登记表决定
  idcard: "证卡阅读器",
  camera: "抓拍摄像机",
  printer: "打印机",
  // 串口扫码枪已整条退役（不再登记、工作台不再开读线程），设备页 KIND_ORDER 里已摘掉。
  // 枚举值只因 0024 迁移的 CHECK 不可改而留在库里（与 led/cashbox/signpad 同处理）。
  scanner: "扫码枪（串口）",
  // 户外显示屏、钱箱、签名板：库里 CHECK 仍留着这三个值，但站点没装，设备页不再提供（见 DevicesPage 的 KIND_ORDER）
  led: "户外显示屏",
  cashbox: "钱箱",
  signpad: "电子签名板",
};

export type DeviceStatus = "unknown" | "online" | "offline" | "error";

export const DEVICE_STATUS: Record<DeviceStatus, { label: string; tone: Tone }> = {
  unknown: { label: "未检测", tone: "neutral" },
  online: { label: "在线", tone: "success" },
  offline: { label: "离线", tone: "danger" },
  error: { label: "故障", tone: "danger" },
};

/* ---------------------------------------------------------------- 流转卡（06 篇） */

/** 卡占用态：与后端 enums.rs `CardStatus`、§9.26 CHECK 逐字一致 */
export type CardStatus = "in_pool" | "in_use" | "retired";

export const CARD_STATUS: Record<CardStatus, { label: string; tone: Tone }> = {
  in_pool: { label: "空闲在册", tone: "neutral" },
  in_use: { label: "挂在途单", tone: "info" },
  retired: { label: "已注销", tone: "danger" },
};

export type PrintChannel = "preview" | "pdf_silent" | "raw";

export const PRINT_CHANNEL: Record<PrintChannel, string> = {
  preview: "窗口预览",
  // 值键沿用 pdf_silent（print_log 的 CHECK 锁死了三个值）；实现已从"导出 PDF"改为
  // GDI 直打 Windows 打印队列——通道选择器上说的是行为（无预览直打），不是实现细节。
  // 自 issue #4 起它不再是默认路径：队列机（A4 / 241）点打印先开预览框，
  // 只有磅员在框里亲手选中这一条才跳过浏览器对话框直接进队列。
  pdf_silent: "静默直打",
  raw: "RAW 直连",
};

export type PaperKind = "A4" | "A5" | "dot241" | "thermal58" | "thermal80";

// 键序即下拉展开顺序：现场基本都用热敏小票，58 / 80 排前两位
export const PAPER: Record<PaperKind, string> = {
  thermal58: "58 热敏小票",
  // 现场实机（斯普瑞特 SPRT 80mm）：ESC/POS Font A 实测一行 48 列不折行
  thermal80: "80 热敏小票",
  A4: "A4 激光",
  A5: "A5 激光",
  dot241: "241 针式连续纸",
};

/** 纸型全集与判定只从这里取：模板存储的键、编辑器的纸张标签页、台账回填都靠它认值 */
export const PAPER_KINDS = Object.keys(PAPER) as PaperKind[];

export function isPaperKind(v: unknown): v is PaperKind {
  return typeof v === "string" && (PAPER_KINDS as string[]).includes(v);
}

/**
 * 自定义纸型：id 自带几何（`custom:<宽>x<高>`，mm，最多一位小数，如 `custom:210x140`）。
 *
 * 内置五值的 `PaperKind` 被 `schema_contract` 三方同源锁死、不能增删，所以现场自定义的尺寸走这另一套 id。
 * 几何直接从 id 读出来——排版、打印、留痕都不用先查哪张登记表，别的机器导入同 id 的模板照样能排版；
 * 名字另存站点参数 `print_custom_papers`（见 `lib/custom-papers`），只管显示，丢了也只是标签回落成
 * 「自定义 W × H mm」。改尺寸 = 换一个 id（那是另一张纸），改名不动 id。
 */
export type CustomPaperId = `custom:${string}`;

/** 任何一张纸的 id：内置五值之一，或 `custom:` 自定义纸 */
export type PaperId = PaperKind | CustomPaperId;

const CUSTOM_PAPER_RE = /^custom:(\d+(?:\.\d)?)x(\d+(?:\.\d)?)$/;

export interface CustomPaperSize {
  widthMm: number;
  heightMm: number;
}

export function isCustomPaperId(v: unknown): v is CustomPaperId {
  return typeof v === "string" && CUSTOM_PAPER_RE.test(v);
}

/** 内置五值或合法的自定义 id */
export function isPaperId(v: unknown): v is PaperId {
  return isPaperKind(v) || isCustomPaperId(v);
}

/** 从自定义 id 读出宽高；不是自定义纸（或格式不对）返回 null */
export function parseCustomPaper(v: unknown): CustomPaperSize | null {
  if (typeof v !== "string") return null;
  const m = CUSTOM_PAPER_RE.exec(v);
  return m ? { widthMm: Number(m[1]), heightMm: Number(m[2]) } : null;
}

/** 由宽高拼出自定义 id（范围由调用方先校验）；小数原样保留，210.0 这类会先归成 210 */
export function customPaperId(widthMm: number, heightMm: number): CustomPaperId {
  return `custom:${Number(widthMm.toFixed(1))}x${Number(heightMm.toFixed(1))}`;
}

/** 自定义纸没有登记名字时的标签 */
export function customPaperLabel(id: CustomPaperId): string {
  const s = parseCustomPaper(id);
  return s ? `自定义 ${s.widthMm} × ${s.heightMm} mm` : "自定义纸型";
}

/** 任何一张纸的显示名：内置查 PAPER，自定义优先用登记表里的名字（`names` = id → 名称） */
export function paperLabel(id: PaperId, names?: Readonly<Record<string, string>>): string {
  if (isPaperKind(id)) return PAPER[id];
  return names?.[id] ?? customPaperLabel(id);
}

/* -------------------------------------------------------------------- 通用 */

export const TONE_BADGE: Record<Tone, string> = {
  neutral: "bg-muted text-muted-foreground ring-border",
  info: "bg-info-bg text-info ring-info/30",
  success: "bg-success-bg text-success ring-success/30",
  warning: "bg-warning-bg text-warning ring-warning/30",
  danger: "bg-destructive/10 text-destructive ring-destructive/30",
};

/** 状态在图表/进度条里的填充色（与 TONE_BADGE 同语义） */
export const TONE_DOT: Record<Tone, string> = {
  neutral: "bg-muted-foreground",
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
};

/** 状态结论的前景色（整块面板的语义色走 CallOut / Alert，见 business/layout） */
export const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-muted-foreground",
  info: "text-info",
  success: "text-success",
  warning: "text-warning",
  danger: "text-destructive",
};

export const VARIETY_COLOR: Record<string, string> = {
  YM: "bg-chart-1",
  XM: "bg-chart-2",
  DG: "bg-chart-3",
  DD: "bg-chart-4",
};

/* ------------------------------------------------------------------ 卸货管理
 * 与 src-tauri/src/domain/enums.rs 的 Unload* 与 0060_unload.sql 的 CHECK 逐字同源。
 */

export type UnloadWorkerType = "person" | "team";
export type UnloadType = "unset" | "manual" | "machine" | "self";
export type UnloadStatus = "pending" | "confirmed" | "self" | "voided";
export type UnloadBearer = "station" | "farmer" | "self";
export type UnloadWeightBasis = "net" | "settlement";
export type UnloadRateSource =
  | "worker_rate"
  | "variety_rate"
  | "station_default"
  | "override";
export type UnloadPaymentStatus = "normal" | "revoked";

export const UNLOAD_WORKER_TYPE: Record<UnloadWorkerType, string> = {
  person: "个人",
  team: "班组",
};

export const UNLOAD_TYPE: Record<UnloadType, string> = {
  unset: "未选择",
  manual: "工人卸货",
  machine: "工人卸货",
  self: "农户自理",
};

export const UNLOAD_STATUS: Record<UnloadStatus, { label: string; tone: Tone }> = {
  pending: { label: "待确认", tone: "warning" },
  confirmed: { label: "已确认", tone: "success" },
  self: { label: "自理", tone: "neutral" },
  voided: { label: "已作废", tone: "danger" },
};

export const UNLOAD_BEARER: Record<UnloadBearer, string> = {
  station: "粮站承担",
  farmer: "农户承担",
  self: "自理",
};

export const UNLOAD_WEIGHT_BASIS: Record<UnloadWeightBasis, string> = {
  net: "实际净重",
  settlement: "结算重量",
};

export const UNLOAD_RATE_SOURCE: Record<UnloadRateSource, string> = {
  worker_rate: "工人专属价",
  variety_rate: "商品通用价",
  station_default: "站点默认价",
  override: "授权改价",
};

export const UNLOAD_PAYMENT_STATUS: Record<UnloadPaymentStatus, { label: string; tone: Tone }> = {
  normal: { label: "正常", tone: "success" },
  revoked: { label: "已撤销", tone: "danger" },
};
