/**
 * 自定义字段接进小票模板（03 §9.31 × 05 §9.1）的口径自检。
 *
 * 上一份 `check.ts` 管的是对象侧（可见集、必填、格式化）；这一份只管票面这一头，
 * 因为两边最容易分叉的正是同一条判据：
 *  · 票上那一行的**名字**出票时按 id 现取 —— 站长改了字段名，台账跟着换、票也必须跟着换；
 *    若把名字存死在模板里，就出现「CSV 写种植面积、票上写亩数」那种静默分叉。
 *  · 字段**被删了**要整行消失，既不能印 `cf:12` 这种残渣，也不能印「已删除的字段 —」——
 *    那是要递到客户手上的东西。
 *  · 「这台机器的上下文压根不带字段字典」与「字段被删了」必须分得开，两者处置不同。
 *
 * 三条渲染通道（预览 DOM / 静默 PDF / 热敏 ESC/POS）都汇到 `render.tsx::kvClusters`
 * 与 `spec.resolveField`，所以这里断言的就是出纸的那一份，不是在测某个调用点。
 * 热敏那一路单独验：`escpos.ts` 用的是 `getSpec()` 那份静态目录，并不经过编辑器并好字段的规格，
 * 「预览对、纸上错」是这类改动最坏的收场。
 *
 *   npx esbuild scripts/custom-fields/check-receipt.ts --bundle --platform=node --format=cjs `
 *       --jsx=automatic --outfile=.scratch/custom-fields-receipt.cjs; node .scratch/custom-fields-receipt.cjs
 *
 * 需要 `--jsx=automatic`：`render.tsx` 带着 JSX（码图组件），bundle 进来只为取 `kvClusters`
 * 与 `receiptLines` 两个纯函数。它们不碰 DOM、不调 Tauri，node 里可直接跑。
 */
import { kvClusters } from "../../src/components/print/receipt/render";
import { receiptLines } from "../../src/components/print/receipt/escpos";
import { CUSTOM_FIELD_GROUP, CUSTOM_FIELD_SCENARIOS, customFieldDefs, withCustomFields } from "../../src/components/print/receipt/scenarios";
import { staleCustomFieldBindings, unavailableTemplateBindings } from "../../src/components/print/receipt/template-json";
import { primaryBinding, renderContent } from "../../src/components/print/receipt/content";
import { customFieldBinding, parseCustomFieldId } from "../../src/lib/custom-fields";
import { SCENARIOS } from "../../src/components/print/receipt/scenarios";
import type { CustomField, CustomFieldValue } from "../../src/mock/types";
import type { ReceiptContext, ReceiptTemplate } from "../../src/components/print/receipt/types";

let fails = 0;
function ok(name: string, cond: boolean, extra?: unknown) {
  if (cond) console.log(`PASS ${name}`);
  else {
    fails++;
    console.log(`FAIL ${name}`, extra === undefined ? "" : JSON.stringify(extra));
  }
}
const show = (v: unknown) => JSON.stringify(v);

const org: CustomField = { id: 1, entity: "party", label: "所属村集体经济组织", data_type: "select", unit: null, dict_values: ["三桥村"], scope_values: ["farmer"], required: 0, sort_order: 10, is_active: 1, created_by: null, created_at: "2026-12-01T09:00:00+08:00", description: null };
const area: CustomField = { id: 2, entity: "party", label: "种植面积", data_type: "number", unit: "亩", dict_values: [], scope_values: ["farmer"], required: 1, sort_order: 20, is_active: 1, created_by: null, created_at: "2026-12-01T09:00:00+08:00", description: null };
const retired: CustomField = { id: 3, entity: "party", label: "旧版粮号", data_type: "text", unit: null, dict_values: [], scope_values: ["farmer"], required: 0, sort_order: 30, is_active: 0, created_by: null, created_at: "2026-12-01T09:00:00+08:00", description: null };
const DICT: CustomField[] = [area, org, retired]; // 故意乱序，验证按 sort_order 而非 id/写入序

/** 一张最小可用的磅单上下文：只关心 party / customFields 那两样 */
function ctx(withParty: boolean, dict: CustomField[] | undefined, values: CustomFieldValue[]): ReceiptContext {
  const all = SCENARIOS.weigh_order.sampleContext();
  return {
    ...all,
    party: withParty ? { ...all.party!, custom_fields: values } : null,
    customFields: dict,
  };
}
const spec = SCENARIOS.weigh_order;

