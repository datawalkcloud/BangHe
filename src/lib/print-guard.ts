/**
 * 打印相关配置的"保存前必须联机测试"门禁（02 §M9）。
 *
 * 规则只在这里定义一次，站点参数与设备中心共用，避免两处各写一套判断：
 *
 * - **能测就必须测过**：桌面端有原生通道时，先真发一次 `DLE EOT` 状态查询，
 *   设备有应答且联机，才允许写配置；不通过直接拒绝保存。
 * - **测不了就留痕**：浏览器预览没有原生通道，无法验证。此时允许保存（否则开发期
 *   什么都改不动），但结果一律标成"未经真机验证"，台账与审计里看得见，
 *   绝不用 mock 的"测试通过"骗成绿标。
 */
import { nativePrinter, type NativePaper } from "@/lib/native";
import { isCustomPaperId, isPaperKind, type PaperId } from "@/lib/constants";

export type PrintVerify =
  | { mode: "device"; ok: boolean; at: string; message: string }
  | { mode: "none"; at: string; message: string };

/** 这个参数改动是否需要先验一次小票机（只有会把单据打到热敏机的选项才要） */
export function needsPrintVerify(key: string, value: string): boolean {
  // print_channel 已退役：工作台一律无预览直打，通道按模板纸型自动分流，没有可配的"通道"了
  if (key === "print_paper") return value === "thermal80" || value === "thermal58";
  return false;
}

/** 纸宽 → 栅格列数（与 Rust `Paper::cols()` 同一口径，只在这里映射一次） */
export const PAPER_COLS: Record<NativePaper, number> = { p80: 48, p58: 32 };

/**
 * ESC/POS 直写 usbprint.sys、靠 VID/PID 寻址的两类驱动。
 * 判据只写这一份：设备中心（登记/探测/联机面板）与工作台直打（silent.ts 出纸口分流）
 * 都从这里取，另一处再抄一遍就是"改了登记忘了改路由"的分叉点。
 * （Rust 侧 devices.rs 的 probe_plan 有同名判断，由契约测试对值。）
 */
export const ESCPOS_DRIVERS = ["escpos_usbprint", "raw_escpos"];

/**
 * 走 Windows 打印队列的两类驱动：激光 / 喷墨（`preview`）与 241 针式（`raw_escp`）。
 * 队列机的纸由台账说了算、直打时程序写进 DEVMODE（queue_print.rs），所以它们都能登记自定义尺寸纸；
 * 热敏直连机的纸宽是机身属性，不在其中。与 `ESCPOS_DRIVERS` 互补，判据同样只写这一份。
 */
export const QUEUE_DRIVERS = ["preview", "raw_escp"];

/**
 * 一台机器能装哪几种纸，只由驱动决定：热敏直连 = 80 / 58 两卷（同一台 80 机塞得进 58 卷纸），
 * 针式 = 241 连续纸，预览 / 激光 = A4（也可 A5）。
 *
 * 队列机另外能装**自定义尺寸**的纸：`custom` 传站点登记表里的自定义 id（见 `lib/custom-papers`），
 * 原样接在内置候选后面；不传就只有内置那几档。
 *
 * 设备中心登记表单的纸型候选、打印模板编辑器顶部的纸张标签页、打印时"当前该用哪张纸的模板"
 * 都从这里取。分叉的代价是"登记时能选 80 热敏、编辑器里却没有那一页可改"。
 */
export function papersForDriver(driver: string, custom: readonly PaperId[] = []): PaperId[] {
  if (ESCPOS_DRIVERS.includes(driver)) return ["thermal80", "thermal58"];
  if (driver === "raw_escp") return ["dot241", ...custom];
  // 激光 / 喷墨（打印队列）既可以是 A4 也可以是 A5——窗口预览按这里选的纸排版，
  // 静默直打则把这张纸的宽高写进 DEVMODE 交驱动核对（queue_print.rs），驱动不认即报错不出纸。
  return ["A4", "A5", ...custom];
}

/**
 * 台账里登记的这张纸，这台机器装不装得下：内置纸要在该驱动的候选里；自定义纸只有队列机认。
 * 登记表之外的自定义 id（别的站导入的模板、登记项被删了）也算装得下——几何在 id 里，不靠登记表。
 */
export function paperAllowedForDriver(driver: string, paper: unknown): paper is PaperId {
  if (isCustomPaperId(paper)) return QUEUE_DRIVERS.includes(driver);
  return isPaperKind(paper) && (papersForDriver(driver) as string[]).includes(paper);
}

/** 配置里的 VID/PID 手写成 "0x0483" 这样的十六进制串，这里统一转数字 */
export function parseHex(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (!s) return null;
  const n = s.startsWith("0x") ? Number.parseInt(s.slice(2), 16) : Number.parseInt(s, 16);
  return Number.isFinite(n) ? n : null;
}

/**
 * 验一次小票机：只发状态查询，不出纸——改配置不该浪费一张票。
 * `sel` 省略时由 Rust 侧取枚举到的第一台（换 USB 口、换机器时不至于瘫在旧配置上）。
 */
export async function verifyReceiptPrinter(sel?: { vid?: number; pid?: number; paper?: NativePaper }): Promise<PrintVerify> {
  const at = stamp();
  const r = await nativePrinter.status({ vid: sel?.vid, pid: sel?.pid });
  if (!r.available) return { mode: "none", at, message: "浏览器预览没有原生通道，本次配置未经真机验证" };
  if (r.error) return { mode: "device", ok: false, at, message: `联机测试失败：${r.error}` };
  const s = r.data?.status;
  if (!s) return { mode: "device", ok: false, at, message: "设备未返回状态" };
  if (!s.responding) return { mode: "device", ok: false, at, message: `设备未应答状态查询（${s.note || s.source}）` };
  if (!s.online) return { mode: "device", ok: false, at, message: "设备未联机（检查脱机键、上盖与纸卷）" };
  const paper = s.paperAdequate ? "" : "；纸将尽或缺纸";
  const byte = s.rawByte === null ? s.source : `状态字节 0x${s.rawByte.toString(16).toUpperCase().padStart(2, "0")}`;
  return { mode: "device", ok: true, at, message: `设备已应答（${byte}）${paper}` };
}

/** `yyyy-MM-dd HH:mm:ss`，用于 last_ok_at 一类的留痕时刻 */
export function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
