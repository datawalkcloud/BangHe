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

/** 导出 CSV 用的列名：单位拼进表头而不是塞进每个单元格。
 *
 * 屏幕上看「50 亩」是对的，CSV 里那一格写「50 亩」就废了——补贴申报那种按亩数求和的
 * 表拿到手全变成文本列，Excel 加不出总数。所以导出走 [`formatPartyFieldBareValue`]
 * 给裸值，单位只在表头出现一次。
 */
export const partyFieldCsvHeader = (field: PartyField): string =>
  field.unit && field.data_type === "number" ? `${field.label}(${field.unit})` : field.label;

/**
 * 裸值格式：只做「是 / 否」这类**取值翻译**，不补单位。
 *
 * 两个消费者都要求裸值，理由不同但口径必须同一个：
 *  · 导出 CSV —— 数字列写「50 亩」会让补贴申报那张表在 Excel 里加不出总数，单位只能进表头
 *    （见 [`partyFieldCsvHeader`]）。
 *  · 小票模板 —— 数据层一贯只给裸值，单位写在版式的内容串里（`{{cf:2}} 亩`），与毛重/粮款
 *    那些字段同一条规矩（`scenarios.tsx` 里那句「一律裸值」）。这里若把单位烘进值里，
 *    站长在内容串里照习惯再补一次就成了「52 亩 亩」。
 *
 * 屏幕上那一格要带单位，用的是 [`formatPartyFieldValue`]，两者别混。
 */
export function formatPartyFieldBareValue(field: PartyField, raw: string | null | undefined): string {
  const v = (raw ?? "").trim();
  if (v === "") return "";
  if (field.data_type === "bool") return v === "1" ? "是" : v === "0" ? "否" : v;
  return v;
}

/* ------------------------------------------------- 小票模板里的档案字段绑定 */

/**
 * 票面内容模板绑一个档案字段时用的键：`cf:<field_id>`。
 *
 * 认 id 不认字段名，理由与档案值表存文本、导出认列名是两件事：模板是**版式**，版式要说的是
 * 「这一格印哪一栏」，而字段名是字典数据、站长随时会改。改名之后台账、详情、列表都跟着新名走，
 * 票面若停在旧名就是一处静默分叉——所以票上那一行的标签也在出票那一刻按 id 现取（见
 * `render.tsx::kvClusters`），绑定的 id 才是存进模板里的东西。
 *
 * 前缀带冒号是因为场景字段目录里的 key 都不含冒号（`party_name` / `net_weight`…），
 * 老模板与别的场景的 key 不会被误认成档案字段。
 */
const ARCHIVED_BINDING = /^cf:(\d+)$/;

/** 给一个字段 id 出绑定串：`partyFieldBinding(12)` → `"cf:12"` */
export const partyFieldBinding = (fieldId: number): string => `cf:${fieldId}`;

/** 这串绑定是不是档案字段绑定（不是场景目录里的固定字段） */
export const isPartyFieldBinding = (key: string): boolean => ARCHIVED_BINDING.test(key.trim());

/** 从 `cf:<id>` 里取字段 id；不是档案字段绑定就回 null（扫模板找引用时要按 id 归堆） */
export function parsePartyFieldId(key: string | undefined): number | null {
  if (!key) return null;
  const m = ARCHIVED_BINDING.exec(key.trim());
  return m ? Number(m[1]) : null;
}

/** 读一次档案字段绑定的结果，三态分明——「这个场景压根不带字典」与「字段被删了」必须能分开 */
export type PartyFieldRead =
  /** 这份上下文没有提供字段字典（非磅单场景，或打印入口忘了带 `ctx.partyFields`） */
  | { state: "off" }
  /** 字典给到了，但那个 id 已经不在里面：站长了这个字段，模板还指着它 */
  | { state: "deleted" }
  /** 字段还在。`text` 是**裸值**（不含单位，见 [`formatPartyFieldBareValue`]），没填过就是空串 */
  | { state: "ok"; field: PartyField; text: string };

/**
 * 按 id 从上下文里的字段字典取一栏的值。
 *
 * 字典（`ctx.partyFields`）与值（`ctx.party.custom_fields`）都是出票那一刻现取的，
 * 所以「先按合作社建、后来改成农户」留下的那格照样印得出来——磅单挂的是这张档案，
 * 不是档案在某个时刻的样子。
 *
 * 给的是裸值：单位由模板的内容串自己写（`{{cf:2}} 亩`），与毛重/粮款那些场景字段同一条规矩，
 * 否则站长照习惯补一次单位就成「52 亩 亩」。
 */
export function readPartyFieldBinding(key: string, ctx: { partyFields?: PartyField[]; party?: { custom_fields?: PartyFieldValue[] } | null }): PartyFieldRead {
  const m = ARCHIVED_BINDING.exec(key.trim());
  if (!m) return { state: "off" };
  if (ctx.partyFields === undefined) return { state: "off" };
  const field = ctx.partyFields.find((f) => f.id === Number(m[1]));
  if (!field) return { state: "deleted" };
  // 停用字段照旧印得出旧值：停用的意思是「别再填」，不是「这张票别再印」
  const raw = ctx.party?.custom_fields?.find((v) => v.field_id === field.id)?.value_text;
  return { state: "ok", field, text: formatPartyFieldBareValue(field, raw) };
}