/* -------------------------------------------------- 绑定串：只认带冒号的 id */

ok("绑定串是 cf:<id>", customFieldBinding(12) === "cf:12", customFieldBinding(12));
ok("解析回 id", parseCustomFieldId("cf:12") === 12);
ok("场景固定字段不被误认成自定义字段", parseCustomFieldId("party_name") === null && parseCustomFieldId("net_weight") === null);
ok("带空格的绑定照样认（{{ cf:12 }}）", parseCustomFieldId(" cf:12 ") === 12);
ok("非数字后缀不当自定义字段", parseCustomFieldId("cf:abc") === null);
ok("0045 泛化后 id 全对象唯一，绑定串不需要对象前缀", !customFieldBinding(7).includes("party"));

/* -------------------------------------------------- 目录并进来长什么样 */

const defs = customFieldDefs(DICT);
ok("字典折成目录条目：三条都在，含已停用的", defs.length === 3, defs.map((d) => d.label));
ok("按 sort_order 排，不按 id 也不按数组序", defs.map((d) => d.key).join() === [org.id, area.id, retired.id].map(customFieldBinding).join(), defs.map((d) => d.key));
ok("自定义字段单独一组", defs.every((d) => d.group === CUSTOM_FIELD_GROUP));
ok("没字典时折出空清单（面板上不多那一组）", customFieldDefs(undefined).length === 0);

const merged = withCustomFields(spec, DICT);
ok("并目录是追加，不动场景原有字段", merged.fields.length === spec.fields.length + 3 && merged.fields[0].key === spec.fields[0].key);
ok("分组末尾多出那一组", merged.groups[merged.groups.length - 1] === CUSTOM_FIELD_GROUP && merged.groups.length === spec.groups.length + 1);
ok("空字典时原样返回同一个对象（不凭空加空组）", withCustomFields(spec, []) === spec && withCustomFields(spec, undefined) === spec);
ok("并出来的那份是新对象，静态规格没被改脏", spec.fields.length < merged.fields.length && !spec.fields.some((f) => f.key === "cf:1") && spec.groups.indexOf(CUSTOM_FIELD_GROUP) === -1);
ok("只有磅单这类带档案上下文的场景在范围内", customFieldsInScopeNow("weigh_order") && !customFieldsInScopeNow("settlement_voucher") && !customFieldsInScopeNow("ledger"));

function customFieldsInScopeNow(id: string): boolean {
  return CUSTOM_FIELD_SCENARIOS.includes(id as never);
}

/* -------------------------------------------------- resolveField：各种取值 */

const R = (key: string, c: ReceiptContext) => spec.resolveField(key, c);

ok("取到值原样给", R("cf:1", ctx(true, DICT, [{ field_id: 1, value_text: "三桥村" }])) === "三桥村", R("cf:1", ctx(true, DICT, [{ field_id: 1, value_text: "三桥村" }])));
// 票面必须给裸值：单位归内容串写（`{{cf:2}} 亩`），与毛重/粮款那些场景字段同一条规矩。
// 上一版把单位烘进值里，站长照习惯再补一次就成了「52 亩 亩」。
ok("数字给裸值，单位不在值里（版式自己写 {{cf:2}} 亩）", R("cf:2", ctx(true, DICT, [{ field_id: 2, value_text: "52" }])) === "52", R("cf:2", ctx(true, DICT, [{ field_id: 2, value_text: "52" }])));
ok("内容串拼出来是「52 亩」而不是「52 亩 亩」", (() => {
  const c = ctx(true, DICT, [{ field_id: 2, value_text: "52" }]);
  return renderContent("{{cf:2}} 亩", primaryBinding("{{cf:2}} 亩"), (k) => String(spec.resolveField(k, c))) === "52 亩";
})());
const bl: CustomField = { ...org, id: 9, label: "是否示范户", data_type: "bool" };
ok("布尔翻成「是」", R("cf:9", ctx(true, [bl], [{ field_id: 9, value_text: "1" }])) === "是");
ok("布尔翻成「否」（不是空、也不是 0）", R("cf:9", ctx(true, [bl], [{ field_id: 9, value_text: "0" }])) === "否");
ok("字段在、这行没填 → 印「—」", R("cf:2", ctx(true, DICT, [])) === "—", R("cf:2", ctx(true, DICT, [])));
ok("档案整个没取到 → 印「—」，不炸", R("cf:2", ctx(false, DICT, [])) === "—");
// 已删除：给空串而不是「—」，让 `content.ts::renderContent` 第 3 条把整串吃掉
ok("字段已删除 → 空串（于是「{{cf:99}} 亩」这种串也不会剩下一个孤零零的亩）", R("cf:99", ctx(true, DICT, [])) === "", show(R("cf:99", ctx(true, DICT, []))));
// 这份上下文不提供字典（其余七种票）：给「—」，与"没填"同形，但界面上根本选不出这种绑定
ok("上下文不带字典 → 「—」，不许把 cf:1 原样印出去", R("cf:1", ctx(true, undefined, [])) === "—");
ok("停用的字段照样取值（停用是别再填，不是别再印）", R("cf:3", ctx(true, DICT, [{ field_id: 3, value_text: "L-88" }])) === "L-88");
ok("非自定义字段走原逻辑：未知键仍是「—」", R("no_such_field", ctx(true, DICT, [])) === "—");
ok("既有场景字段不受影响（回归）", R("party_name", ctx(true, DICT, [])) === "周建国", R("party_name", ctx(true, DICT, [])));

