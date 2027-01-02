/**
 * 纸张几何：真实物理尺寸（mm）。
 *
 * 预览与打印共用同一套 mm 尺寸，才能"所见即所得"——
 * 屏幕上按 mm 排版（96dpi 下 1mm 恰为 96/25.4 px），打印时把 @page 设成同尺寸、
 * 边距交给页面自身的 padding。于是"选 58 热敏"就是真的 58mm 宽，而不是一个近似的像素值。
 */
import { isPaperKind, parseCustomPaper, type PaperId, type PaperKind } from "@/lib/constants";

export interface MarginMm {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface PaperSpec {
  /** 纸宽（mm），精确物理宽度 */
  widthMm: number;
  /** 纸高（mm）；卷纸（热敏 / 针式连续）为 null，高度随内容增长 */
  heightMm: number | null;
  /** 票内容与纸边的留白（mm） */
  marginMm: MarginMm;
  /** @page size 取值（卷纸的 auto 高度不可靠，真正出纸的尺寸由打印通道实测后注入） */
  cssSize: string;
  /** 给人看的一行说明 */
  note: string;
}

export const PAPER_SPEC: Record<PaperKind, PaperSpec> = {
  A4: {
    widthMm: 210,
    heightMm: 297,
    marginMm: { top: 12, right: 14, bottom: 12, left: 14 },
    cssSize: "A4",
    note: "A4 · 210 × 297 mm 单页激光",
  },
  A5: {
    widthMm: 148,
    heightMm: 210,
    marginMm: { top: 10, right: 10, bottom: 10, left: 10 },
    cssSize: "A5",
    note: "A5 · 148 × 210 mm 单页激光/喷墨",
  },
  dot241: {
    // 241 针式连续纸：宽 241mm 固定，一联单据按 140mm 计（换联单可改此高度）
    widthMm: 241,
    heightMm: 140,
    marginMm: { top: 6, right: 10, bottom: 6, left: 10 },
    cssSize: "241mm 140mm",
    note: "241 针式 · 241 × 140 mm 连续纸（联单）",
  },
  thermal80: {
    widthMm: 80,
    heightMm: null,
    marginMm: { top: 3, right: 3, bottom: 3, left: 3 },
    cssSize: "80mm auto",
    note: "80 热敏 · 宽 80 mm 卷纸，长度随内容",
  },
  thermal58: {
    widthMm: 58,
    heightMm: null,
    marginMm: { top: 2, right: 3, bottom: 2, left: 3 },
    cssSize: "58mm auto",
    note: "58 热敏 · 宽 58 mm 卷纸，长度随内容",
  },
};

/** 自定义纸的默认边距（四边同值）：激光/喷墨的可打区普遍离纸边 4~6mm，留 10mm 给预印版式也够 */
const CUSTOM_PAPER_MARGIN_MM = 10;

/**
 * 任何一张纸的几何：内置五值查 `PAPER_SPEC`，自定义纸（`custom:<宽>x<高>`）按 id 里的尺寸推。
 * 自定义纸一律是定长纸——卷纸宽度是机身属性，没有「自定义一卷」这回事。
 *
 * `name` 是登记表里的名字，只进 `note` 那行说明；不传就按尺寸叫。格式不对的 `custom:` 串
 * （上游该用 `isPaperId` 拦下的）退回 A4 几何——排版照常出纸，不至于整张票空白。
 */
export function paperSpecOf(paper: PaperId, name?: string): PaperSpec {
  if (isPaperKind(paper)) return PAPER_SPEC[paper];
  const size = parseCustomPaper(paper);
  if (!size) return PAPER_SPEC.A4;
  const { widthMm, heightMm } = size;
  const who = name?.trim() || "自定义";
  return {
    widthMm,
    heightMm,
    marginMm: { top: CUSTOM_PAPER_MARGIN_MM, right: CUSTOM_PAPER_MARGIN_MM, bottom: CUSTOM_PAPER_MARGIN_MM, left: CUSTOM_PAPER_MARGIN_MM },
    cssSize: `${widthMm}mm ${heightMm}mm`,
    note: `${who} · ${widthMm} × ${heightMm} mm 定长纸`,
  };
}

/**
 * 241 针式连续纸的「等分」是**纵向切纸高度**，不是横向分栏：
 * 整张 241×279.4、二等分 241×139.7、三等分 241×93.1（mm）。
 * 装哪一种是站点/设备属性（设置 `print_dot241_division`），不是每张模板各存一份。
 */
export type Dot241Division = "full" | "half" | "third";

/**
 * 模板级页边距内缩（`ReceiptTemplate.marginMm`）能拖到的单侧上限。
 * 卷纸没有纸高可依据，纵向只能靠这个数兜住；定长纸另有正文下限那道闸。
 */
export const MAX_MARGIN_MM = 60;

/**
 * 正文至少留出来的宽高（mm）：参考线拖到这里就停。
 * 定长纸的两条对边之和一旦吃掉大半个版面，票面就不是"窄一点"而是没地方排了。
 */
export const MIN_CONTENT_MM = 40;

/** 只认有限数：脏值里字符串/NaN/undefined 退回纸型默认，负数按 0 处理（贴边也不会把内容推出纸外） */
function sideMm(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, 0), MAX_MARGIN_MM) : fallback;
}

