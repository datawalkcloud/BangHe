/**
 * 粮食出库与库存账的原生通道（02 §M11、03 §9.28 / §9.23）。
 *
 * 与 `masters-native.ts` / `orders-native.ts` 同一条纪律，只做三件事：
 *  1. 桌面端发 `outbound_*` / `stock_*` 命令，浏览器预览回落 mock——演示不断线；
 *  2. 把 invoke reject 出来的字符串包成 `Error`。Rust 侧业务失败回的是人话短句
 *     （"登记出库不计价，单价请留空"），页面一律写 `onError: (e) => e.message`，
 *     不包这层提示就成了"操作失败：undefined"，等于把原因吞了；
 *  3. 入参原样透传：Rust 的 `*Input` 与 mock 签名逐字段同名（snake_case，
 *     与 `src/mock/types.ts` 一致），`operator_id` 由服务端忽略、以会话为准。
 *
 * 命令名与 `src-tauri/src/lib.rs` 的 `generate_handler!` 由
 * `tests/command_wiring_contract.rs` 逐字对账，两边缺一侧都会红。
 */
import { runningInTauri } from "@/lib/native";
import { api as mock } from "@/mock/api";
import type {
  MovementFilters,
  MovementPage,
  OutboundCaptureInput,
  OutboundCloseInput,
  OutboundCompleteInput,
  OutboundDetail,
  OutboundFilters,
  OutboundOrder,
  OutboundPage,
  OutboundSaveInput,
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
} from "@/mock/types";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

/** 桌面端走真库，浏览器走 mock：两边返回同一份字段，页面察觉不到差别 */
function route<T>(cmd: string, demo: () => Promise<T>, args?: Record<string, unknown>) {
  return (): Promise<T> => (runningInTauri() ? call<T>(cmd, args) : demo());
}

/** 带参只读：位置参数按 ARGS_MAP 映射成 invoke 的键（Rust 命令的形参名） */
function route1<A extends unknown[], T>(cmd: string, demo: (...a: A) => Promise<T>) {
  return (...a: A): Promise<T> => (runningInTauri() ? call<T>(cmd, a2args(cmd, a)) : demo(...a));
}

/** 写入：input 原样透传，返回值是真库重读出来的行（不是回显入参） */
function routeSave<T, I>(cmd: string, demo: (input: I) => Promise<T>) {
  return (input: I): Promise<T> => (runningInTauri() ? call<T>(cmd, { input }) : demo(input));
}

const ARGS_MAP: Record<string, string[]> = {
  outbound_list: ["input"],
  outbound_get: ["no"],
  stock_movements: ["input"],
  stock_transfer_list: ["input"],
  stock_transfer_detail: ["id"],
  // Tauri 2 默认把 command 形参按 camelCase 收键（与 orders-native 的 partyType/partyId 同一先例）；
  // 写 snake_case 会在桌面端报 missing required key warehouseId，浏览器 mock 反而看不出来
  stock_snapshot: ["warehouseId", "varietyId"],
  stock_count_list: ["input"],
  stock_count_detail: ["id"],
  stock_loss_list: ["input"],
  stock_loss_detail: ["id"],
};
function a2args(cmd: string, a: unknown[]): Record<string, unknown> {
  const keys = ARGS_MAP[cmd] ?? [];
  const out: Record<string, unknown> = {};
  keys.forEach((k, i) => {
    if (a[i] !== undefined) out[k] = a[i];
  });
  return out;
}

export type {
  MovementFilters,
  MovementPage,
  OutboundCaptureInput,
  OutboundCloseInput,
  OutboundCompleteInput,
  OutboundDetail,
  OutboundFilters,
  OutboundOrder,
  OutboundPage,
  OutboundSaveInput,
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
};

