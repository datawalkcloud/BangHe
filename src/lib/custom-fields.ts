/**
 * 自定义字段的纯函数口径（03 §9.31 / §9.32）。
 *
 * 单独成一份而不是塞在页面里，是因为「哪些字段该出现在这一行上」与「这一格该显示成什么」
 * 这两条判据有多个消费者：建档表单、档案详情、档案列表列、收购台账 CSV、小票模板。
 * 长在各处迟早分叉（详情显示「1」、列表显示「true」这类），这里收成一份，
 * 与后端 `masters.rs` 的同一判据逐字对齐。
 *
 * 0045 把字段字典泛化成「按对象分」之后，这里的函数一律带 `entity` / `scope`：
 * 农户用 `entity="party"`、`scope` 取 §9.6 五类身份之一；接新对象时传它自己的坐标即可，
 * 不必再抄一份同名的判断。
 */
import type { PartyType } from "@/lib/constants";
import type { CustomField, CustomFieldEntity, CustomFieldValue } from "@/mock/types";

/**
 * 某一对象行该渲的字段：启用 + 适用于该范围值，按 `sort_order`、再按 id 稳定排。
 * 与 `masters.rs::custom_field_applies` 逐字同一条判据。
 *
 * `scope_values` 为空＝**不限范围**（03 §9.31）：这一维界面上暂时不暴露，新建一律落空数组，
 * 所以"空"才是常态、必须看得见字段；把它当成"哪都不出现"会让所有自建字段凭空消失。
 *
 * `scope` 传 null 表示该对象压根没有子集维度，此时只看启用。
 */
export function visibleCustomFields(
  fields: readonly CustomField[],
  entity: CustomFieldEntity,
  scope: string | null | undefined,
): CustomField[] {
  return fields
    .filter((f) => f.entity === entity && f.is_active === 1 && (scope == null || f.scope_values.length === 0 || f.scope_values.includes(scope)))
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
}

/** 农户档案的便捷包装：`entity="party"`、scope 取身份。页面里少写一处字面量，也少一处写错的机会。 */
export const visiblePartyFields = (fields: readonly CustomField[], partyType: PartyType | null | undefined): CustomField[] =>
  visibleCustomFields(fields, "party", partyType);

/** 某对象行该展示的字段：含**已停用**的，只要那一行留着值就照旧展示与导出。 */
export function displayableCustomFields(fields: readonly CustomField[], values: readonly CustomFieldValue[]): CustomField[] {
  const filled = new Set(values.filter((v) => v.value_text.trim() !== "").map((v) => v.field_id));
  return fields.filter((f) => filled.has(f.id)).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
}

/**
 * 把库里那一格文本渲成人话（屏显用，数字带单位）。
 *
 * `bool` 是唯一需要翻译的（库里存 `1`/`0`，界面写「是 / 否」）；`number` 补单位后缀，
 * 其余原样。空值一律回空串——调用方自己决定是显示「—」还是整格不出现，
 * 这里不替界面拿主意（详情要"—"，CSV 要空单元格，两种都对）。
 */
