/**
 * 档案自定义字段接进小票模板（03 §9.31 × §9.33）的口径自检。
 *
 * 上一轮 `scripts/party-fields/check.ts` 管的是档案侧（可见集、必填、格式化）；
 * 这一份只管票面这一头，因为两边最容易分叉的正是同一条判据：
 *  · 票上那一行的**名字**出票时按 id 现取 —— 站长改了字段名，台账跟着换、票也必须跟着换；
 *    若把名字存死在模板里，就出现「CSV 写种植面积、票上写亩数」那种分叉。
 *  · 字段**被删了**要整行消失，既不能印 `cf:12` 这种残渣，也不能印「已删除的档案字段 —」——
 *    那是要递到客户手上的东西。
 *  · 「这台机器的上下文压根不带档案字段」与「字段被删了」必须分得开，两者处置不同。
 *
 * 三条渲染通道（预览 DOM / 静默 PDF / 热敏 ESC/POS）都汇到 `render.tsx::kvClusters`
 * 与 `spec.resolveField`，所以这里断言的就是出纸的那一份，不是在测某个调用点。
 *
 *   npx esbuild scripts/party-fields/check-receipt.ts --bundle --platform=node --format=cjs `
 *       --jsx=automatic --outfile=.scratch/party-fields-receipt.cjs; node .scratch/party-fields-receipt.cjs
 *
 * 需要 `--jsx=automatic`：`render.tsx` 带着 JSX（码图组件），bundle 进来只为取 `kvClusters`
 * 这个纯函数。它不碰 DOM、不调 Tauri，node 里可直接跑。
 */
import { kvClusters } from "../../src/components/print/receipt/render";
import { receiptLines } from "../../src/components/print/receipt/escpos";
import { SCENARIOS, partyFieldDefs, partyFieldsInScope, withPartyFields } from "../../src/components/print/receipt/scenarios";
import { staleArchivedBindings, unavailableTemplateBindings } from "../../src/components/print/receipt/template-json";
import { primaryBinding, renderContent } from "../../src/components/print/receipt/content";
import { partyFieldBinding, parsePartyFieldId } from "../../src/lib/party-fields";
import type { PartyField, PartyFieldValue } from "../../src/mock/types";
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

const org: PartyField = { id: 1, label: "所属村集体经济组织", data_type: "select", unit: null, dict_values: ["三桥村集体经济"], party_types: ["farmer"], required: 0, sort_order: 10, is_active: 1 };
const area: PartyField = { id: 2, label: "种植面积", data_type: "number", unit: "亩", dict_values: [], party_types: ["farmer"], required: 1, sort_order: 20, is_active: 1 };
const off: PartyField = { id: 3, label: "旧版粮号", data_type: "text", unit: null, dict_values: [], party_types: ["farmer"], required: 0, sort_order: 30, is_active: 0 };
const DICT: PartyField[] = [area, org, off]; // 故意乱序，验证按 sort_order 而非 id/写入序

/** 一张最小可用的磅单上下文：只关心 party / partyFields 那两样 */
function ctx(withParty: boolean, dict: PartyField[] | undefined, values: PartyFieldValue[]): ReceiptContext {
  const all = SCENARIOS.weigh_order.sampleContext();
  return {
    ...all,
    party: withParty ? { ...all.party!, custom_fields: values } : null,
    partyFields: dict,
  };
}
const spec = SCENARIOS.weigh_order;

/* -------------------------------------------------- 绑定串：只认带冒号的 id */

ok("绑定串是 cf:<id>", partyFieldBinding(12) === "cf:12", partyFieldBinding(12));
ok("解析回 id", parsePartyFieldId("cf:12") === 12);
ok("场景固定字段不被误认成档案字段", parsePartyFieldId("party_name") === null && parsePartyFieldId("net_weight") === null);
ok("带空格的绑定照样认（{{ cf:12 }}）", parsePartyFieldId(" cf:12 ") === 12);
ok("非数字后缀不当档案字段", parsePartyFieldId("cf:abc") === null);

/* -------------------------------------------------- 目录并进来长什么样 */

const defs = partyFieldDefs(DICT);
ok("字典折成目录条目：三条都在，含已停用的", defs.length === 3, defs.map((d) => d.label));
ok("按 sort_order 排，不按 id 也不按数组序", defs.map((d) => d.key).join() === ["cf:1", "cf:2", "cf:3"].join(), defs.map((d) => d.key));
ok("档案字段单独一组", defs.every((d) => d.group === "档案字段"));
ok("没字典时折出空清单（面板上不多那一组）", partyFieldDefs(undefined).length === 0);