/** 两侧之和超预算就按比例往回收（预算已含正文下限），收完不为负 */
function fitPair(m: MarginMm, a: keyof MarginMm, b: keyof MarginMm, budget: number) {
  const sum = m[a] + m[b];
  if (sum <= budget || sum <= 0) return;
  const k = Math.max(budget, 0) / sum;
  // 往 0.1mm 收着取：四舍五入会把某一边抬上去，两侧一起抬就把正文下限吃穿了
  m[a] = Math.floor(m[a] * k * 10) / 10;
  m[b] = Math.floor(m[b] * k * 10) / 10;
}

/** 这一张纸的版面尺寸（内缩后的可打区），编辑器报数与码的宽度预算都用它 */
export function contentBoxMm(spec: PaperSpec): { widthMm: number; heightMm: number | null } {
  const m = spec.marginMm;
  return { widthMm: spec.widthMm - m.left - m.right, heightMm: spec.heightMm == null ? null : spec.heightMm - m.top - m.bottom };
}

/**
 * 把模板存的内缩并进纸型默认边距（缺项/脏值退回默认）。
 *
 * 为什么按"内缩"而不是直接存四个边距数：出厂那套边距跟着纸型走（241 是 10/10/6/6，A4 是 14/14/12/12），
 * 站点调的只是"在这之上再让开多少"。存绝对值的话，今后改任何一档纸型的默认边距，
 * 全站点存过的票会跟着一起被写死回老数字。
 */
export function resolveMarginMm(spec: PaperSpec, override?: Partial<MarginMm>): MarginMm {
  const base = spec.marginMm;
  const m: MarginMm = {
    top: sideMm(override?.top, base.top),
    right: sideMm(override?.right, base.right),
    bottom: sideMm(override?.bottom, base.bottom),
    left: sideMm(override?.left, base.left),
  };
  fitPair(m, "left", "right", spec.widthMm - MIN_CONTENT_MM);
  if (spec.heightMm != null) fitPair(m, "top", "bottom", spec.heightMm - MIN_CONTENT_MM);
  return m;
}

/**
 * 拖动某一条参考线后的四边内缩（纯函数，判据在 `scripts/receipt-code/check.ts`）。
 *
 * `deltaMm` 是**线在纸上移动的距离**（屏幕位移换算来的毫米，带符号：向右/向下为正），
 * 所以拖左边那条是加大左边距、拖右边那条是缩小右边距。0.5mm 吸附：
 * 联单的格线按毫米排，拖出 13.7mm 这种数既对不上纸也读不出来，不如让它停在 13.5。
 * 越界时停在极限上（正文下限 / 单侧上限），不让一条线穿过去或把版面吃光。
 */
export function dragMarginMm(spec: PaperSpec, cur: MarginMm, edge: keyof MarginMm, deltaMm: number): MarginMm {
  const step = Math.round(deltaMm * 2) / 2;
  const next = { ...cur };
  // 左/上那条线往纸心走 = 内缩变大；右/下那条线相反
  const signed = edge === "right" || edge === "bottom" ? -step : step;
  const hPair = edge === "left" || edge === "right";
  const other = hPair ? (edge === "left" ? "right" : "left") : edge === "top" ? "bottom" : "top";
  // 卷纸纵向没有纸高可依据（长度随内容走），只受单侧上限管
  const axisMm = hPair ? spec.widthMm : spec.heightMm;
  const room = axisMm == null ? MAX_MARGIN_MM : Math.max(axisMm - MIN_CONTENT_MM - cur[other], 0);
  next[edge] = Math.min(Math.max(cur[edge] + signed, 0), Math.min(MAX_MARGIN_MM, room));
  return next;
}

