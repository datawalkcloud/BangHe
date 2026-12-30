/**
 * 加工业务的原生通道（docs/design/briefs/加工业务-开发设计与验收 §5.1）。
 *
 * 与 `outbound-native.ts` 同一条纪律：
 *  1. 桌面端发 `processing_*` 命令，浏览器预览回落 mock——演示不断线；
 *  2. invoke reject 出来的字符串包成 `Error`，页面统一 `onError: (e) => e.message`；
 *  3. 入参原样透传：Rust 的 `*Input` 与 mock 签名逐字段同名（snake_case），
 *     制单人/过账人一律服务端取会话，前端不传。
 *
 * 命令名与 `src-tauri/src/lib.rs` 的 `generate_handler!` 由
 * `tests/command_wiring_contract.rs` 逐字对账，两边缺一侧都会红。
 */
import { runningInTauri } from "@/lib/native";
import { api as mock } from "@/mock/api";
import type {
  ProcessingConfirmInput,
  ProcessingDetail,
  ProcessingFilters,
  ProcessingPage,
  ProcessingReverseInput,
  ProcessingSaveInput,
  ProcessingVoidInput,
} from "@/mock/types";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

/** 带参只读：位置参数按 ARGS_MAP 映射成 invoke 的键（Rust 命令的形参名，camelCase） */
function route1<A extends unknown[], T>(cmd: string, demo: (...a: A) => Promise<T>) {
  return (...a: A): Promise<T> => (runningInTauri() ? call<T>(cmd, a2args(cmd, a)) : demo(...a));
}

/** 写入：input 原样透传，返回值是真库重读出来的详情（不是回显入参） */
function routeSave<T, I>(cmd: string, demo: (input: I) => Promise<T>) {
  return (input: I): Promise<T> => (runningInTauri() ? call<T>(cmd, { input }) : demo(input));
}

const ARGS_MAP: Record<string, string[]> = {
  processing_list: ["input"],
  processing_detail: ["id"],
};
function a2args(cmd: string, a: unknown[]): Record<string, unknown> {
  const keys = ARGS_MAP[cmd] ?? [];
  const out: Record<string, unknown> = {};
  keys.forEach((k, i) => {
    if (a[i] !== undefined) out[k] = a[i];
  });
  return out;
}

export const processingApi = {
  /** 台账：筛选 + 分页 + 筛选范围内已完工量合计 */
  processingList: route1<[f: ProcessingFilters], ProcessingPage>("processing_list", (f) => mock.processingList(f)),
  /** 详情：主表 + 投入/产出明细 + 关联库存流水；查无此行返回 null */
  processingDetail: route1<[id: number], ProcessingDetail | null>("processing_detail", (id) => mock.processingDetail(id)),
  /** 新建/修改草稿（仅 draft 可保存；服务端重算合计与出成率，整单替换明细） */
  processingSave: routeSave<ProcessingDetail, ProcessingSaveInput>("processing_save", (i) => mock.processingSave(i)),
  /** 完工过账：request_id 幂等；超库存领料只警示不拦（与出库同口径） */
  processingConfirm: routeSave<ProcessingDetail, ProcessingConfirmInput>("processing_confirm", (i) => mock.processingConfirm(i)),
  /** 过账前作废：不产生任何库存流水 */
  processingVoid: routeSave<ProcessingDetail, ProcessingVoidInput>("processing_void", (i) => mock.processingVoid(i)),
  /** 红冲：逐条补反向流水；产出冲回前硬核成品仓可用量，缺口报数拦截 */
  processingReverse: routeSave<ProcessingDetail, ProcessingReverseInput>("processing_reverse", (i) => mock.processingReverse(i)),
};
