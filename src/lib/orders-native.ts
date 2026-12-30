/**
 * 工作台录单链路的原生通道（02 §7 M2–M5；03 §3.5 编号、§4.3 不变式）。
 *
 * 与 `masters-native.ts` / `dashboard-native.ts` 同一套规矩：桌面端 invoke 走
 * 真库（`src-tauri/src/orders.rs`），浏览器预览回落 mock，演示不断线。
 * 覆盖的正是工作台跑闭环要碰的全部函数：
 *   售粮人档案（listParties / getParty / saveParty）
 *   磅单（listOrders / getOrder / openOrders / createOrder / capture）
 *   化验（listQc / saveQc）  结算（settle）  打印留痕（logPrint）
 *   事后改写磅单的定级与定种（setOrderGrade / setOrderVariety；品种在制单时必填，
 *   定种这条留给"存量单没品种"与"磅单上写错了要改判"两种事后场合）
 *   磅单定价 / 改价（setOrderPrice）：制单时服务端已按价目表带过挂牌价，这条管化验定级后的
 *   按级修正与现场议价；改价与"改价目表"（`masters: master_save_price`）是两件事，别混
 * 桌面端从此「建档 → 制单 → 称重 → 化验 → 结算 → 打印 → 看板/台账」整条链
 * 读写同一颗 SQLite；单号按 §3.5 走 seq_counter（BD01+年月+6 位流水）。
 *
 * 仍留在 mock 的（各自单独一轮，别混进这次）：
 *  - 作废 / 红冲 / 复称替换（OrderDetailPage、OrdersPage 的写路径）；
 *  - 结算中心与付款登记的读（listSettlements / settlementOf / credits…）——
 *    但工作台 settle() 当场结清写下的 settlement / payment_record 已进真库，
 *    看板挂账告警能查到它们；
 *  - qcQueue、设备中心、系统参数。
 * 命令层的岗位闸门在 Rust（auth 会话为准，入参 operator_id 一律忽略）。
 */
import { runningInTauri } from "@/lib/native";
import { api as mock } from "@/mock/api";
import type { PartyDetail, PartyPhotoImage } from "@/mock/api";
import type { OrderFilters, PageResult, Party, QcReport, Settlement, WeighOrder } from "@/mock/types";
import type { OrderRow } from "@/mock/api";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

/** 只读：桌面端真库、浏览器 mock，返回同一份字段 */
function route<T>(cmd: string, demo: () => Promise<T>, args?: Record<string, unknown>) {
  return (): Promise<T> => (runningInTauri() ? call<T>(cmd, args) : demo());
}

/** 带参只读 */
function route1<A extends unknown[], T>(cmd: string, demo: (...a: A) => Promise<T>) {
  return (...a: A): Promise<T> => (runningInTauri() ? call<T>(cmd, a2args(cmd, a)) : demo(...a));
}

/** 写入：input 原样透传，返回值是真库重读出来的行 */
function routeSave<T, I>(cmd: string, demo: (input: I) => Promise<T>) {
  return (input: I): Promise<T> => (runningInTauri() ? call<T>(cmd, { input }) : demo(input));
}

// route1 的参数名映射：命令 → 各位置参数在 invoke args 里的键
const ARGS_MAP: Record<string, string[]> = {
  order_get: ["no"],
  order_list: ["filters"],
  party_list: ["keyword", "partyType"],
  party_get: ["id"],
  party_photo: ["partyId"],
  party_id_card: ["partyId"],
  capture_photo: ["attachmentId"],
  qc_list: ["opts"],
};
function a2args(cmd: string, a: unknown[]): Record<string, unknown> {
  const keys = ARGS_MAP[cmd] ?? [];
  const out: Record<string, unknown> = {};
  keys.forEach((k, i) => {
    if (a[i] !== undefined) out[k] = a[i];
  });
  return out;
}

export type PartySaveInput = Parameters<typeof mock.saveParty>[0];
export type PartyDeleteInput = Parameters<typeof mock.deleteParty>[0];
export type PartyVerifyInput = Parameters<typeof mock.setPartyVerified>[0];
export type PartyPhoneInput = Parameters<typeof mock.setPartyPhone>[0];
export type PartyPhotoInput = Parameters<typeof mock.setPartyPhoto>[0];
export type CreateOrderInput = Parameters<typeof mock.createOrder>[0];
export type UpdateOrderInput = Parameters<typeof mock.updateOrder>[0];
export type CaptureInput = Parameters<typeof mock.capture>[0];
export type SaveQcInput = Parameters<typeof mock.saveQc>[0];
export type SettleInput = Parameters<typeof mock.settle>[0];
export type GradeAdjustInput = Parameters<typeof mock.setOrderGrade>[0];
export type VarietyAdjustInput = Parameters<typeof mock.setOrderVariety>[0];
export type PartyAdjustInput = Parameters<typeof mock.setOrderParty>[0];
export type PriceAdjustInput = Parameters<typeof mock.setOrderPrice>[0];
export type PrintLogInput = Parameters<typeof mock.logPrint>[0];