/**
 * 把拖出来的四边折回「只写和纸型默认不一样的那几边」（没人动过就返回 undefined）。
 *
 * `dragMarginMm` 给的是四个数都齐的绝对值，整份存进模板等于把另外三条谁也没碰过的线一起钉死在
 * 今天这套出厂边距上——今后调任何一档纸型的默认边距，这个人会被自己没动过的那条线按住不动。
 * 存成"缺哪边补哪边"，`resolveMarginMm` 才继续按纸型默认补剩下的那几边。
 */
export function toMarginOverride(base: PaperSpec, margins: MarginMm): Partial<MarginMm> | undefined {
  const out: Partial<MarginMm> = {};
  for (const edge of ["top", "right", "bottom", "left"] as const) {
    if (margins[edge] !== base.marginMm[edge]) out[edge] = margins[edge];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export const DOT241_DIVISIONS: Record<Dot241Division, { label: string; heightMm: number; note: string }> = {
  full: { label: "整张", heightMm: 279.4, note: "241 × 279.4 mm 整张连续纸" },
  half: { label: "二等分", heightMm: 139.7, note: "241 × 139.7 mm 二等分连续纸" },
  third: { label: "三等分", heightMm: 93.1, note: "241 × 93.1 mm 三等分连续纸" },
};

/** 老配置/空值退二等分：PAPER_SPEC.dot241 原来写死的 140mm 就是这一档 */
export function parseDot241Division(v: unknown): Dot241Division {
  return v === "full" || v === "third" ? v : "half";
}

/** 取某张纸在站点当前等分下的真实几何；非 241 纸原样返回（自定义纸的几何在 id 里，见 `paperSpecOf`） */
export function effectivePaperSpec(kind: PaperId, division: Dot241Division, marginOverride?: Partial<MarginMm>): PaperSpec {
  const base = kind === "dot241"
    ? (() => {
        const h = DOT241_DIVISIONS[division].heightMm;
        return { ...PAPER_SPEC.dot241, heightMm: h, cssSize: `241mm ${h}mm`, note: DOT241_DIVISIONS[division].note };
      })()
    : paperSpecOf(kind);
  return marginOverride ? { ...base, marginMm: resolveMarginMm(base, marginOverride) } : base;
}

/** 1mm = 96/25.4 px（CSS 绝对单位，屏幕与打印一致） */
export const MM_TO_PX = 96 / 25.4;

export const mmToPx = (mm: number) => mm * MM_TO_PX;

/** 纸张在屏幕上的像素宽度 */
export const paperPxWidth = (kind: PaperId) => mmToPx(paperSpecOf(kind).widthMm);

/** 纸张在屏幕上的像素高度（卷纸为 null） */
export const paperPxHeight = (kind: PaperId) => {
  const h = paperSpecOf(kind).heightMm;
  return h == null ? null : mmToPx(h);
};

/**
 * 票面版式。与纸型分开，是因为"长什么样"和"打在什么纸上"不是一回事：
 * 241 针式连续纸走的也是行式排版（`escpos.ts` → GDI），把它排成小票风格反而更接近出纸效果；
 * 反过来 A4 台账确实需要网格表格，换成小票风格就没人看得懂了。
 * 所以版式是模板的一个字段，纸型只决定它的初始值。
 */
export type ReceiptLayout = "receipt" | "sheet";

export const LAYOUT: Record<ReceiptLayout, string> = {
  receipt: "小票风格（窄条 · 居中抬头 · 虚线分隔）",
  sheet: "单据风格（分栏 · 表格 · 方框署名）",
};

/** 卷纸：高度随内容走，打印时按实测内容高度给 @page 一个精确高度 */
export const isRollPaper = (kind: PaperId) => paperSpecOf(kind).heightMm == null;

/** 纸型决定的默认版式：热敏 → 小票；A4 / A5 / 针式 / 自定义定长纸 → 单据 */
export const defaultLayout = (kind: PaperId): ReceiptLayout => (isRollPaper(kind) ? "receipt" : "sheet");