const merged = withPartyFields(spec, DICT);
ok("并目录是追加，不动场景原有字段", merged.fields.length === spec.fields.length + 3 && merged.fields[0].key === spec.fields[0].key);
ok("分组末尾多出「档案字段」", merged.groups[merged.groups.length - 1] === "档案字段" && merged.groups.length === spec.groups.length + 1);
ok("空字典时原样返回同一个对象（不凭空加空组）", withPartyFields(spec, []) === spec && withPartyFields(spec, undefined) === spec);
ok("并出来的那份是新对象，静态规格没被改脏", spec.fields.length < merged.fields.length && !spec.fields.some((f) => f.key === "cf:1") && spec.groups.indexOf("档案字段") === -1);
ok("只有磅单这类带档案上下文的场景在范围内", partyFieldsInScope("weigh_order") && !partyFieldsInScope("settlement_voucher") && !partyFieldsInScope("ledger"));

/* -------------------------------------------------- resolveField：五种取值 */

const R = (key: string, c: ReceiptContext) => spec.resolveField(key, c);

ok("取到值原样给", R("cf:1", ctx(true, DICT, [{ field_id: 1, value_text: "三桥村集体经济" }])) === "三桥村集体经济",
  R("cf:1", ctx(true, DICT, [{ field_id: 1, value_text: "三桥村集体经济" }])));
// 票面必须给裸值：单位归版式的内容串写（`{{cf:2}} 亩`），与毛重/粮款那些场景字段同一条规矩。
// 上一版把单位烘进值里，站长照习惯再补一次就成了「52 亩 亩」。
ok("数字给裸值，单位不在值里（版式自己写 {{cf:2}} 亩）", R("cf:2", ctx(true, DICT, [{ field_id: 2, value_text: "52" }])) === "52",
  R("cf:2", ctx(true, DICT, [{ field_id: 2, value_text: "52" }])));
ok("内容串拼出来是「52 亩」而不是「52 亩 亩」", (() => {
  const cellCtx = ctx(true, DICT, [{ field_id: 2, value_text: "52" }]);
  return renderContent("{{cf:2}} 亩", primaryBinding("{{cf:2}} 亩"), (k) => String(SCENARIOS.weigh_order.resolveField(k, cellCtx))) === "52 亩";
})(), renderContent("{{cf:2}} 亩", primaryBinding("{{cf:2}} 亩"), (k) => String(SCENARIOS.weigh_order.resolveField(k, ctx(true, DICT, [{ field_id: 2, value_text: "52" }])))));
const boolF: PartyField = { ...org, id: 9, label: "是否示范户", data_type: "bool" };
ok("布尔翻成「是」", R("cf:9", ctx(true, [boolF], [{ field_id: 9, value_text: "1" }])) === "是");
ok("布尔翻成「否」（不是空、也不是 0）", R("cf:9", ctx(true, [boolF], [{ field_id: 9, value_text: "0" }])) === "否");
ok("字段在、这户没填 → 印「—」", R("cf:2", ctx(true, DICT, [])) === "—", R("cf:2", ctx(true, DICT, [])));
ok("档案整个没取到 → 印「—」，不炸", R("cf:2", ctx(false, DICT, [])) === "—");
// 已删除：给空串而不是「—」，让 `content.ts::renderContent` 第 3 条把整串吃掉
ok("字段已删除 → 空串（于是「{{cf:99}} 亩」这种串也不会剩下一个孤零零的亩）", R("cf:99", ctx(true, DICT, [])) === "", show(R("cf:99", ctx(true, DICT, []))));
// 这份上下文不提供字典（其余七种票）：给「—」，与"没填"同形，但界面上根本选不出这种绑定
ok("上下文不带字典 → 「—」，不许把 cf:1 原样印出去", R("cf:1", ctx(true, undefined, [])) === "—");
ok("停用的字段照样取值（停用是别再填，不是别再印）", R("cf:3", ctx(true, DICT, [{ field_id: 3, value_text: "L-88" }])) === "L-88");
ok("非档案字段走原逻辑：未知键仍是「—」", R("no_such_field", ctx(true, DICT, [])) === "—");
ok("既有场景字段不受影响（回归）", R("party_name", ctx(true, DICT, [])) === "周建国", R("party_name", ctx(true, DICT, [])));

/* -------------------------------------------------- kvClusters：标签与跳行 */