export const outboundApi = {
  /* ------------------------------------------------------------ 出库单据 */
  listOutbound: route1<[f: OutboundFilters], OutboundPage>("outbound_list", (f) => mock.listOutbound(f)),
  getOutbound: route1<[no: string], OutboundDetail | null>("outbound_get", (no) => mock.getOutbound(no)),
  /** 新建（`order_no` 空）与改草稿（带单号）共用一条命令，与 Rust `outbound_save` 同形 */
  saveOutbound: routeSave<OutboundOrder, OutboundSaveInput>("outbound_save", (i) => mock.saveOutbound(i)),
  /** 完成出库：算货款 + 判超库存（只警示不拦）+ 同事务写一条出库流水 */
  completeOutbound: routeSave<OutboundOrder, OutboundCompleteInput>("outbound_complete", (i) => mock.completeOutbound(i)),
  /** 过账前作废：不动库存 */
  voidOutbound: routeSave<OutboundOrder | null, OutboundCloseInput>("outbound_void", (i) => mock.voidOutbound(i)),
  /**
   * 真删草稿：行直接从 `outbound_order` 里去掉，只允许**还没留下任何称重读数**的 draft。
   * 上过磅就不给删（读数和挂在读数上的过磅抓拍是计量证据），那种只能作废；
   * 返回被删的单号，行已不在（别人刚删）时为 `null`。
   */
  deleteOutbound: routeSave<string | null, OutboundCloseInput>("outbound_delete", (i) => mock.deleteOutbound(i)),
  /** 过账后红冲：原单置 reversed，补一条对称入库流水，原流水不删 */
  reverseOutbound: routeSave<OutboundOrder | null, OutboundCloseInput>("outbound_reverse", (i) => mock.reverseOutbound(i)),
  /**
   * 出库单过地磅（0029）：落一条称重轨迹 + 把毛/皮/净写回单据。
   * 与磅单侧 `capture` 共用 `weigh_record`，靠 `doc_kind` 分家；返回真库重读的那一行。
   */
  captureOutbound: routeSave<OutboundOrder, OutboundCaptureInput>("outbound_capture", (i) => mock.captureOutbound(i)),

  /* -------------------------------------------------------------- 库存账 */
  // 键名必须与 mock 同名（stockBalance / stockMovements），否则 api.ts 展开时盖不住 mock 那一份：
  // 名字叫错，桌面端这两查询会静默回到演示数据，而 tsc 与页面都不报错。
  stockBalance: route<StockBalanceRow[]>("stock_balance", () => mock.stockBalance()),
  stockMovements: route1<[f: MovementFilters], MovementPage>("stock_movements", (f) => mock.stockMovements(f)),

  /* ------------------------------------------------------- 库存调拨（0061） */
  /** 新建调拨：request_id 幂等，同号同内容取回原结果；超库存硬拦截 */
  stockTransferCreate: routeSave<StockTransferDetail, StockTransferCreateInput>("stock_transfer_create", (i) => mock.stockTransferCreate(i)),
  stockTransferList: route1<[f: StockTransferFilters], StockTransferPage>("stock_transfer_list", (f) => mock.stockTransferList(f)),
  stockTransferGet: route1<[id: number], StockTransferDetail | null>("stock_transfer_detail", (id) => mock.stockTransferGet(id)),
  /** 红冲：done→reversed 原子转换，可用量不足报缺口，禁止部分/重复红冲 */
  stockTransferReverse: routeSave<StockTransferDetail, StockTransferReverseInput>("stock_transfer_reverse", (i) => mock.stockTransferReverse(i)),

  /* -------------------------------------------------- 库存盘点与损耗（0062） */
  /** 盘点/损耗弹窗取数：账面、待入账、库存版本与取数时间；加载失败禁止制单 */
  stockSnapshot: route1<[warehouseId: number, varietyId: number], StockSnapshot>("stock_snapshot", (w, v) => mock.stockSnapshot(w, v)),
  /** 确认盘点：revision 版本闸口 + request_id 幂等；只记差额，账平零流水 */
  stockCountCreate: routeSave<StockCountDetail, StockCountCreateInput>("stock_count_create", (i) => mock.stockCountCreate(i)),
  stockCountList: route1<[f: StockCountFilters], StockCountPage>("stock_count_list", (f) => mock.stockCountList(f)),
  stockCountGet: route1<[id: number], StockCountDetail | null>("stock_count_detail", (id) => mock.stockCountGet(id)),
  /** 盘点红冲：后续有效盘点先拦，盘盈冲回不足报缺口 */
  stockCountReverse: routeSave<StockCountDetail, StockCountReverseInput>("stock_count_reverse", (i) => mock.stockCountReverse(i)),
  /** 确认损耗：服务端重算差值并复核版本与可用量；全部损耗须 confirm_full */
  stockLossCreate: routeSave<StockLossDetail, StockLossCreateInput>("stock_loss_create", (i) => mock.stockLossCreate(i)),
  stockLossList: route1<[f: StockLossFilters], StockLossPage>("stock_loss_list", (f) => mock.stockLossList(f)),
  stockLossGet: route1<[id: number], StockLossDetail | null>("stock_loss_detail", (id) => mock.stockLossGet(id)),
  /** 损耗红冲：一条 in 回仓指回原行；后续有效盘点先拦 */
  stockLossReverse: routeSave<StockLossDetail, StockLossReverseInput>("stock_loss_reverse", (i) => mock.stockLossReverse(i)),
};
