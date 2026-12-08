import { z } from "zod";
import { PAPER_KINDS } from "@/lib/constants";
import { normalizeTemplate, withFactoryUnits } from "./defaults";
import { LAYOUT } from "./paper";
import { SCENARIOS } from "./scenarios";
import { BLOCK_LABEL, CODE_STYLE_LABEL, FONT_LABEL, type FieldKind, type ReceiptFont, type ReceiptScenario, type ReceiptTemplate } from "./types";
import { bindingsOf, liftLegacyContents } from "./content";

const FORMAT = "banghe.receipt-template";
/**
 * 分享 JSON 的格式版本。
 *
 * v1 = 单位还拼在数据层里那一代（`weight()` 补 " kg"、`money()` 补 "¥"），文件里没有任何单位字段；
 * v2 = 单位挪到版式上，写法是「值前 / 值后」两个框（`prefix/suffix`、`fieldAffixes/columnAffixes`）；
 * v3 = 一处一串内容模板（`GridCell.content`、`fieldContents/columnContents`），文件里写的就是作者要的。
 * 读的时候三种都接：v1/v2 那份先由 `content.ts::liftLegacyContents` 折成 v3 的写法，v1 再按当年的口径
 * 把单位补到版式上（`defaults.ts::FIELD_CONTENTS`），导进来的票面才与导出者在自己机器上看到的一致。
 * 写只写 v3 —— 已经升到本版的站点读不了 v3 文件（照旧报「当前版本无法读取」），同一站点请一并升级。
 */
export const TEMPLATE_JSON_VERSION = 3;
export const MAX_TEMPLATE_JSON_BYTES = 1024 * 1024;

const FIELD_KINDS = ["text", "money", "weight", "ton", "percent", "datetime", "enum"] as const satisfies readonly FieldKind[];
/**
 * 一处内容的长度上限：一格 80 字足够写「¥{{goods_amount}}（含税，第 {{print_number}} 次打印）」这种。
 * 卡住它是为了让一张手写 JSON 不至于把票面撑成一堵墙。编辑器那个框直接 import 这一个数：
 * 两处各写一份的话，框里放行、导出被拒，站长只能反复试才知道是哪一头在拦。
 */
export const MAX_CONTENT_CHARS = 80;
const content = z.string().max(MAX_CONTENT_CHARS);
/** 字段区 / 表格区按 key 记的内容表：key 是场景字段名或列名，数量给个宽裕但有限的上限 */
const contentMap = z
  .record(z.string().min(1).max(64), content)
  .refine((m) => Object.keys(m).length <= 500, { message: "单位设置过多" });

const cell = z.object({
  content: content.optional(),
  label: z.string(),
  colspan: z.number().int().min(1).max(1000).optional(),
  rowspan: z.number().int().positive().optional(),
  kind: z.enum(FIELD_KINDS).optional(),
  head: z.boolean().optional(),
  align: z.enum(["left", "center", "right"]).optional(),
  fontSize: z.number().optional(),
  lineHeight: z.number().optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  border: z.boolean().optional(),
  valign: z.enum(["top", "middle", "bottom"]).optional(),
  nowrap: z.boolean().optional(),
  bg: z.string().optional(),
  padding: z.number().optional(),
});

const section = z.object({
  id: z.string().trim().min(1),
  kind: z.enum(Object.keys(BLOCK_LABEL) as (keyof typeof BLOCK_LABEL)[]),
  title: z.string().optional(),
  fields: z.array(z.string()).optional(),
  fieldContents: contentMap.optional(),
  dataset: z.string().optional(),
  columns: z.array(z.string()).optional(),
  columnContents: contentMap.optional(),
  signers: z.array(z.string()).optional(),
  rows: z.array(z.object({ cells: z.array(cell) })).optional(),
  colWidths: z.array(z.number()).optional(),
  rowHeights: z.array(z.number()).optional(),
  text: z.string().optional(),
  codeStyle: z.enum(Object.keys(CODE_STYLE_LABEL) as (keyof typeof CODE_STYLE_LABEL)[]).optional(),
  qrScale: z.literal([1, 2, 3, 4, 5]).optional(),
  qrCaption: z.boolean().optional(),
  required: z.boolean().optional(),
});