// dict 一律显式传：写成带默认值的可选参数时，调用处传 `undefined` 会被默认值顶掉，
// 那条「没带字典」的用例就永远测不到（第一版就栽在这儿）。
const rowsOf = (fields: string[], dict: PartyField[] | undefined, contents?: Record<string, string>) =>
  kvClusters(withPartyFields(spec, dict), fields, ctx(true, dict, [
    { field_id: 1, value_text: "三桥村集体经济" },
    { field_id: 2, value_text: "52" },
  ]), contents).flatMap((cl) => cl.rows.map((r) => `${r.label}=${r.value}`));
const clustersOf = (fields: string[], dict: PartyField[] | undefined) =>
  kvClusters(withPartyFields(spec, dict), fields, ctx(true, dict, [
    { field_id: 1, value_text: "三桥村集体经济" },
    { field_id: 2, value_text: "52" },
  ]));

ok("档案字段行的标签取自字典、不是原始 key", rowsOf(["cf:1"], DICT).join() === "所属村集体经济组织=三桥村集体经济", rowsOf(["cf:1"], DICT));
ok("核心一条：改了字段名，票面那一行跟着换（名字不存死在模板里）",
  rowsOf(["cf:2"], [{ ...area, label: "承包面积" }]).join() === "承包面积=52",
  rowsOf(["cf:2"], [{ ...area, label: "承包面积" }]));
ok("已删除字段的行整个不印（纸上不留 cf:99、也不留占位行）",
  rowsOf(["party_name", "cf:99", "net_weight"], DICT).every((x) => !x.includes("cf:99")),
  rowsOf(["party_name", "cf:99", "net_weight"], DICT));
const noDictRows = rowsOf(["cf:1"], undefined);
ok("上下文没带字典时，档案字段行也不印（宁可缺一行，不印残渣）", noDictRows.length === 0, noDictRows);
ok("固定字段的行不受影响", rowsOf(["party_name", "net_weight"], DICT).length === 2, rowsOf(["party_name", "net_weight"], DICT));
// 档案字段单独成一组，不会把「售粮人」那一组拆开
const grouped = clustersOf(["party_name", "cf:1", "net_weight"], DICT);
ok("档案字段自成一组，不混进售粮人那一组", grouped.map((g) => g.group).join("|") === "售粮人|档案字段|重量明细", grouped.map((g) => g.group));
// 内容串里套档案绑定：主字段取不到 → 走 `renderContent` 第 3 条原样返回那个值。
// 这里必须是「—」而不是空串，与毛重/皮重那些既有字段完全同一条规矩
// （`weight(null)` 也回 EMPTY）——档案字段不该在票面上享受另一种空值写法。
const tpl = clustersOf(["cf:2"], DICT).flatMap((cl) => cl.rows)[0];
ok("内容串里的档案字段没填时印「—」，与 gross_weight 等既有字段同一行为", (() => {
  const r = kvClusters(withPartyFields(spec, DICT), ["cf:2"], ctx(true, DICT, []), { "cf:2": "{{cf:2}} 亩" }).flatMap((cl) => cl.rows)[0];
  return r.value === "—";
})(), tpl.value);
// 内容串自绑一个已删除字段（格子的常见写法：主字段就是串里那第一个绑定）：
// 取值给空串 → `renderContent` 第 3 条把整串吃掉，纸上不会剩下孤零零的「 亩」
ok("内容串指向已删除字段 → 整串塌成空，不留单位残渣", (() => {
  const cellCtx = ctx(true, DICT, [{ field_id: 2, value_text: "52" }]);
  return renderContent("{{cf:99}} 亩", primaryBinding("{{cf:99}} 亩"), (k) => String(SCENARIOS.weigh_order.resolveField(k, cellCtx))) === "";
})());

/* -------------------------------------------------- 编辑器该提示的位置 */

const mkTemplate = (sections: ReceiptTemplate["sections"]): ReceiptTemplate => ({ ...SCENARIOS.weigh_order.sampleContext() as never, ...{ scenario: "weigh_order", paper: "thermal80", name: "t", title: "T", copyNote: "", showReprintBadge: false, sections, updatedAt: "" } }) as unknown as ReceiptTemplate;
const alive = DICT.map((f) => f.id);

ok("活的档案字段不算「本机无法识别」（同站导出再导回不该报警）",
  unavailableTemplateBindings(mkTemplate([{ id: "s1", kind: "kv", fields: ["cf:1", "cf:2"] }]), alive).length === 0,
  unavailableTemplateBindings(mkTemplate([{ id: "s1", kind: "kv", fields: ["cf:1", "cf:2"] }]), alive));