/** Rust `order_import::OrderImportPreview`：导入前预览（逐行校验，不写库） */
export interface OrderImportPreviewRow {
  row: number;
  cells: string[];
  ok: boolean;
  message: string;
}

export interface OrderImportPreview {
  total: number;
  valid: number;
  invalid: number;
  headers: string[];
  rows: OrderImportPreviewRow[];
}

/** Rust `order_import::OrderImportReport`：Excel 逐行导入结果 */
export interface OrderImportReport {
  total: number;
  imported: number;
  failed: number;
  rows: Array<{ row: number; order_no: string | null; party_name: string; ok: boolean; message: string }>;
}

/** Rust `order_delete::OrderDeleteInput`：物理删除磅单（仅站长） */
export interface OrderDeleteInput {
  order_no: string;
  reason: string;
  confirm_paid?: boolean;
}

/** Rust `order_delete::OrderDeleteReport`：级联清理摘要 */
export interface OrderDeleteReport {
  order_no: string;
  paid_amount_fen: number;
  deleted_weigh_records: number;
  deleted_qc_reports: number;
  deleted_settlements: string[];
  deleted_payments: number;
  deleted_print_logs: number;
  deleted_attachments: number;
}

export const ordersApi = {
  /* -------------------------------------------------------------- 售粮人 */
  listParties: route1<[keyword: string, type?: Party["party_type"] | "all"], Party[]>("party_list", (kw, type) => mock.listParties(kw, type)),
  getParty: route1<[id: number], PartyDetail | null>("party_get", (id) => mock.getParty(id)),
  saveParty: routeSave<Party, PartySaveInput>("party_save", (i) => mock.saveParty(i)),
  /** 删除档案（真库软删 `party_delete`）：被磅单/出库单/结算单挂过即拒删，服务端点明引用数 */
  deleteParty: routeSave<Party, PartyDeleteInput>("party_delete", (i) => mock.deleteParty(i)),
  /**
   * 读卡核对通过 → 升级「已核验」，对应真库 `party_verify_set`。
   *
   * 为什么不直接 `saveParty({ id, id_card_verified: 1 })`：那条命令的审计只落一句
   * `party.update`，事后翻审计看不出这个人是**刷过卡**才升的级，而核验标记的全部价值
   * 就在于说得出来源；卡面证号也随 input 交给后端重算一遍，不信前端那句"我已经比过了"。
   */
  setPartyVerified: routeSave<Party, PartyVerifyInput>("party_verify_set", (i) => mock.setPartyVerified(i)),
  /**
   * 就地改档案联系电话，对应真库 `party_phone_set`。
   *
   * 同样不复用 `saveParty({ id, phone })`：那条命令的审计只落一句 `party.update` 且不带
   * reason，事后翻审计看不出这通电话是谁、在哪天、从哪个号改成了哪个号。它也只写
   * `phone_enc` 一列——磅房那一格改电话，绝不该顺手把表单里别的字段按默认值带回去。
   */
  setPartyPhone: routeSave<Party, PartyPhoneInput>("party_phone_set", (i) => mock.setPartyPhone(i)),
  /** 档案人像的读通道：真库回附件字节的 data URL，浏览器预览回演示头像 */
  partyPhoto: route1<[partyId: number], PartyPhotoImage | null>("party_photo", (id) => mock.partyPhoto(id)),
  /** 过磅抓拍图的读通道（04 §4.3）：键是 attachment.id（一次过磅最多 3 张，逐张列），真库回附件 JPEG 的 data URL 并记 pii.read，浏览器预览回演示抓拍 */
  capturePhoto: route1<[attachmentId: number], PartyPhotoImage | null>("capture_photo", (id) => mock.capturePhoto(id)),
  /** 换/清档案人像（`source_path` 空串＝清除）。与 saveParty 分开一条：照片写不进去不该回滚已成立的建档 */
  setPartyPhoto: routeSave<Party, PartyPhotoInput>("party_photo_set", (i) => mock.setPartyPhoto(i)),
  /**
   * 证号明文的读通道（04 §3.3）。界面上那一格默认掩码，点开走这里，真库每读一次落一条
   * `pii.read`。**调用方不许缓存它的返回值**（`components/business/IdCardText` 因此不用
   * useQuery）——缓存住就等于把"看过一次"这件事抹掉，留痕会静默失效。
   */
  partyIdCard: route1<[partyId: number], string | null>("party_id_card", (id) => mock.partyIdCard(id)),

  /* -------------------------------------------------------------- 磅单 */
  listOrders: route1<[f: OrderFilters], PageResult<OrderRow>>("order_list", (f) => mock.listOrders(f)),
  getOrder: route1<[no: string], WeighOrder | null>("order_get", (no) => mock.getOrder(no)),
  openOrders: route("order_open", () => mock.openOrders()),
  createOrder: routeSave<WeighOrder, CreateOrderInput>("order_create", (i) => mock.createOrder(i)),
  /** 制单后就地补改车牌 / 备注：不碰钱与状态，过磅结算期间都允许改（对齐 Rust order_update） */
  updateOrder: routeSave<WeighOrder | null, UpdateOrderInput>("order_update", (i) => mock.updateOrder(i)),
  capture: routeSave<WeighOrder | null, CaptureInput>("order_capture", (i) => mock.capture(i)),
  /**
   * 按最小模板批量导入磅单 Excel。解表、逐行校验、自动建档与落库全在 Rust `order_import.rs`，
   * 前端只负责选文件与展示报告；浏览器预览没有原生文件选择通道，因此只支持桌面版。
   */
  previewOrdersExcel: (path: string): Promise<OrderImportPreview> =>
    runningInTauri()
      ? call<OrderImportPreview>("order_import_preview", { input: { path } })
      : Promise.reject(new Error("导入磅单仅支持桌面版")),
  importOrdersExcel: (path: string): Promise<OrderImportReport> =>
    runningInTauri()
      ? call<OrderImportReport>("order_import_excel", { input: { path } })
      : Promise.reject(new Error("导入磅单仅支持桌面版")),
  /**
   * 把内嵌的最小导入模板另存到指定路径（路径由保存对话框选），返回实际落盘位置。
   * 模板字节编进桌面程序，站长不必去仓库或安装目录找文件。
   */
  saveImportTemplate: (path: string): Promise<string> =>
    runningInTauri()
      ? call<string>("order_import_template_save", { path })
      : Promise.reject(new Error("下载模板仅支持桌面版")),
  /**
   * 物理删除磅单（不可逆，仅站长）。真库在事务内级联清理称重轨迹、化验、结算/付款、
   * 打印日志与附件，并把删除前快照写进审计；浏览器预览走 mock 同口径闸门。
   */
  deleteOrder: (input: OrderDeleteInput): Promise<OrderDeleteReport | null> =>
    runningInTauri()
      ? call<OrderDeleteReport | null>("order_delete", { input })
      : mock.deleteOrder(input),

  /* -------------------------------------------------------------- 化验 */
  listQc: route1<[opts?: { onlyPending?: boolean; keyword?: string }], QcReport[]>("qc_list", (opts) => mock.listQc(opts)),
  saveQc: routeSave<QcReport | null, SaveQcInput>("qc_save", (i) => mock.saveQc(i)),

  /* -------------------------------------------------------------- 结算 */
  settle: routeSave<{ order: WeighOrder; settlement: Settlement } | null, SettleInput>("order_settle", (i) => mock.settle(i)),
  /** 调整等级：只改磅单的业务定级，化验单判定不动（Rust 侧与 settle 同在 orders.rs） */
  setOrderGrade: routeSave<WeighOrder | null, GradeAdjustInput>("order_set_grade", (i) => mock.setOrderGrade(i)),
  /** 调整收购品种：制单时已是必填，这条留给存量单补定与写错改判；改的都是磅单这一列，
   *  化验单上当初判定所用的品种快照不动（Rust 侧与 set_grade 同骨架、同 PRE_SETTLE 闸） */
  setOrderVariety: routeSave<WeighOrder | null, VarietyAdjustInput>("order_set_variety", (i) => mock.setOrderVariety(i)),
  /** 修改售粮人：改的是磅单上的 `party_id` 活引用；已结算未付的单结算单跟着平移归属（与 set_variety 同闸） */
  setOrderParty: routeSave<WeighOrder | null, PartyAdjustInput>("order_set_party", (i) => mock.setOrderParty(i)),
  /**
   * 定价 / 改价：写磅单上的 `price_fen_per_ton`（02 §F1.4）。
   *
   * 制单那一刻服务端已按价目表带过一次挂牌价，这条管的是**事后那两次改**——化验定级后按实际
   * 等级修正（结算价要跟着等级走），以及现场议价。偏离价目表现行价时事由必填（不少于 4 个字）：
   * 票面要把这个价印给客户，事后得能拿出"凭什么"。
   * 闸门与话术在服务端（`orders.rs::set_price`），前端只管把值送上去。
   */
  setOrderPrice: routeSave<WeighOrder | null, PriceAdjustInput>("order_set_price", (i) => mock.setOrderPrice(i)),

  /* ------------------------------------------------------------ 打印留痕 */
  logPrint: (input: PrintLogInput): Promise<void> =>
    runningInTauri() ? call<void>("print_log_add", { input }) : mock.logPrint(input),
};
