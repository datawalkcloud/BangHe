import { z } from "zod";
import { PAPER_KINDS } from "@/lib/constants";
import { normalizeTemplate } from "./defaults";
import { LAYOUT } from "./paper";
import { SCENARIOS } from "./scenarios";
import { BLOCK_LABEL, CODE_STYLE_LABEL, type FieldKind, type ReceiptScenario, type ReceiptTemplate } from "./types";

const FORMAT = "banghe.receipt-template";
const VERSION = 1;
export const MAX_TEMPLATE_JSON_BYTES = 1024 * 1024;

const FIELD_KINDS = ["text", "money", "weight", "ton", "percent", "datetime", "enum"] as const satisfies readonly FieldKind[];
const cell = z.object({
  key: z.string().optional(),
  label: z.string(),
  colspan: z.number().int().min(1).max(1000).optional(),
  rowspan: z.number().int().positive().optional(),
  kind: z.enum(FIELD_KINDS).optional(),
  showUnit: z.boolean().optional(),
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
  dataset: z.string().optional(),
  columns: z.array(z.string()).optional(),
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
  title: z.string(),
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
  if (data && typeof data === "object" && "format" in data) {
    if (data.format !== FORMAT) throw new Error("这份文件不是磅禾打印模板");
    if (!("version" in data) || data.version !== VERSION) throw new Error("当前版本无法读取这份打印模板");
    data = "template" in data ? data.template : null;
  }
  return normalizeTemplate(validateTemplate(data));
}

export function serializeTemplateJson(draft: ReceiptTemplate): string {
  const json = JSON.stringify({ format: FORMAT, version: VERSION, template: validateTemplate(draft) }, null, 2) + "\n";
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
    const fields = section.kind === "kv" ? section.fields ?? []
      : section.kind === "grid" ? section.rows?.flatMap(({ cells }) => cells.flatMap(({ key, head }) => key && !head ? [key] : [])) ?? []
        : [...(section.text ?? "").matchAll(/\{\{(.+?)\}\}/g)].map((match) => match[1].trim());
    for (const key of fields) if (!available.has(key)) missing.add(key);
  }
  return [...missing];
}
