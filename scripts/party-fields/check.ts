/**
 * 档案自定义字段（03 §9.31 / §9.32）的口径自检。
 *
 * 为什么单跑这一份：这条链路的**真库**行为由 `src-tauri/tests/masters_contract.rs` 钉着，
 * 但 mock（浏览器预览）与前端格式化是另外两份实现，最容易在「可见集语义」「布尔怎么显示」
 * 「单位进不进 CSV 单元格」这三处与后端分叉。分叉的后果不是报错，而是演示模式看着对、
 * 装到桌面端那一格根本不是这么回事——正是 `mock_coverage_contract` 一路在防的那类问题。
 *
 *   npx esbuild scripts/party-fields/check.ts --bundle --platform=node --format=cjs `
 *       --outfile=.scratch/party-fields.cjs; node .scratch/party-fields.cjs
 *
 * 只 import 纯模块（`lib/party-fields` 与 `mock/masters`），两边都不碰 React / Tauri / DOM，
 * 因此不需要 stub。若哪天 `mock/masters.ts` 被拖进了带 React 的依赖，esbuild 会在这里先炸，
 * 那也是一条有用的信号。
 *
 * 字段都挂在互不相同的身份上，避免一条「必填」把后面所有断言一起带倒。
 */
import {
  commitPartyFieldValues,
  partyFields,
  partyFieldValues,
  planPartyFieldValues,
  valuesOfParty,
  visiblePartyFields,
} from "../../src/mock/masters";
import {
  displayablePartyFields,
  formatPartyFieldValue,
  formatPartyFieldBareValue,
  partyFieldCsvHeader,
  partyFieldDisplay,
  visiblePartyFields as libVisible,
} from "../../src/lib/party-fields";
import type { PartyField, PartyFieldValue, PartyType } from "../../src/mock/types";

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
/** 造一条字段定义并推进那张堆，默认独占一个身份，互不干扰 */
function seedField(patch: Partial<PartyField> & { label: string; scope: PartyType }): PartyField {
  const f: PartyField = {
    id: ++seq,
    data_type: "text",
    unit: null,
    dict_values: [],
    party_types: [patch.scope],
    required: 0,
    sort_order: seq * 10,
    is_active: 1,
    created_by: null,
    description: null,
    ...patch,
  };
  partyFields.push(f);
  return f;
}
const cf = (field_id: number, value_text: string): PartyFieldValue => ({ field_id, value_text });
/** 按某身份提交一格并立刻落堆，返回报错文本（空串＝通过） */
function submit(partyId: number, scope: PartyType, ...vals: PartyFieldValue[]): string {
  const err = grabErr(() => commitPartyFieldValues(partyId, scope, planPartyFieldValues(scope, vals)));
  return err;
}

/* -------------------------------------------------- 可见集：判据只该有一份 */

const org = seedField({ label: "所属村集体经济组织", data_type: "select", dict_values: ["三桥村", "石桥村"], scope: "farmer", sort_order: 10 });
const area = seedField({ label: "种植面积", data_type: "number", unit: "亩", scope: "farmer", sort_order: 20 });
const corp = seedField({ label: "企业补充说明", scope: "company" });
const retired = seedField({ label: "已废字段", scope: "farmer", is_active: 0 });

ok(
  "可见集按 sort_order 排、不按 id",
  visiblePartyFields("farmer").map((f) => f.id).join() === [org.id, area.id].join(),
  visiblePartyFields("farmer").map((f) => f.id),
);
ok("停用的字段不进可见集", !visiblePartyFields("farmer").some((f) => f.id === retired.id));
ok("别的身份的字段不进可见集", !visiblePartyFields("farmer").some((f) => f.id === corp.id));
ok(
  "mock 与 lib 那份是同一判据（同输入同输出）",
  visiblePartyFields("farmer").map((f) => f.id).join() === libVisible(partyFields, "farmer").map((f) => f.id).join(),
);
ok("身份为空时什么都不渲", libVisible(partyFields, null).length === 0);

/* -------------------------------------------------- 值：集内清空、集外不动 */

const P = 1001;
ok("首次两格都落堆", submit(P, "farmer", cf(org.id, "三桥村"), cf(area.id, "50")) === "" && valuesOfParty(P).length === 2, valuesOfParty(P));

submit(P, "farmer", cf(org.id, "三桥村"), cf(area.id, ""));
ok("可见格交空串＝清空那一行", !valuesOfParty(P).some((v) => v.field_id === area.id), valuesOfParty(P));
ok("另一格不受影响", valuesOfParty(P).find((v) => v.field_id === org.id)?.value_text === "三桥村");