ok("字典里没有的 id 仍要报出来",
  unavailableTemplateBindings(mkTemplate([{ id: "s1", kind: "kv", fields: ["cf:77"] }]), alive).join() === "cf:77",
  unavailableTemplateBindings(mkTemplate([{ id: "s1", kind: "kv", fields: ["cf:77"] }]), alive));
ok("不传字典时退回旧行为（把 cf: 当无法识别），自检脚本那种用法不受影响",
  unavailableTemplateBindings(mkTemplate([{ id: "s1", kind: "kv", fields: ["cf:1"] }])).join() === "cf:1");

const stale = staleArchivedBindings(mkTemplate([
  { id: "s1", kind: "kv", fields: ["party_name", "cf:1"] },
  { id: "s2", kind: "kv", fields: ["cf:88", "cf:89"] },
  { id: "s3", kind: "grid", rows: [{ cells: [{ label: "面积", content: "{{cf:90}} 亩" }, { label: "空", content: "{{cf:1}}" }] }] },
  { id: "s4", kind: "text", text: "备注：{{cf:91}}" },
]), DICT);
ok("已删除引用按块报，活的（cf:1 / cf:88 之外的）不报", stale.map((s) => `${s.sectionId}:${s.ids.join("+")}`).join("|") === "s2:88+89|s3:90|s4:91", stale);
ok("全是活字段时一条都不报", staleArchivedBindings(mkTemplate([{ id: "s1", kind: "kv", fields: ["cf:1", "cf:3"] }]), DICT).length === 0);
ok("已停用的字段不算已删除（is_active=0 仍在字典里）", staleArchivedBindings(mkTemplate([{ id: "s1", kind: "kv", fields: ["cf:3"] }]), DICT).length === 0);

/* -------------------------------------------------- 热敏纸那一路（真正出纸的那条） */

// 静默直打走的是 `receiptLines`，它自己拿 `getSpec()`（静态目录）而非编辑器并好的那份，
// 所以档案字段能不能上纸，必须在这一路单独验一次——预览对、热敏错，是这类改动最坏的收场。
const tplOf = (sections: ReceiptTemplate["sections"]): ReceiptTemplate => ({
  scenario: "weigh_order", paper: "thermal80", name: "t", title: "T", copyNote: "",
  showReprintBadge: false, sections, updatedAt: "",
});
const kvSec = (fields: string[]) => [{ id: "s1", kind: "kv" as const, title: "售粮人", fields }];
const linesOf = (fields: string[], dict: PartyField[] | undefined, values: PartyFieldValue[]) =>
  receiptLines(tplOf(kvSec(fields)), ctx(true, dict, values), { machinePaper: "thermal80" })
    .map((l) => ("label" in l ? `${l.label}=${l.value}` : "text" in l ? l.text : ""))
    .filter((x) => x.includes("cf:") || x.includes("村集体经济") || x.includes("种植面积") || x.includes("承包面积") || x.includes("52") || x.includes("示范户"));

ok("热敏纸上档案字段那行照样出得来，标签取自字典", linesOf(["cf:1"], DICT, [{ field_id: 1, value_text: "三桥村集体经济" }]).some((x) => x === "所属村集体经济组织=三桥村集体经济"),
  linesOf(["cf:1"], DICT, [{ field_id: 1, value_text: "三桥村集体经济" }]));
ok("热敏纸也跟着改名（与预览同一条判据，不是只在 DOM 那一侧生效）",
  linesOf(["cf:2"], [{ ...area, label: "承包面积" }], [{ field_id: 2, value_text: "52" }]).some((x) => x === "承包面积=52"),
  linesOf(["cf:2"], [{ ...area, label: "承包面积" }], [{ field_id: 2, value_text: "52" }]));
ok("热敏纸上已删除字段不出行（不印 cf:99、也不印占位）",
  linesOf(["cf:99"], DICT, []).length === 0, linesOf(["cf:99"], DICT, []));
ok("热敏纸：没带字典时也不出档案字段行",
  linesOf(["cf:1"], undefined, [{ field_id: 1, value_text: "x" }]).length === 0,
  linesOf(["cf:1"], undefined, [{ field_id: 1, value_text: "x" }]));
ok("热敏纸：布尔上纸是「是/否」，不是 1/0",
  linesOf(["cf:9"], [{ ...org, id: 9, label: "示范户", data_type: "bool" }], [{ field_id: 9, value_text: "1" }]).some((x) => x === "示范户=是"),
  linesOf(["cf:9"], [{ ...org, id: 9, label: "示范户", data_type: "bool" }], [{ field_id: 9, value_text: "1" }]));

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 条未过`);
process.exit(fails === 0 ? 0 : 1);
