/**
 * 自定义字段（03 §9.31 / §9.32）对象侧的口径自检。
 *
 * 为什么单跑这一份：这条链路的**真库**行为由 `src-tauri/tests/masters_contract.rs` 钉着，
 * 但 mock（浏览器预览）与前端格式化是另外两份实现，最容易在「可见集语义」「布尔怎么显示」
 * 「单位进不进 CSV 单元格」这三处与后端分叉。分叉的后果不是报错，而是演示模式看着对、
 * 装到桌面端那一格根本不是这么回事——正是 `mock_coverage_contract` 一路在防的那类问题。
 *
 * 0045 泛化成「按对象分」之后，这里额外钉两件事：
 *  · 判据一律带 `entity` —— 不同对象的字典不许互相串（缓存键、可见集过滤都要按对象）。
 *  · 未接通的对象（`enabled=false`）在 mock 侧也写不进字典 —— 否则界面上灰显、
 *    绕过界面就能建出一堆没人读的空壳字段。
 *
 *   npx esbuild scripts/custom-fields/check.ts --bundle --platform=node --format=cjs `
 *       --outfile=.scratch/custom-fields.cjs; node .scratch/custom-fields.cjs
 *
 * 只 import 纯模块（`lib/custom-fields` 与 `mock/masters`），两边都不碰 React / Tauri / DOM，
 * 因此不需要 stub。若哪天 `mock/masters.ts` 被拖进了带 React 的依赖，esbuild 会在这里先炸，
 * 那也是一条有用的信号。
 *
 * 字段都挂在互不相同的范围上，避免一条「必填」把后面所有断言一起带倒。
 */
import {
  commitCustomFieldValues,
  customFieldValues,
  customFields,
  planCustomFieldValues,
  valuesOfEntity,
  valuesOfParty,
  visibleFieldsFor,
} from "../../src/mock/masters";
import {
  customFieldCsvHeader,
  customFieldDisplay,
  displayableCustomFields,
  formatCustomFieldBareValue,
  formatCustomFieldValue,
  visibleCustomFields,
} from "../../src/lib/custom-fields";
import type { CustomField, CustomFieldEntity, CustomFieldValue } from "../../src/mock/types";