// 集外一律不动：先塞一行「企业身份时期」的值与一行「停用字段」的值，再按农户保存
partyFieldValues.push({ party_id: P, field_id: corp.id, value_text: "老数据" });
partyFieldValues.push({ party_id: P, field_id: retired.id, value_text: "停用前的值" });
submit(P, "farmer", cf(org.id, "石桥村"));
ok("别的身份时期的值不被清掉", valuesOfParty(P).some((v) => v.field_id === corp.id && v.value_text === "老数据"), valuesOfParty(P));
ok("已停用字段的值不被清掉（停用只挡表单、绝不动历史）", valuesOfParty(P).some((v) => v.field_id === retired.id), valuesOfParty(P));

/* -------------------------------------------------- 必填与形状 */

const req = seedField({ label: "村组编号", required: 1, scope: "broker" });
ok("必填字段没出现在提交集里也拦得住", grabErr(() => planPartyFieldValues("broker", [])).includes("必填"), grabErr(() => planPartyFieldValues("broker", [])));
ok("必填填上就放行", submit(2002, "broker", cf(req.id, "07")) === "");

const num = seedField({ label: "亩产", data_type: "number", unit: "公斤", scope: "large_grower" });
const numErr = submit(3003, "large_grower", cf(num.id, "八十"));
ok("数字格报人话并把单位带上", numErr.includes("要填数字") && numErr.includes("公斤"), numErr);

const dt = seedField({ label: "入社年份", data_type: "date", scope: "cooperative" });
ok("斜杠写法被拒（只认 YYYY-MM-DD）", submit(4004, "cooperative", cf(dt.id, "2026/05/01")) !== "");
ok("横杠写法通过", submit(4004, "cooperative", cf(dt.id, "2026-05-01")) === "");

const bl = seedField({ label: "是否脱贫户", data_type: "bool", scope: "company" });
ok("布尔只认 1/0", submit(5005, "company", cf(bl.id, "yes")) !== "");
ok("布尔交空串＝清空，不算越界", submit(5005, "company", cf(bl.id, "")) === "");

// select 不是枚举锁：候选之外的值要写得进去（历史值不能因为删了候选就存不了）
ok("下拉候选不挡候选外的值", submit(P, "farmer", cf(org.id, "别的村")) === "");

/* -------------------------------------------------- 展示与导出格式 */

const yes = seedField({ label: "是否示范户", data_type: "bool", scope: "broker" });
ok("布尔屏显翻成「是」", formatPartyFieldValue(yes, "1") === "是", formatPartyFieldValue(yes, "1"));
ok("布尔屏显翻成「否」", formatPartyFieldValue(yes, "0") === "否");
ok("空值回空串（由调用方决定显示 — 还是留白）", formatPartyFieldValue(yes, "") === "" && formatPartyFieldValue(yes, null) === "");
ok("数字屏显带单位", formatPartyFieldValue(area, "50") === "50 亩", formatPartyFieldValue(area, "50"));
ok("CSV 单元格是裸值，单位不进列", formatPartyFieldBareValue(area, "50") === "50", formatPartyFieldBareValue(area, "50"));
ok("CSV 表头带单位", partyFieldCsvHeader(area) === "种植面积(亩)", partyFieldCsvHeader(area));
ok("CSV 表头：非数字类型不拼单位", partyFieldCsvHeader(org) === "所属村集体经济组织");
ok("CSV 里布尔仍写「是」而不是 1", formatPartyFieldBareValue(yes, "1") === "是");

/* -------------------------------------------------- 详情页该列哪些格 */

const vals = [cf(org.id, "三桥村"), cf(retired.id, "停用前的值"), cf(corp.id, "老数据")];
const shown = displayablePartyFields(partyFields, vals).map((f) => f.id);
ok(
  "填过值的格都列得出，含已停用与别身份的（数据不能凭空消失）",
  [corp.id, retired.id, org.id].every((id) => shown.includes(id)),
  shown,
);
ok("没填值的字段不占一行", !shown.includes(area.id) && !shown.includes(req.id), shown);
ok("partyFieldDisplay 把值一并格式化好", partyFieldDisplay(partyFields, vals).some((x) => x.field.id === org.id && x.text === "三桥村"));

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 条未过`);
process.exit(fails === 0 ? 0 : 1);