/* -------------------------------------------------- kvClusters：标签与跳行 */

// dict 一律显式传：写成带默认值的可选参数时，调用处传 `undefined` 会被默认值顶掉，
// 那条「没带字典」的用例就永远测不到（第一版就栽在这儿）。
const clustersOf = (fields: string[], dict: CustomField[] | undefined, values: CustomFieldValue[]) =>
  kvClusters(withCustomFields(spec, dict), fields, ctx(true, dict, values));
const rowsOf = (fields: string[], dict: CustomField[] | undefined, values: CustomFieldValue[] = [
  { field_id: 1, value_text: "三桥村" },
  { field_id: 2, value_text: "52" },
]) => clustersOf(fields, dict, values).flatMap((cl) => cl.rows.map((r) => `${r.label}=${r.value}`));

const FILLED = [{ field_id: 1, value_text: "三桥村" }, { field_id: 2, value_text: "52" }];

ok("自定义字段行的标签取自字典、不是原始 key", rowsOf(["cf:1"], DICT).join() === "所属村集体经济组织=三桥村", rowsOf(["cf:1"], DICT));
ok("核心一条：改了字段名，票面那一行跟着换（名字不存死在模板里）",
  rowsOf(["cf:2"], [{ ...area, label: "承包面积" }]).join() === "承包面积=52",
  rowsOf(["cf:2"], [{ ...area, label: "承包面积" }]));
ok("已删除字段的行整个不印（纸上不留 cf:99、也不留占位行）",
  rowsOf(["party_name", "cf:99", "net_weight"], DICT).every((x) => !x.includes("cf:99")),
  rowsOf(["party_name", "cf:99", "net_weight"], DICT));
const noDictRows = rowsOf(["cf:1"], undefined);
ok("上下文没带字典时，自定义字段行也不印（宁可缺一行，不印残渣）", noDictRows.length === 0, noDictRows);
ok("固定字段的行不受影响", rowsOf(["party_name", "net_weight"], DICT).length === 2, rowsOf(["party_name", "net_weight"], DICT));
const grouped = clustersOf(["party_name", "cf:1", "net_weight"], DICT, FILLED);
ok("自定义字段自成一组，不混进售粮人那一组", grouped.map((g) => g.group).join("|") === "售粮人|" + CUSTOM_FIELD_GROUP + "|重量明细", grouped.map((g) => g.group));
ok("内容串里的自定义字段没填时印「—」，与 gross_weight 等既有字段同一行为", (() => {
  const r = kvClusters(withCustomFields(spec, DICT), ["cf:2"], ctx(true, DICT, []), { "cf:2": "{{cf:2}} 亩" }).flatMap((cl) => cl.rows)[0];
  return r.value === "—";
})());
ok("内容串指向已删除字段 → 整串塌成空，不留单位残渣", (() => {
  const c = ctx(true, DICT, [{ field_id: 2, value_text: "52" }]);
  return renderContent("{{cf:99}} 亩", primaryBinding("{{cf:99}} 亩"), (k) => String(spec.resolveField(k, c))) === "";
})());