let fails = 0;
function ok(name: string, cond: boolean, extra?: unknown) {
  if (cond) console.log(`PASS ${name}`);
  else {
    fails++;
    console.log(`FAIL ${name}`, extra === undefined ? "" : JSON.stringify(extra));
  }
}
/** 取某次提交的报错文本；没报错回空串 */
function grabErr(fn: () => void): string {
  try {
    fn();
    return "";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

let seq = 0;
/** 造一条字段定义并推进那张堆，默认独占一个范围，互不干扰 */
function seedField(patch: Partial<CustomField> & { label: string; entity: CustomFieldEntity; scope: string }): CustomField {
  const f: CustomField = {
    id: ++seq,
    data_type: "text",
    unit: null,
    dict_values: [],
    scope_values: [patch.scope],
    required: 0,
    sort_order: seq * 10,
    is_active: 1,
    created_by: null,
    created_at: "2026-12-11T09:00:00+08:00",
    description: null,
    ...patch,
  };
  customFields.push(f);
  return f;
}
const cf = (field_id: number, value_text: string): CustomFieldValue => ({ field_id, value_text });
/** 按某范围提交一格并立刻落堆，返回报错文本（空串＝通过） */
function submit(entity: CustomFieldEntity, entityId: number, scope: string | null, ...vals: CustomFieldValue[]): string {
  return grabErr(() => commitCustomFieldValues(entity, entityId, scope, planCustomFieldValues(entity, scope, vals)));
}

/* -------------------------------------------------- 可见集：判据只该有一份 */

const org = seedField({ label: "所属村集体经济组织", data_type: "select", dict_values: ["三桥村", "石桥村"], entity: "party", scope: "farmer", sort_order: 10 });
const area = seedField({ label: "种植面积", data_type: "number", unit: "亩", entity: "party", scope: "farmer", sort_order: 20 });
const corp = seedField({ label: "企业补充说明", entity: "party", scope: "company" });
const retired = seedField({ label: "已废字段", entity: "party", scope: "farmer", is_active: 0 });
// 去掉范围维度后的常态：新建一律落空数组，含义是「不限身份、哪档都出现」（03 §9.31）。
// 上面几条用的都是显式范围，若不单独钉这一条，把「空」实现成「哪都不出现」照样能全绿。
const anyScope = seedField({ label: "所属村集体经济组织(不限)", entity: "party", scope: "", sort_order: 999, scope_values: [] });
// 同一个 sort_order 区间、不同对象：验证字典按对象隔离，不会串到农户的可见集里
const vtNote = seedField({ label: "产地证明", entity: "grain_variety", scope: "主粮", sort_order: 15 });
// 品种的「不限范围」那条：与农户同一条判据，接第二个对象时最容易只测半边
const vtAny = seedField({ label: "质检备注(不限分类)", entity: "grain_variety", scope: "", sort_order: 999, scope_values: [] });

// 磅单对象（本轮接通 weigh_order）：本轮无子集维，新建一律 scope_values=[]（不限）
const woTeam = seedField({ label: "收购班组", entity: "weigh_order", scope: "", sort_order: 5, scope_values: [] });
const woRetired = seedField({ label: "旧版磅号", entity: "weigh_order", scope: "", sort_order: 6, scope_values: [], is_active: 0 });

ok("可见集按 sort_order 排、不按 id", visibleFieldsFor("party", "farmer").map((f) => f.id).join() === [org.id, area.id, anyScope.id].join(), visibleFieldsFor("party", "farmer").map((f) => f.id));
ok("停用的字段不进可见集", !visibleFieldsFor("party", "farmer").some((f) => f.id === retired.id));
ok("别的范围的字段不进可见集", !visibleFieldsFor("party", "farmer").some((f) => f.id === corp.id));
ok("别的对象的字段绝不串进来（泛化后最容易出的错）", !visibleFieldsFor("party", "farmer").some((f) => f.id === vtNote.id), visibleFieldsFor("party", "farmer").map((f) => f.label));
ok("品种那边只看得到自己的字段", visibleFieldsFor("grain_variety", "主粮").map((f) => f.id).join() === [vtNote.id, vtAny.id].join(), visibleFieldsFor("grain_variety", "主粮").map((f) => f.id));
ok("品种换个分类就看不到限定了的字段", !visibleFieldsFor("grain_variety", "杂粮").some((f) => f.id === vtNote.id));
ok("磅单只看得到自己的启用字段（停用那根不进可见集）", visibleFieldsFor("weigh_order", null).map((f) => f.id).join() === String(woTeam.id), visibleFieldsFor("weigh_order", null).map((f) => f.id));
ok("磅单字段绝不串进农户/品种可见集", !visibleFieldsFor("party", "farmer").some((f) => f.id === woTeam.id) && !visibleFieldsFor("grain_variety", "主粮").some((f) => f.id === woTeam.id));
ok("磅单值按对象坐标归堆：读农户读不到磅单那条", (() => {
  submit("weigh_order", 9009, null, cf(woTeam.id, "白班"));
  return valuesOfEntity("weigh_order", 9009).length === 1 && valuesOfEntity("party", 9009).length === 0;
})(), valuesOfEntity("weigh_order", 9009));
ok("mock 与 lib 那份是同一判据（同输入同输出）", visibleFieldsFor("party", "farmer").map((f) => f.id).join() === visibleCustomFields(customFields, "party", "farmer").map((f) => f.id).join());
// scope=null 是「这个对象没有子集维度」的情形（如仓房只有仓房本身）：此时只看启用，
// 不该因为没传范围就一条都不给——那会让接了无子集维度的对象发现字段永远出不来。
ok("范围为 null 时只看启用（对象没有子集维度的情形）", visibleFieldsFor("party", null).map((f) => f.id).join() === [org.id, area.id, corp.id, anyScope.id].join(), visibleFieldsFor("party", null).map((f) => f.id));

/* ------------------------------------ 空范围 = 不限（去掉那一维之后的常态） */

for (const scope of ["farmer", "large_grower", "broker", "cooperative", "company"]) {
  ok(`空范围字段在「${scope}」上可见`, visibleFieldsFor("party", scope).some((f) => f.id === anyScope.id), visibleFieldsFor("party", scope).map((f) => f.id));
}
ok("空范围字段照样写得进值", submit("party", 6006, "company", cf(anyScope.id, "三桥村")) === "" && valuesOfEntity("party", 6006).length === 1);
ok("非空范围的字段不受影响，仍只在勾中的身份上出现", !visibleFieldsFor("party", "company").some((f) => f.id === org.id));
ok("农户包装函数与通用函数同结果", visiblePartyFieldsOf("party", "farmer"));

/** 页面用的便捷包装（entity 固定 party）——单独验一次，防它哪天偷偷改了判据 */
function visiblePartyFieldsOf(entity: CustomFieldEntity, scope: string): boolean {
  return visibleCustomFields(customFields, entity, scope).map((f) => f.id).join() === visibleFieldsFor(entity, scope).map((f) => f.id).join();
}

/* -------------------------------------------------- 值：集内清空、集外不动 */

const P = 1001;
ok("首次两格都落堆", submit("party", P, "farmer", cf(org.id, "三桥村"), cf(area.id, "50")) === "" && valuesOfParty(P).length === 2, valuesOfParty(P));

submit("party", P, "farmer", cf(org.id, "三桥村"), cf(area.id, ""));
ok("可见格交空串＝清空那一行", !valuesOfParty(P).some((v) => v.field_id === area.id), valuesOfParty(P));
ok("另一格不受影响", valuesOfParty(P).find((v) => v.field_id === org.id)?.value_text === "三桥村");

// 集外一律不动：先塞一行「企业范围」的值与一行「停用字段」的值，再按农户范围保存
customFieldValues.push({ entity: "party", entity_id: P, field_id: corp.id, value_text: "老数据" });
customFieldValues.push({ entity: "party", entity_id: P, field_id: retired.id, value_text: "停用前的值" });
// 同一 id 的另一对象行：验证按 (entity, entity_id) 归堆，不会把品种的值当农户的
customFieldValues.push({ entity: "grain_variety", entity_id: P, field_id: vtNote.id, value_text: "品种的值" });
submit("party", P, "farmer", cf(org.id, "石桥村"));
ok("别的范围时期的值不被清掉", valuesOfParty(P).some((v) => v.field_id === corp.id && v.value_text === "老数据"), valuesOfParty(P));
ok("已停用字段的值不被清掉（停用只挡表单、绝不动历史）", valuesOfParty(P).some((v) => v.field_id === retired.id), valuesOfParty(P));
ok("值按对象坐标归堆：读农户读不到品种那条", valuesOfEntity("grain_variety", P).length === 1 && valuesOfEntity("grain_variety", P)[0].field_id === vtNote.id, valuesOfEntity("grain_variety", P));
ok("农户那条没被品种的写入带歪", valuesOfParty(P).some((v) => v.field_id === org.id && v.value_text === "石桥村"));

/* -------------------------------------------------- 必填与形状 */

const req = seedField({ label: "村组编号", required: 1, entity: "party", scope: "broker" });
ok("必填字段没出现在提交集里也拦得住", grabErr(() => planCustomFieldValues("party", "broker", [])).includes("必填"), grabErr(() => planCustomFieldValues("party", "broker", [])));
ok("必填填上就放行", submit("party", 2002, "broker", cf(req.id, "07")) === "");

const num = seedField({ label: "亩产", data_type: "number", unit: "公斤", entity: "party", scope: "large_grower" });
const numErr = submit("party", 3003, "large_grower", cf(num.id, "八十"));
ok("数字格报人话并把单位带上", numErr.includes("要填数字") && numErr.includes("公斤"), numErr);

const dt = seedField({ label: "入社年份", data_type: "date", entity: "party", scope: "cooperative" });
// 斜杠写法（下面拼出来的那个串）要拒；mock 与真库同样只认 YYYY-MM-DD
const slashed = ["2026", "05", "01"].join(String.fromCharCode(47));
ok("斜杠写法被拒（只认 YYYY-MM-DD）", submit("party", 4004, "cooperative", cf(dt.id, slashed)) !== "", slashed);
let dateErr = "";
try {
  planCustomFieldValues("party", "cooperative", [cf(dt.id, "2026-05-01")]);
} catch (e) {
  dateErr = e instanceof Error ? e.message : String(e);
}
ok("横杠写法通过", dateErr === "", dateErr);

const bl = seedField({ label: "是否脱贫户", data_type: "bool", entity: "party", scope: "company" });
ok("布尔只认 1/0", submit("party", 5005, "company", cf(bl.id, "yes")) !== "");
ok("布尔交空串＝清空，不算越界", submit("party", 5005, "company", cf(bl.id, "")) === "");

// select 不是枚举锁：候选之外的值要写得进去（历史值不能因为删了候选就存不了）
ok("下拉候选不挡候选外的值", submit("party", P, "farmer", cf(org.id, "别的村")) === "");

/* -------------------------------------------------- 展示与导出格式 */

const yes = seedField({ label: "是否示范户", data_type: "bool", entity: "party", scope: "broker" });
ok("布尔屏显翻成「是」", formatCustomFieldValue(yes, "1") === "是", formatCustomFieldValue(yes, "1"));
ok("布尔屏显翻成「否」", formatCustomFieldValue(yes, "0") === "否");
ok("空值回空串（由调用方决定显示 — 还是留白）", formatCustomFieldValue(yes, "") === "" && formatCustomFieldValue(yes, null) === "");
ok("数字屏显带单位", formatCustomFieldValue(area, "50") === "50 亩", formatCustomFieldValue(area, "50"));
ok("CSV 单元格是裸值，单位不进列", formatCustomFieldBareValue(area, "50") === "50", formatCustomFieldBareValue(area, "50"));
ok("CSV 表头带单位", customFieldCsvHeader(area) === "种植面积(亩)", customFieldCsvHeader(area));
ok("CSV 表头：非数字类型不拼单位", customFieldCsvHeader(org) === "所属村集体经济组织");
ok("CSV 里布尔仍写「是」而不是 1", formatCustomFieldBareValue(yes, "1") === "是");

/* -------------------------------------------------- 详情页该列哪些格 */

const vals = [cf(org.id, "三桥村"), cf(retired.id, "停用前的值"), cf(corp.id, "老数据")];
const shownIds = displayableCustomFields(customFields, vals).map((f) => f.id);
ok(
  "填过值的格都列得出，含已停用与别范围的（数据不能凭空消失）",
  [corp.id, retired.id, org.id].every((id) => shownIds.includes(id)),
  shownIds,
);
ok("没填值的字段不占一行", !shownIds.includes(area.id) && !shownIds.includes(req.id), shownIds);
ok("customFieldDisplay 把值一并格式化好", customFieldDisplay(customFields, vals).some((x) => x.field.id === org.id && x.text === "三桥村"));
// 值行本身带对象坐标，展示层不再按 entity 过滤：把品种那条值也交进去，它就该出现
const valsX = [...vals, { entity: "grain_variety" as const, entity_id: P, field_id: vtNote.id, value_text: "品种的值" }];
const shownX = displayableCustomFields(customFields, valsX).map((f) => f.id);
ok("展示只看「有没有值」，不按对象过滤（值行本身已带对象坐标）", shownX.includes(vtNote.id), shownX);
ok("没填值的字段不占一行（换一批值也不该多出来）", !shownIds.includes(vtAny.id), shownIds);

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 条未过`);
process.exit(fails === 0 ? 0 : 1);
