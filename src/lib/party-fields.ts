/**
 * 档案自定义字段的纯函数口径（03 §9.31 / §9.32）。
 *
 * 单独成一份而不是塞在页面里，是因为「哪些字段该出现在这张档案上」与「这一格该显示成什么」
 * 这两条判据有四个消费者：建档表单、档案详情、档案列表列、收购台账 CSV。
 * 长在各处迟早分叉（详情页显示「1」、列表显示「true」这类），这里收成一份，
 * 与后端 `masters.rs` 的同一判据逐字对齐。
 */
import type { PartyType } from "@/lib/constants";
import type { PartyField, PartyFieldValue } from "@/mock/types";

/**
 * 某身份下该渲的字段：启用 + 适用该身份，按 `sort_order`、再按 id 稳定排。
 * 与 `masters.rs::apply_party_field_values` 的筛法、`mock/masters.ts::visiblePartyFields` 同一条。
 */
export function visiblePartyFields(fields: readonly PartyField[], partyType: PartyType | null | undefined): PartyField[] {
  if (partyType == null) return [];
  return fields
    .filter((f) => f.is_active === 1 && f.party_types.includes(partyType))
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
}

/** 某身份下该展示的字段：含**已停用**的，只要那张档案上留着值就照旧展示与导出。 */
export function displayablePartyFields(fields: readonly PartyField[], values: readonly PartyFieldValue[]): PartyField[] {
  const filled = new Set(values.filter((v) => v.value_text.trim() !== "").map((v) => v.field_id));
  return fields.filter((f) => filled.has(f.id)).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
}

/**
 * 把库里那一格文本渲成人话。
 *
 * `bool` 是唯一需要翻译的（库里存 `1`/`0`，界面写「是 / 否」）；`number` 补单位后缀，
 * 其余原样。空值一律回空串——调用方自己决定是显示「—」还是整格不出现，
 * 这里不替界面拿主意（详情页要"—"，CSV 要空单元格，两种都对）。
 */
export function formatPartyFieldValue(field: PartyField, raw: string | null | undefined): string {
  const v = (raw ?? "").trim();
  if (v === "") return "";
  switch (field.data_type) {
    case "bool":
      return v === "1" ? "是" : v === "0" ? "否" : v;
    case "number":
      return field.unit ? `${v} ${field.unit}` : v;
    default:
      return v;
  }
}

/** 一张档案该展示的字段 + 已填值，按展示顺序排好，详情页 / 列表列 / CSV 共用这一份拼装 */
export function partyFieldDisplay(
  fields: readonly PartyField[],
  values: readonly PartyFieldValue[],
): { field: PartyField; text: string }[] {
  return displayablePartyFields(fields, values).map((field) => ({
    field,
    text: formatPartyFieldValue(field, values.find((v) => v.field_id === field.id)?.value_text),
  }));
}

/**
 * 导出 CSV 用的列名：单位拼进表头而不是塞进每个单元格。
 *
 * 屏幕上看「50 亩」是对的，CSV 里那一格写「50 亩」就废了——补贴申报那种按亩数求和的
 * 表拿到手全变成文本列，Excel 加不出总数。所以导出走 [`formatPartyFieldValueForExport`]
 * 给裸值，单位只在表头出现一次。
 */
export const partyFieldCsvHeader = (field: PartyField): string =>
  field.unit && field.data_type === "number" ? `${field.label}(${field.unit})` : field.label;

/** 导出 CSV 用的单元格：与屏显同一套判据，只把数字的单位后缀摘掉、布尔仍翻成「是 / 否」 */
export function formatPartyFieldValueForExport(field: PartyField, raw: string | null | undefined): string {
  const v = (raw ?? "").trim();
  if (v === "") return "";
  if (field.data_type === "bool") return v === "1" ? "是" : v === "0" ? "否" : v;
  return v;
}