/* -------------------------------------------------- 编辑器该提示的位置 */

const tplOf = (sections: ReceiptTemplate["sections"]): ReceiptTemplate => ({
  scenario: "weigh_order", paper: "thermal80", name: "t", title: "T", copyNote: "",
  showReprintBadge: false, sections, updatedAt: "",
});
const alive = DICT.map((f) => f.id);

ok("活的自定义字段不算「本机无法识别」（同站导出再导回不该报警）",
  unavailableTemplateBindings(tplOf([{ id: "s1", kind: "kv", fields: ["cf:1", "cf:2"] }]), alive).length === 0,
  unavailableTemplateBindings(tplOf([{ id: "s1", kind: "kv", fields: ["cf:1", "cf:2"] }]), alive));
ok("字典里没有的 id 仍要报出来",
  unavailableTemplateBindings(tplOf([{ id: "s1", kind: "kv", fields: ["cf:77"] }]), alive).join() === "cf:77",
  unavailableTemplateBindings(tplOf([{ id: "s1", kind: "kv", fields: ["cf:77"] }]), alive));
ok("不传字典时退回旧行为（把 cf: 当无法识别），自检脚本那种用法不受影响",
  unavailableTemplateBindings(tplOf([{ id: "s1", kind: "kv", fields: ["cf:1"] }])).join() === "cf:1");

const stale = staleCustomFieldBindings(tplOf([
  { id: "s1", kind: "kv", fields: ["party_name", "cf:1"] },
  { id: "s2", kind: "kv", fields: ["cf:88", "cf:89"] },
  { id: "s3", kind: "grid", rows: [{ cells: [{ label: "面积", content: "{{cf:90}} 亩" }, { label: "空", content: "{{cf:1}}" }] }] },
  { id: "s4", kind: "text", text: "备注：{{cf:91}}" },
]), DICT);
ok("已删除引用按块报，活的（cf:1）不报", stale.map((s) => `${s.sectionId}:${s.ids.join("+")}`).join("|") === "s2:88+89|s3:90|s4:91", stale);
ok("全是活字段时一条都不报", staleCustomFieldBindings(tplOf([{ id: "s1", kind: "kv", fields: ["cf:1", "cf:3"] }]), DICT).length === 0);
ok("已停用的字段不算已删除（is_active=0 仍在字典里）", staleCustomFieldBindings(tplOf([{ id: "s1", kind: "kv", fields: ["cf:3"] }]), DICT).length === 0);

/* -------------------------------------------------- 热敏纸那一路（真正出纸的那条） */

const kvSec = (fields: string[]) => [{ id: "s1", kind: "kv" as const, title: "售粮人", fields }];
const linesOf = (fields: string[], dict: CustomField[] | undefined, values: CustomFieldValue[]) =>
  receiptLines(tplOf(kvSec(fields)), ctx(true, dict, values), { machinePaper: "thermal80" })
    .map((l) => ("label" in l ? `${l.label}=${l.value}` : "text" in l ? l.text : ""))
    .filter((x) => x.includes("cf:") || x.includes("村集体经济") || x.includes("种植面积") || x.includes("承包面积") || x.includes("52") || x.includes("示范户"));

ok("热敏纸上自定义字段那行照样出得来，标签取自字典", linesOf(["cf:1"], DICT, [{ field_id: 1, value_text: "三桥村" }]).some((x) => x === "所属村集体经济组织=三桥村"), linesOf(["cf:1"], DICT, [{ field_id: 1, value_text: "三桥村" }]));
ok("热敏纸也跟着改名（与预览同一条判据，不是只在 DOM 那一侧生效）",
  linesOf(["cf:2"], [{ ...area, label: "承包面积" }], [{ field_id: 2, value_text: "52" }]).some((x) => x === "承包面积=52"),
  linesOf(["cf:2"], [{ ...area, label: "承包面积" }], [{ field_id: 2, value_text: "52" }]));