export function formatCustomFieldValue(field: CustomField, raw: string | null | undefined): string {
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

/** 某对象行该展示的字段 + 已填值，按展示顺序排好，详情页 / 列表列共用这一份拼装 */
export function customFieldDisplay(
  fields: readonly CustomField[],
  values: readonly CustomFieldValue[],
): { field: CustomField; text: string }[] {
  return displayableCustomFields(fields, values).map((field) => ({
    field,
    text: formatCustomFieldValue(field, values.find((v) => v.field_id === field.id)?.value_text),
  }));
}

/** 导出 CSV 用的列名：单位拼进表头而不是塞进每个单元格。
 *
 * 屏幕上看「50 亩」是对的，CSV 里那一格写「50 亩」就废了——补贴申报那种按亩数求和的
 * 表拿到手全变成文本列，Excel 加不出总数。所以导出走 [`formatCustomFieldBareValue`]
 * 给裸值，单位只在表头出现一次。
 */
export const customFieldCsvHeader = (field: CustomField): string =>
  field.unit && field.data_type === "number" ? `${field.label}(${field.unit})` : field.label;

/**
 * 裸值格式：只做「是 / 否」这类**取值翻译**，不补单位。
 *
 * 两个消费者都要求裸值，理由不同但口径必须同一个：
 *  · 导出 CSV —— 数字列写「50 亩」会让补贴申报那张表在 Excel 里加不出总数，单位只能进表头
 *    （见 [`customFieldCsvHeader`]）。
 *  · 小票模板 —— 数据层一贯只给裸值，单位写在版式的内容串里（`{{cf:2}} 亩`），与毛重/粮款
 *    那些字段同一条规矩（`scenarios.tsx` 里那句「一律裸值」）。这里若把单位烘进值里，
 *    站长在内容串里照习惯再补一次就成了「52 亩 亩」。
 *
 * 屏幕上那一格要带单位，用的是 [`formatCustomFieldValue`]，两者别混。
 */
export function formatCustomFieldBareValue(field: CustomField, raw: string | null | undefined): string {
  const v = (raw ?? "").trim();
  if (v === "") return "";
  if (field.data_type === "bool") return v === "1" ? "是" : v === "0" ? "否" : v;
  return v;
}

/* ------------------------------------------------- 小票模板里的字段绑定 */

/**
 * 票面内容模板绑一个自定义字段时用的键：`cf:<field_id>`。
 *
 * 认 id 不认字段名，理由与档案值表存文本、导出认列名是两件事：模板是**版式**，版式要说的是
 * 「这一格印哪一栏」，而字段名是字典数据、站长随时会改。改名之后台账、详情、列表都跟着新名走，
 * 票面若停在旧名就是一处静默分叉——所以票上那一行的标签也在出票那一刻按 id 现取（见
 * `render.tsx::kvClusters`），绑定的 id 才是存进模板里的东西。
 *
 * 前缀带冒号是因为场景目录里的 key 都不含冒号（`party_name` / `net_weight`…），
 * 老模板与别的场景的 key 不会被误认成自定义字段。0045 泛化后 id 全对象唯一，
 * 所以绑定串不需要再加对象前缀。
 */
const ARCHIVED_BINDING = /^cf:(\d+)$/;

/** 给一个字段 id 出绑定串：`customFieldBinding(12)` → `"cf:12"` */
export const customFieldBinding = (fieldId: number): string => `cf:${fieldId}`;

/** 这串绑定是不是自定义字段绑定（不是场景目录里的固定字段） */
export const isCustomFieldBinding = (key: string): boolean => ARCHIVED_BINDING.test(key.trim());

/** 从 `cf:<id>` 里取字段 id；不是自定义字段绑定就回 null（扫模板找引用时要按 id 归堆） */
export function parseCustomFieldId(key: string | undefined): number | null {
  if (!key) return null;
  const m = ARCHIVED_BINDING.exec(key.trim());
  return m ? Number(m[1]) : null;
}

/** 读一次自定义字段绑定的结果，三态分明——「这个场景压根不带字典」与「字段被删了」必须分得开 */
export type CustomFieldRead =
  /** 这份上下文没有提供字段字典（非磅单场景，或打印入口忘了带 `ctx.customFields`） */
  | { state: "off" }
  /** 字典给到了，但那个 id 已经不在里面：站长了这个字段，模板还指着它 */
  | { state: "deleted" }
  /** 字段还在。`text` 是**裸值**（不含单位，见 [`formatCustomFieldBareValue`]），没填过就是空串 */
  | { state: "ok"; field: CustomField; text: string };

/**
 * 按 id 从上下文里的字段字典取一栏的值。
 *
 * 字典（`ctx.customFields`）是出票那一刻现取的一份**合并字典**（农户 + 磅单两类对象的字段定义都在里面，
 * id 全局唯一）。取值按**字段所属对象**分路：`party` 字段读 `ctx.party.custom_fields`，`weigh_order` 字段读
 * `ctx.order.custom_fields`。所以：
 *  · 老模板绑的农户 `cf:<id>` 仍取农户档案值，一字不变（0045 保号，id 不漂移）；
 *  · 新绑的磅单字段取这张磅单自己填的值——磅单挂的是本单，不是档案在某个时刻的样子。
 * 停用字段照旧印得出旧值（停用的意思是「别再填」，不是「别再印」）。
 */
export function readCustomFieldBinding(key: string, ctx: {
  customFields?: CustomField[];
  party?: { custom_fields?: CustomFieldValue[] } | null;
  order?: { custom_fields?: CustomFieldValue[] } | null;
}): CustomFieldRead {
  const m = ARCHIVED_BINDING.exec(key.trim());
  if (!m) return { state: "off" };
  if (ctx.customFields === undefined) return { state: "off" };
  const field = ctx.customFields.find((f) => f.id === Number(m[1]));
  if (!field) return { state: "deleted" };
  const source = field.entity === "weigh_order" ? ctx.order?.custom_fields : ctx.party?.custom_fields;
  const raw = source?.find((v) => v.field_id === field.id)?.value_text;
  return { state: "ok", field, text: formatCustomFieldBareValue(field, raw) };
}