const templateSchema = z.object({
  scenario: z.enum(Object.keys(SCENARIOS) as ReceiptScenario[]),
  name: z.string(),
  paper: z.enum(PAPER_KINDS),
  layout: z.enum(Object.keys(LAYOUT) as (keyof typeof LAYOUT)[]).optional(),
  /** 票面字体：代号而不是 CSS 串，取值范围由 `FONT_LABEL` 那一行推出来，编辑器与渲染器共用同一份表 */
  font: z.enum(Object.keys(FONT_LABEL) as ReceiptFont[]).optional(),
  title: z.string(),
  /** 可打区域内缩：四边都能单独写，取值范围与脏值回落在 `paper.ts::resolveMarginMm` 里定 */
  marginMm: z
    .object({ top: z.number(), right: z.number(), bottom: z.number(), left: z.number() })
    .partial()
    .optional(),
  copyNote: z.string(),
  showReprintBadge: z.boolean(),
  showStationName: z.boolean().optional(),
  showStationAddress: z.boolean().optional(),
  showStationPhone: z.boolean().optional(),
  showTitle: z.boolean().optional(),
  headerLeading: z.number().optional(),
  showCopyNote: z.boolean().optional(),
  showDocNo: z.boolean().optional(),
  showDocDate: z.boolean().optional(),
  showHeaderRule: z.boolean().optional(),
  showFooter: z.boolean().optional(),
  sections: z.array(section),
  updatedAt: z.string().default(""),
}) satisfies z.ZodType<ReceiptTemplate>;

function validateTemplate(data: unknown): ReceiptTemplate {
  const result = templateSchema.safeParse(data);
  if (!result.success) {
    const path = result.error.issues[0]?.path.join(".");
    throw new Error(path ? `模板字段缺失或格式有误（${path}）` : "文件里没有可用的打印模板");
  }
  const template = result.data;
  if (template.scenario === "outbound_order") throw new Error("出库码单已停用，请使用出库磅单模板");
  if (new Set(template.sections.map(({ id }) => id)).size !== template.sections.length) {
    throw new Error("模板包含重复的区块 ID");
  }

  // 跨行和跨列会展开为占位格。限制展开后的规模，避免少量 JSON 使预览卡住。
  let gridSlots = 0;
  for (const { kind, rows } of template.sections) {
    if (kind !== "grid" || !rows) continue;
    rows.forEach((row, r) => {
      for (const cell of row.cells) {
        gridSlots += (cell.colspan ?? 1) * Math.min(cell.rowspan ?? 1, rows.length - r);
      }
    });
  }
  if (gridSlots > 250_000) throw new Error("模板表格过大，请减少行列或合并范围");
  return template;
}

export function parseTemplateJson(source: string): ReceiptTemplate {
  let data: unknown;
  try {
    data = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("这份文件不是有效的 JSON");
  }
  let legacyVersion = 0;
  if (data && typeof data === "object" && "format" in data) {
    if (data.format !== FORMAT) throw new Error("这份文件不是磅禾打印模板");
    const version = "version" in data ? data.version : 0;
    if (version !== 1 && version !== 2 && version !== TEMPLATE_JSON_VERSION) {
      throw new Error("当前版本无法读取这份打印模板");
    }
    legacyVersion = version;
    data = "template" in data ? data.template : null;
  }
  // v1/v2 的写法（格子只有 `key`、单位分「值前/值后」两个框）先折成内容模板，下面那份校验只认本版写法。
  // 没有信封的手写文件也走这一步：lift 对已是本版的对象是恒等的，少了它手写那份里的 `key` 会被 zod 剥掉，
  // 格子静默变成一格空白——作者看着自己写对了，票面上却什么都没有。
  const folded = legacyVersion === TEMPLATE_JSON_VERSION ? data : liftLegacyContents(data as unknown as ReceiptTemplate);
  const template = normalizeTemplate(validateTemplate(folded));
  // 没有信封的裸模板对象（手写的）按"作者写什么就是什么"处理，不替他补单位
  return legacyVersion === 1 ? withFactoryUnits(template) : template;
}

export function serializeTemplateJson(draft: ReceiptTemplate): string {
  const json =
    JSON.stringify({ format: FORMAT, version: TEMPLATE_JSON_VERSION, template: validateTemplate(draft) }, null, 2) + "\n";
  if (new TextEncoder().encode(json).length > MAX_TEMPLATE_JSON_BYTES) {
    throw new Error("模板文件超过 1 MB，请精简内容后再导出");
  }
  return json;
}

export function unavailableTemplateBindings(template: ReceiptTemplate): string[] {
  const spec = SCENARIOS[template.scenario];
  const available = new Set(spec.fields.map(({ key }) => key));
  const missing = new Set<string>();
  for (const section of template.sections) {
    if (section.kind === "table" && section.dataset) {
      const dataset = spec.tables?.find((table) => table.dataset === section.dataset);
      if (!dataset) {
        missing.add(section.dataset);
      } else {
        for (const column of section.columns ?? []) {
          if (!dataset.columns.some(({ key }) => key === column)) missing.add(column);
        }
      }
    }
    const fields = section.kind === "kv" ? [...(section.fields ?? []), ...Object.values(section.fieldContents ?? {}).flatMap(bindingsOf)]
      : section.kind === "grid" ? section.rows?.flatMap(({ cells }) => cells.flatMap((c) => bindingsOf(c.content))) ?? []
        : [...(section.text ?? "").matchAll(/\{\{(.+?)\}\}/g)].map((match) => match[1].trim());
    for (const key of fields) if (!available.has(key)) missing.add(key);
  }
  return [...missing];
}