ok("热敏纸上已删除字段不出行（不印 cf:99、也不印占位）", linesOf(["cf:99"], DICT, []).length === 0, linesOf(["cf:99"], DICT, []));
ok("热敏纸：没带字典时也不出自定义字段行", linesOf(["cf:1"], undefined, [{ field_id: 1, value_text: "x" }]).length === 0, linesOf(["cf:1"], undefined, [{ field_id: 1, value_text: "x" }]));
ok("热敏纸：布尔上纸是「是/否」，不是 1/0",
  linesOf(["cf:9"], [{ ...org, id: 9, label: "示范户", data_type: "bool" }], [{ field_id: 9, value_text: "1" }]).some((x) => x === "示范户=是"),
  linesOf(["cf:9"], [{ ...org, id: 9, label: "示范户", data_type: "bool" }], [{ field_id: 9, value_text: "1" }]));

/* -------------------------------------------------- 磅单自身字段（entity="weigh_order"）分路取值 */

// 一个农户字段 + 一个磅单字段放同一份合并字典里，验证取值按字段 entity 分路、互不串台。
const woTeam: CustomField = { id: 11, entity: "weigh_order", label: "收购班组", data_type: "text", unit: null, dict_values: [], scope_values: [], required: 0, sort_order: 5, is_active: 1, created_by: null, created_at: "2026-12-01T09:00:00+08:00", description: null };
const woUrgent: CustomField = { id: 12, entity: "weigh_order", label: "是否加急", data_type: "bool", unit: null, dict_values: [], scope_values: [], required: 0, sort_order: 6, is_active: 1, created_by: null, created_at: "2026-12-01T09:00:00+08:00", description: null };
const MERGED: CustomField[] = [...DICT, woTeam, woUrgent];

/** 一份带磅单字段值的上下文：party 值与 order 值各自独立给，customFields 用合并字典 */
function ctxBoth(partyValues: CustomFieldValue[], orderValues: CustomFieldValue[]): ReceiptContext {
  const all = SCENARIOS.weigh_order.sampleContext();
  return {
    ...all,
    party: { ...all.party!, custom_fields: partyValues },
    order: { ...all.order!, custom_fields: orderValues },
    customFields: MERGED,
  };
}

ok("磅单字段取 order.custom_fields 的值（不是农户的）", R("cf:11", ctxBoth([], [{ field_id: 11, value_text: "白班" }])) === "白班", R("cf:11", ctxBoth([], [{ field_id: 11, value_text: "白班" }])));
ok("同一份合并字典里：农户字段仍取 party、磅单字段取 order，互不串台",
  (() => {
    const c = ctxBoth([{ field_id: 1, value_text: "三桥村" }], [{ field_id: 11, value_text: "夜班" }]);
    return R("cf:1", c) === "三桥村" && R("cf:11", c) === "夜班";
  })(),
  [R("cf:1", ctxBoth([{ field_id: 1, value_text: "三桥村" }], [{ field_id: 11, value_text: "夜班" }])), R("cf:11", ctxBoth([{ field_id: 1, value_text: "三桥村" }], [{ field_id: 11, value_text: "夜班" }]))]);
ok("磅单字段没填 → 印「—」", R("cf:11", ctxBoth([], [])) === "—", R("cf:11", ctxBoth([], [])));
ok("磅单布尔取 order 值并翻是/否", R("cf:12", ctxBoth([], [{ field_id: 12, value_text: "1" }])) === "是");
ok("磅单字段的 kv 行标签取自字典", (() => {
  const r = kvClusters(withCustomFields(spec, MERGED), ["cf:11"], ctxBoth([], [{ field_id: 11, value_text: "白班" }])).flatMap((cl) => cl.rows)[0];
  return r.label === "收购班组" && r.value === "白班";
})(), kvClusters(withCustomFields(spec, MERGED), ["cf:11"], ctxBoth([], [{ field_id: 11, value_text: "白班" }])).flatMap((cl) => cl.rows));
ok("热敏纸也认磅单字段（同一份纯函数）", (() => {
  const lines = receiptLines(tplOf([{ id: "s1", kind: "kv", fields: ["cf:11"] }]), ctxBoth([], [{ field_id: 11, value_text: "白班" }]), { machinePaper: "thermal80" });
  return lines.some((l) => "label" in l && l.label === "收购班组" && l.value === "白班");
})());

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 条未过`);
process.exit(fails === 0 ? 0 : 1);
