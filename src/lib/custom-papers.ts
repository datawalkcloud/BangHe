/**
 * 自定义纸型登记表：站点级一份，存站点参数 `print_custom_papers`（json 数组 `[{ id, name }]`）。
 *
 * id 自带几何（`custom:<宽>x<高>`，见 `constants.ts` 的 `CustomPaperId`），这里登记的只是**名字**——
 * 设备中心纸型下拉、模板编辑器纸张标签页、预览说明用的叫法。所以删掉一条不会让哪台打印机打不了：
 * 几何照样从 id 里读，只是标签回落成「自定义 W × H mm」。
 *
 * 判据（尺寸范围、同名同尺寸）只写在这个纯模块里：弹窗、设备中心表单与自检脚本共用这一份。
 */
import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useSetting, useSettings } from "@/hooks/useLookups";
import { customPaperId, isCustomPaperId, parseCustomPaper, type CustomPaperId, type PaperId } from "@/lib/constants";
import { actorId } from "@/store/session";

export const CUSTOM_PAPERS_KEY = "print_custom_papers";

export interface CustomPaper {
  id: CustomPaperId;
  name: string;
}

/** 名称给下拉与标签页用，20 字够写「收购磅单（二联）」 */
export const CUSTOM_PAPER_NAME_MAX = 20;
/** 尺寸按常见激光 / 针式机真会进的纸收口：窄于 40 的标签纸打不了单据，宽于 A3 没几台机器进得去 */
export const CUSTOM_PAPER_WIDTH_MM = { min: 40, max: 520 } as const;
export const CUSTOM_PAPER_HEIGHT_MM = { min: 40, max: 600 } as const;

/** 读登记表：脏行（id 不合法 / 没名字）跳过，不让一行坏数据把整张表读空；不是 JSON 也按空表算 */
export function parseCustomPapers(raw: string | null | undefined): CustomPaper[] {
  let v: unknown;
  try {
    v = raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: CustomPaper[] = [];
  for (const row of v) {
    if (!row || typeof row !== "object") continue;
    const { id, name } = row as Record<string, unknown>;
    if (!isCustomPaperId(id) || typeof name !== "string" || !name.trim()) continue;
    out.push({ id, name: name.trim() });
  }
  return out;
}

/** 登记表 → 标签表（id → 名称），喂 `constants.ts::paperLabel` 的 `names` */
export function customPaperNames(papers: readonly CustomPaper[]): Record<string, string> {
  return Object.fromEntries(papers.map((p) => [p.id, p.name]));
}

/** 这张纸登记过的名字；没登记返回 undefined（让 `paperLabel` 回落到尺寸叫法） */
export function customPaperNameOf(papers: readonly CustomPaper[], paper: PaperId): string | undefined {
  return papers.find((p) => p.id === paper)?.name;
}

/** 尺寸在合法范围内（调用方从数字输入框拿到的是数，0.1mm 步由输入框自己管） */
export function customSizeInRange(widthMm: number, heightMm: number): boolean {
  const ok = (n: number, r: { min: number; max: number }) => Number.isFinite(n) && n >= r.min && n <= r.max;
  return ok(widthMm, CUSTOM_PAPER_WIDTH_MM) && ok(heightMm, CUSTOM_PAPER_HEIGHT_MM);
}

function sameSize(a: CustomPaperId, b: CustomPaperId): boolean {
  const x = parseCustomPaper(a);
  const y = parseCustomPaper(b);
  return !!x && !!y && x.widthMm === y.widthMm && x.heightMm === y.heightMm;
}

/**
 * 新建 / 改名前的校验，返回一句现场看得懂的错误；合法返回 null。
 *
 * `editingId` = 正在改的那条（改名时跳过它自己）。同尺寸只能有一条：两条 `custom:210x140`
 * 在下拉里长得一样，选的时候分不出谁是谁。
 */
export function validateCustomPaper(
  input: { name: string; widthMm: number; heightMm: number },
  existing: readonly CustomPaper[],
  editingId?: CustomPaperId,
): string | null {
  const name = input.name.trim();
  if (!name) return "名称必填";
  if (name.length > CUSTOM_PAPER_NAME_MAX) return `名称最多 ${CUSTOM_PAPER_NAME_MAX} 个字`;
  if (!customSizeInRange(input.widthMm, input.heightMm)) {
    return `尺寸要在 宽 ${CUSTOM_PAPER_WIDTH_MM.min}–${CUSTOM_PAPER_WIDTH_MM.max} × 高 ${CUSTOM_PAPER_HEIGHT_MM.min}–${CUSTOM_PAPER_HEIGHT_MM.max} mm 之间`;
  }
  const id = customPaperId(input.widthMm, input.heightMm);
  const dupSize = existing.find((p) => p.id !== editingId && sameSize(p.id, id));
  if (dupSize) return `已有同尺寸的自定义纸型「${dupSize.name}」`;
  const dupName = existing.find((p) => p.id !== editingId && p.name === name);
  if (dupName) return `已有叫「${name}」的自定义纸型`;
  return null;
}

/** 登记表整份写回站点参数（json 文本）；桌面端由后端按 json 档校验编码 */
export function serializeCustomPapers(papers: readonly CustomPaper[]): string {
  return JSON.stringify(papers.map((p) => ({ id: p.id, name: p.name })));
}

export type CustomPapersState = {
  papers: CustomPaper[];
  /** id → 名称，直接喂 `paperLabel(id, names)` */
  names: Record<string, string>;
  /** 站点参数还没读到（首屏加载中）；此时登记表按空算，别把「空」当成最终状态去校验重名 */
  loading: boolean;
  save: (next: CustomPaper[]) => Promise<void>;
};

/**
 * 站点自定义纸型登记表（react-query 的 settings 缓存）。保存走 `api.saveSetting`，
 * 存完让 settings 失效重取——桌面端 refetch 带回新值，演示端同一批对象被复用。
 */
export function useCustomPapers(): CustomPapersState {
  const { raw } = useSetting(CUSTOM_PAPERS_KEY);
  const { isPending } = useSettings();
  const qc = useQueryClient();
  const papers = useMemo(() => parseCustomPapers(raw), [raw]);
  const names = useMemo(() => customPaperNames(papers), [papers]);
  const save = useCallback(
    async (next: CustomPaper[]) => {
      await api.saveSetting(CUSTOM_PAPERS_KEY, serializeCustomPapers(next), actorId());
      await qc.invalidateQueries({ queryKey: ["settings"] });
    },
    [qc],
  );
  return { papers, names, loading: isPending, save };
}
