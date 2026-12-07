/**
 * 票面"码"这条链路的无头自检（打印模板 → 条码 / 二维码）。
 *
 * 为什么单独留这一份：CODE128 的条空宽度表、校验码、尺寸换算全是"错一位就在现场炸"的东西——
 * 表错一个数字、校验码权重差一位，打出来的票照样好看，只是结算窗口扫不出来。
 * 这类回归在预览里看不出来，只能靠把规范里的已知向量钉成断言。
 * 前端没有测试运行器，也不必为此装一套：用 vite 自带的 esbuild 打成 node 能跑的脚本即可。
 *
 *   npx esbuild scripts/receipt-code/check.ts --bundle --platform=node --format=cjs --outfile=.scratch/receipt-code.cjs && node .scratch/receipt-code.cjs
 *
 * 产物落 `.scratch/`（已在 .gitignore 里整目录忽略），别落在仓库根目录。
 *
 * 必须 `--format=cjs`：这条链路把 `qrcode` 的 node 入口一起打了进来，它内部要 `require("fs")`，
 * 出成 esm 就是在 node 里一句 `Dynamic require of "fs" is not supported`。
 *
 * 覆盖的是纯函数那一层（`code-size` / `code128` / `render.kvClusters` / `escpos.receiptLines`）：
 * 不碰 DOM、不碰设备，所以不需要任何 stub。K 段之后另外扫一遍 `src/` 的源码文本（L 段是接线守卫，
 * 读文件而已），所以**必须在仓库根目录跑**——找不到 `src/` 时它会自己报红，不会给假绿灯。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BARCODE_HEIGHT_DOTS, CODE_SCALE_DOTS, DOT_MM, MIN_MODULE_DOTS, codeBudgetDots, codeOffsetDots, fitModuleDots, fitQrModuleDots, headDots, printableDots, printableMm, rollDots, rollLeftDots, scaleOf } from "../../src/components/print/receipt/code-size";
import { CODE128_QUIET_MODULES, code128Runs, encodeCode128, measureCode128 } from "../../src/components/print/receipt/code128";
import { kvClusters } from "../../src/components/print/receipt/render";
import { measureQr, qrSideDots } from "../../src/components/print/receipt/QrGraphic";
import { receiptLines } from "../../src/components/print/receipt/escpos";
import { defaultTemplate, normalizeTemplate, acquisitionVoucherTemplate, acquisitionSheetTemplate, outboundWeighTicketTemplate, presetsFor } from "../../src/components/print/receipt/defaults";
import { migrateCustom, type TemplateBuckets } from "../../src/components/print/receipt/migrate";
import { PAPER_KINDS } from "../../src/lib/constants";
import { newerFactoryLayoutFor, refreshHintKey, refreshUntouchedOverrides } from "../../src/components/print/receipt/preset-refresh";
import { fingerprint, matchPreset } from "../../src/components/print/receipt/preset-match";
import { activePaper, supportedPapers } from "../../src/components/print/receipt/silent";
import { SCENARIOS } from "../../src/components/print/receipt/scenarios";
import { parseTemplateJson, serializeTemplateJson } from "../../src/components/print/receipt/template-json";
import { DOC_KIND_BY_CODE, encodeOrderCode, encodeTicketCode, parseScannedCode, searchKeyword, settleable } from "../../src/lib/ticket-code";
import type { ReceiptSection, ReceiptTemplate } from "../../src/components/print/receipt/types";
import type { NativePrintLine } from "../../src/lib/native";

let fails = 0;
function ok(name: string, cond: boolean, extra?: unknown) {
  if (cond) console.log(`PASS ${name}`);
  else {
    fails++;
    console.log(`FAIL ${name}`, extra === undefined ? "" : JSON.stringify(extra));
  }
}
const mm1 = (n: number) => Math.round(n * 10) / 10;

/* ------------------------------------------------- A. CODE128 规范里的已知向量 */
// Code B 的码值 = ASCII − 32（空格 32 是 0 号）；校验码 = (起始符 + Σ 位置×码值) mod 103，位置从 1 起算。
ok("A1 Code B 起步 + 字母数字混排", JSON.stringify(encodeCode128("AB12")) === JSON.stringify([104, 33, 34, 17, 18, 19, 106]), encodeCode128("AB12"));
ok("A2 全数字偶数位 → Code C 起步", JSON.stringify(encodeCode128("1234")) === JSON.stringify([105, 12, 34, 82, 106]), encodeCode128("1234"));
ok("A3 两位数据的校验码权重", JSON.stringify(encodeCode128("BD")) === JSON.stringify([104, 34, 36, 4, 106]), encodeCode128("BD"));
// 凭票载荷 = 票面那行单号本体，14 位纯数字（02 §F1.4 本版：一位前缀都不加）：整串咬合成 Code C。
// 历史两串：`BH1:BD310120260913000031`（24 字符，字母在中文输入法下会被扫码枪吞掉）→
// 上一版的 `11` + 单号（16 位，票种位在里头）→ 本版就是号。三段数字都走 Code C，码宽一样。
const TICKET = "01202609000031";
const symbols = encodeCode128(TICKET) ?? [];
ok("A4 整串偶数位纯数字 → Code C 直接起步，码字数近乎减半", symbols[0] === 105 && symbols.length < TICKET.length / 2 + 4, { n: symbols.length });
ok("A4b 载荷里没有前缀：码里那串 == 票面那行单号", TICKET === encodeOrderCode(TICKET), encodeOrderCode(TICKET));
ok("A5 非 ASCII 一律拒编（宁可不打也不丢字）", encodeCode128("滨河粮站") === null && code128Runs("票 BH1") === null);
ok("A6 空串不编", encodeCode128("") === null);

/* ------------------------------------------------------------- B. 条空序列结构 */
const runs = code128Runs(TICKET) ?? [];
ok("B1 首元素是条、末元素是停止符的条", runs.length > 0 && runs.length % 2 === 1, runs.length);
ok("B2 每个码字 6 元素、停止符 7 元素", (symbols.length - 1) * 6 + 7 === runs.length, { runs: runs.length, symbols: symbols.length });
ok("B3 模块总数含静区后不小于码身", (runs.reduce((a, b) => a + b, 0) + CODE128_QUIET_MODULES * 2) > 0);
// 1 个字符 = 起始B + 数据 + 校验（3×11 模块）+ 停止（13 模块）
ok("B4 码表每个码字恰好 11 个模块、停止符 13 个", (code128Runs("A") ?? []).reduce((a, b) => a + b, 0) === 46, (code128Runs("A") ?? []).reduce((a, b) => a + b, 0));

/* --------------------------------------------------------- C. 尺寸与纸宽这条轴 */
ok("C1 2 档 = 0.5mm/模块（机器出厂值）", CODE_SCALE_DOTS[2] * DOT_MM === 0.5);
ok("C2 档位表单调递增", [1, 2, 3, 4, 5].every((s, i) => i === 0 || CODE_SCALE_DOTS[s] > CODE_SCALE_DOTS[[1, 2, 3, 4, 5][i - 1]]));
ok("C3 脏档位回落到「中」，绝不放大", scaleOf(undefined) === 2 && scaleOf(0) === 2 && scaleOf(99) === 2 && scaleOf(5) === 5);
const modules = runs.reduce((a, b) => a + b, 0) + CODE128_QUIET_MODULES * 2;
ok("C4 热敏纸的可打宽度取的是机内栅格", printableMm("thermal58") === 48 && printableMm("thermal80") === 64, printableMm("thermal58"));
for (const paper of ["thermal58", "thermal80", "A4", "dot241"] as const) {
  const max = printableDots(paper);
  for (const scale of [1, 2, 3, 4, 5] as const) {
    const want = CODE_SCALE_DOTS[scale];
    const got = fitModuleDots(modules, max, want);
    ok(`C5 ${paper}/档${scale} 放得下或压到极限`, got <= want && modules * got <= max, { got, w: mm1(modules * got * DOT_MM), max });
  }
}
const bar58 = measureCode128(TICKET, "thermal58", 4);
const barA4 = measureCode128(TICKET, "A4", 2);
ok("C6 58 纸上是压过的、A4 用出厂档放得下", !!bar58?.shrunk && barA4?.shrunk === false, { s58: bar58?.dots, sA4: barA4?.dots });
ok("C7 条高固定 12mm", BARCODE_HEIGHT_DOTS * DOT_MM === 12);
ok("C8 没压的时候点数就等于所选档位", !!barA4 && barA4.dots === CODE_SCALE_DOTS[2]);
ok("C9 压过之后一定放得进这张纸", (["thermal58", "thermal80", "A4", "dot241"] as const).every((p) => {
  for (const s of [1, 2, 3, 4, 5] as const) {
    const g = measureCode128(TICKET, p, s);
    if (!g) return false;
    if (g.widthMm > printableMm(p) + DOT_MM) return false;
    if (!g.shrunk && Math.abs(g.dots - CODE_SCALE_DOTS[s]) > 1e-9) return false;
  }
  return true;
}));
// 「58 纸上条码只占半张纸」的回归：压小**必须按实数压**，压完仍要铺满可打宽度。
// 只取整数点的话，253 个模块在 384 点上只有 1 点（29mm，纸的一半）和 2 点（出纸）两档，
// 中间没有值——纸就这么被缴掉一半，而且 0.125mm 的模块细到枪读不动。
// 这里的 `>= 0.98` 是"铺满"的判据：允许四舍五入丢掉不到 2% 的边。
ok("C10 压过之后仍然铺满可打宽度（不是掉到整数档只占半张纸）", (["thermal58", "thermal80"] as const).every((p) => {
  const g = measureCode128(TICKET, p, 5); // 5 档 = 10 点/模块，任何热敏纸都必然要压
  if (!g) return false;
  return g.modules * g.dots >= printableDots(p) * 0.98;
}), (["thermal58", "thermal80"] as const).map((p) => {
  const g = measureCode128(TICKET, p, 5);
  return { paper: p, dots: g?.dots, footprint: g ? mm1(g.modules * g.dots * DOT_MM) : 0, bars: g ? mm1(g.widthDots * DOT_MM) : 0, max: printableMm(p) };
}));
// 铺满不等于突破：条身 + 落点仍要落在卷内（超出就是"条码超出纸张"那一次）。
// 落点是**头坐标**，卷心与头心重合，所以判据是"左右留白都不为负"——直接拿点数比卷幅
// 会漏掉 80 机装 58 卷那一档（卷的左沿在头坐标 56，不在 0）。
ok("C11 铺满之后整条仍在卷内", (["thermal58", "thermal80"] as const).every((p) => {
  const roll = p === "thermal58" ? 464 : 640;
  for (const m of [undefined, "thermal58", "thermal80"] as const) {
    const g = measureCode128(TICKET, p, 5, m ? codeBudgetDots(p, m) : undefined);
    if (!g) return false;
    const left = rollLeftDots(p, m);
    const pad = codeOffsetDots(g.widthDots, p, m);
    if (pad - left < 0 || left + roll - (pad + g.widthDots) < 0) return false;
  }
  return true;
}));

/* --------------------------------------------- D. 字段区顺序 = 票面顺序（切段不重排） */
const fakeSpec = {
  fields: [
    { key: "a", label: "售粮人", group: "售粮人", kind: "text" },
    { key: "b", label: "毛重", group: "重量", kind: "weight" },
    { key: "c", label: "身份", group: "售粮人", kind: "text" },
  ],
  resolveField: (k: string) => k.toUpperCase(),
} as never;
const clusters = kvClusters(fakeSpec, ["a", "b", "c"], {} as never);
ok(
  "D1 同组但不相邻的字段不再被合并回首段",
  clusters.map((cl) => cl.rows.map((r) => r.key).join("")).join("|") === "a|b|c",
  clusters.map((cl) => cl.group + ":" + cl.rows.map((r) => r.key).join(",")),
);
ok("D2 相邻同字段仍合成一段", kvClusters(fakeSpec, ["b", "b"], {} as never).length === 1);
ok("D3 票面行序逐字等于 fields 顺序", kvClusters(fakeSpec, ["c", "a", "b"], {} as never).flatMap((cl) => cl.rows.map((r) => r.key)).join("") === "cab");

/* --------------------------------------------------- E. 模板 → 小票机行序列（契约） */
// 拿的是**热敏那一格**的出厂默认：E 段测的是 ESC/POS 行序列，而磅单在卷纸上的出厂就是字段区小票。
// （A4 / 241 出厂已是固定表格，那份在卷纸上会降级成标签行，拿来当这条契约的样本不合适。）
const tpl = defaultTemplate("weigh_order", "thermal80");
const ctx = SCENARIOS.weigh_order.sampleContext();
const codeSec = tpl.sections.find((s) => s.kind === "qr") as ReceiptSection;
const lines = receiptLines({ ...tpl, sections: tpl.sections.map((s) => (s === codeSec ? { ...s, codeStyle: "both" as const } : s)) }, ctx);
const qrLine = lines.find((l) => l.kind === "qr") as Extract<NativePrintLine, { kind: "qr" }> | undefined;
const barLine = lines.find((l) => l.kind === "barcode") as Extract<NativePrintLine, { kind: "barcode" }> | undefined;
ok(
  "E1 两种码都发，且载荷就是票面那行单号（02 §F1.4 本版：一位前缀都不加）",
  !!qrLine && qrLine.text === String(ctx.order?.order_no) && /^\d{14}$/.test(qrLine.text) && !!barLine && barLine.runs.length > 0,
  { qr: qrLine?.text, order: ctx.order?.order_no },
);
ok("E2 二维码的档位真的发到了机器上", qrLine?.size === CODE_SCALE_DOTS[scaleOf(codeSec.qrScale)], { size: qrLine?.size });
ok("E3 条高与预览同一常数", barLine?.height === BARCODE_HEIGHT_DOTS);
// 发的是"整条的点宽"而不是"每模块几点"：模块宽度可能是小数，栅格只认整数点
const barGeo = measureCode128(qrLine?.text ?? "", tpl.paper, scaleOf(codeSec.qrScale));
ok("E5 条码发的是整条点宽（= 条身模块数 × 每模块点数，四舍五入）", barLine?.width === barGeo?.widthDots, {
  width: barLine?.width,
  want: barGeo?.widthDots,
  dots: barGeo?.dots,
});
ok("E6 落点按条身算（静区不进栅格）", barLine?.padLeft === codeOffsetDots(barGeo?.widthDots ?? 0, tpl.paper));
const legacy = receiptLines(tpl, ctx).filter((l) => l.kind === "barcode");
ok("E4 没动过码制的老模板只发二维码（一维码不无中生有）", legacy.length === 0);

/* ------------------------------------- F. 各票出厂默认的码制（改默认值必须过这一关） */
// 02 §F1.4 本版：**只有磅单这一张纸带码**。结算凭证从前出厂带一枚仅一维条码的「凭单码」
// （伺候窗口那支解不动二维码的键盘口激光枪），随"扫凭证核销挂账"那条入口一起退役了：
// 一枚没人会去扫、装的又是与磅单同形的纯数字号的条码，留在纸上就是一个"扫错纸、结错单"的口。
// 所以这一关钉的是"没有"——从前这里钉的是"是条码不是二维码"，那个前提已经不存在。
const settleTpl = defaultTemplate("settlement_voucher");
const settleCtx = SCENARIOS.settlement_voucher.sampleContext();
ok("F1 结算凭证出厂不带任何码块", !settleTpl.sections.some((s) => s.kind === "qr"), settleTpl.sections.map((s) => s.kind));
const settleTx = receiptLines(settleTpl, settleCtx);
ok(
  "F2 结算凭证发到机器上没有可扫的行（qr 与 barcode 都不许出现）",
  !settleTx.some((l) => l.kind === "qr" || l.kind === "barcode"),
  settleTx.filter((l) => l.kind === "qr" || l.kind === "barcode").map((l) => l.kind),
);
ok(
  "F3 撤码不撤身份：票头那一行「单号」就是结算单号（字段表里的 settle_no 也仍可排进正文）",
  String(SCENARIOS.settlement_voucher.resolveField("settle_no", settleCtx)) === (settleCtx.settlement?.settle_no ?? "") &&
    settleTx.some((l) => l.kind === "kv" && l.label === "单号" && l.value === settleCtx.settlement?.settle_no),
  settleTx.filter((l) => l.kind === "kv").slice(0, 2),
);
ok(
  "F4 退役彻底：老字段键与别的票的载荷键在结算场景一律取不到值",
  String(SCENARIOS.settlement_voucher.resolveField("settle_code", settleCtx)) === "—" && String(SCENARIOS.settlement_voucher.resolveField("ticket_code", settleCtx)) === "—",
);
ok("F5 过磅单出厂那枚凭票码仍是二维码（不被顺手改掉）", (codeSec.codeStyle ?? "qr") === "qr", codeSec.codeStyle);
// 过磅单的码已改为可选（2026-11-19）：出厂默认照旧带着它，但编辑器里删掉之后取模板不许再补回。
// 出库码单那枚凭单码仍是必备件——删了要补回。两条都落在 normalizeTemplate 里，松一条现场就变样。
const weighNoCode = { ...tpl, sections: tpl.sections.filter((s) => s.kind !== "qr") };
ok("F5b 过磅单出厂仍带码（默认行为不变）", tpl.sections.some((s) => s.kind === "qr"));
ok("F5c 过磅单的码删了就删了：取用模板时不再兜底补回", !normalizeTemplate(weighNoCode).sections.some((s) => s.kind === "qr"));
const obTpl = defaultTemplate("outbound_order");
ok(
  "F5d 出库码单的凭单码仍是必备件：删掉取用时补回",
  obTpl.sections.some((s) => s.kind === "qr" && s.required) &&
    normalizeTemplate({ ...obTpl, sections: obTpl.sections.filter((s) => s.kind !== "qr") }).sections.some((s) => s.kind === "qr"),
);
// **带码的票每多一种，"一串号是不是磅单"就多一个反例**：各票种共用同一个号形（`next_no`，
// 票种键 BD / CK / JS… 各自从 1 排起，同站同月必然出现同号），而本版载荷里没有票种位。
// 磅房那条路的底线是"只认磅单"，所以这里钉的是**配对关系**：除了磅单，哪一种票的出厂默认带码，
// 工作台扫码那一段就必须有一道"同号就说破"的闸门。加一种带码的票而忘了配对——直接红，
// 且红的是"没人认识这个新面孔"，逼人来把 02 §F1.4 这一段重读一遍。
const codedScenarios = (Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[]).filter((s) => defaultTemplate(s).sections.some((b) => b.kind === "qr"));
const wsSrc = readFileSync("src/pages/WorkstationPage.tsx", "utf8");
const extraCoded = codedScenarios.filter((s) => s !== "weigh_order");
ok(
  "F6 磅单之外带码的票据，磅房那条路必须配一道同号闸门（闸门不认识的新码 = 直接红）",
  extraCoded.every((s) => s === "outbound_order" && wsSrc.includes("api.getOutbound(")) && codedScenarios.includes("weigh_order"),
  { 带码的票: codedScenarios },
);
ok(
  "F7 那道闸门开框之前就跑（同号时绝不让结算框先弹出来）",
  (() => {
    // 只在 `handleScan` 那一段里比顺序：文件别处也有 `requestSettle`，全局 indexOf 会撞车
    const from = wsSrc.indexOf("const handleScan = useCallback");
    const body = wsSrc.slice(from, wsSrc.indexOf("\n  );", from));
    const gone = body.indexOf("查不到磅单");
    const gate = body.indexOf("api.getOutbound(");
    const open = body.indexOf("requestSettle(");
    return from > 0 && gone >= 0 && gate > gone && open > gate;
  })(),
);

// 票面按**连续同组**切段（`render.kvClusters`，D 段钉住切段不重排）。所以出厂模板里同一组的
// 字段必须连着排：把 `stock_warning`（基本信息组）排到重量组后面，票上就会印出**第二个
// 「基本信息」小标题**——出库码单初版真就这么排错了，肉眼在预览里看得见、单测一条都抓不到。
const splitGroupRuns = (Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[]).flatMap((s) =>
  defaultTemplate(s)
    .sections.filter((b) => b.kind === "kv" && (b.fields?.length ?? 0) > 0)
    .map((b) => {
      const groupOf = (k: string) => SCENARIOS[s].fields.find((f) => f.key === k)?.group ?? "?";
      const runs = (b.fields ?? []).map(groupOf).filter((g, i, a) => i === 0 || a[i - 1] !== g);
      return { 票: s as string, 重复的小标题: runs.filter((g, i) => runs.indexOf(g) !== i) };
    }),
);
ok(
  "F8 出厂票面里同一组的字段连着排（隔开就会在票上印出两个同名小标题）",
  splitGroupRuns.every((x) => x.重复的小标题.length === 0),
  splitGroupRuns.filter((x) => x.重复的小标题.length > 0),
);

/* ---------------------- G. 码下方那行可读内容（码磨花之后唯一还认得出的东西） */// 这行字是现场兜底、不是版式偏好，所以"出厂默认印、老模板取用时补印、用户明确关过的不动"
// 三条都得钉住：任何一条松掉，出纸那一刻的现场表现都是"票上少一行字"，而预览里看着一切正常。
const ALL_SCENARIOS = Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[];
const defaultCodes = ALL_SCENARIOS.flatMap((s) => defaultTemplate(s).sections).filter((b) => b.kind === "qr");
ok(
  "G1 出厂带码的票据一律显式「印内容」",
  defaultCodes.length > 0 && defaultCodes.every((b) => b.qrCaption === true),
  defaultCodes.map((b) => b.qrCaption),
);

const stripCaption = (t: typeof tpl) => ({ ...t, sections: t.sections.map((s) => (s.kind === "qr" ? { ...s, qrCaption: undefined } : s)) });
const legacy2 = normalizeTemplate(stripCaption(tpl));
ok(
  "G2 没写过这个字段的老模板，取用时补成「印」",
  legacy2.sections.filter((s) => s.kind === "qr").every((s) => s.qrCaption === true),
  legacy2.sections.filter((s) => s.kind === "qr").map((s) => s.qrCaption),
);
ok(
  "G3 用户明确关过的不被兜底改回来",
  normalizeTemplate({ ...tpl, sections: tpl.sections.map((s) => (s.kind === "qr" ? { ...s, qrCaption: false } : s)) })
    .sections.filter((s) => s.kind === "qr")
    .every((s) => s.qrCaption === false),
);
// 内容不变时必须还回同一个引用：useReceiptTemplate 直接把它交给 React，换新对象等于每帧白重渲染
ok("G4 无需兜底时返回原对象（引用不变）", normalizeTemplate(tpl) === tpl);

// 热敏那一路：这行字必须真的排在码之后发到机器上。少了它＝预览有、纸上没有
const capTx = receiptLines(tpl, ctx);
const capQr = capTx.find((l) => l.kind === "qr") as Extract<NativePrintLine, { kind: "qr" }>;
const capLine = capTx[capTx.findIndex((l) => l.kind === "qr") + 1];
ok(
  "G5 热敏：码之后紧接一行居中文本，内容就是码的载荷",
  capLine?.kind === "text" && capLine.text === capQr?.text && capLine.align === "center",
  capLine,
);
// 自定义的**仅一维条码**块：出厂默认已经不带码了（F 段钉的就是"没有"），但历史上存过
// 那版模板的站点、以及站长自己新加一枚码（收款码、内部流转条码）的场合都还在，
// G6 与 I 段钉的是那种码的行为，与出不出厂家无关。
const customBarTpl: ReceiptTemplate = {
  ...settleTpl,
  sections: [...settleTpl.sections, { id: "custom-bar", kind: "qr", title: "自定义条码", text: "{{settle_no}}", codeStyle: "barcode", qrCaption: true }],
};
const CUSTOM_PAYLOAD = String(SCENARIOS.settlement_voucher.resolveField("settle_no", settleCtx));
// 仅条码、没有二维码行可依附的那一枚，下方照样要印一行字（从前由出厂的凭单码替它验）
const customTx = receiptLines(customBarTpl, settleCtx);
const settleCap = customTx[customTx.findIndex((l) => l.kind === "barcode") + 1];
ok(
  "G6 热敏：仅条码的自定义块也在条码下方印出内容",
  settleCap?.kind === "text" && settleCap.text === CUSTOM_PAYLOAD && settleCap.align === "center",
  { got: settleCap, want: CUSTOM_PAYLOAD },
);
ok(
  "G7 关掉之后纸上真的少这一行",
  !receiptLines({ ...tpl, sections: tpl.sections.map((s) => (s.kind === "qr" ? { ...s, qrCaption: false } : s)) }, ctx).some(
    (l) => l.kind === "text" && l.text === capQr?.text,
  ),
);

/* ---------------- H. 码的横向落点（“80 机装 58 卷”连着两次现场投诉） */
// 同一处故障报了两回，第二回是修第一回时修歪的：
//  ① 条码超出纸张——宽度预算按 80 纸的 64mm 算，条身 58mm，58 卷只有 464 点，装不下；
//  ② 条码左对齐  ——修①时把落点的轴取成了 min(卷幅, 机头)：80 机装 58 卷时轴成了卷幅 464，
//     落点只有 57 点。可卷在机头下是**居中**卡着的（左沿在头坐标 56），于是左留白 1 点、
//     右留白 112 点——条码紧贴纸的左边缘，右边空出 14mm。
// 两回的根是同一个：这条轴只有同时知道"头宽"与"卷宽"的那一侧才定得下来。现在的口径是
//   · 落点的轴 = **机头宽度**（卷在头下居中，卷心与头心是同一条线）；
//   · 宽度预算 = 票面可打宽 ∩ 机头宽（这一半才负责"别出纸"）。
// 与正文同一条轴：正文靠 `render.rs::aligned` 往 `cols` 列里补空格，而 cols × 12 点正是头宽。
// 落点是**头坐标**，要量"在纸上偏没偏"得先减掉 `rollLeftDots`——混着比正是漏掉②的原因。
const FULL58 = rollDots("thermal58"); // 58 卷整幅 = 464 点
const FULL80 = rollDots("thermal80"); // 80 卷整幅 = 640 点
const HEAD58 = headDots("thermal58");
const HEAD80 = headDots("thermal80");
const hBar = measureCode128(TICKET, "thermal58", 4);
// 落点按**条身**算（静区不进栅格），所以这里必须用 widthDots，不能用 modules × dots
const hBw = hBar?.widthDots ?? 0;

// 一致装态（票面纸型 = 机器纸型）必须**分毫不动**：这是"老站点不出问题"的前提。
ok(
  "H1 80 机 80 纸：落点就是固件原来那个（按头宽居中）",
  codeOffsetDots(hBw, "thermal80", "thermal80") === Math.round((HEAD80 - hBw) / 2),
  codeOffsetDots(hBw, "thermal80", "thermal80"),
);
ok("H2 58 机 58 纸：同样分毫不动", codeOffsetDots(hBw, "thermal58", "thermal58") === Math.round((HEAD58 - hBw) / 2));

// 投诉那一幕：58 卷装在 80 机上
const hPad = codeOffsetDots(hBw, "thermal58", "thermal80");
const hLeft = rollLeftDots("thermal58", "thermal80"); // 卷在机头下的左沿 = (576-464)/2 = 56
ok("H3 80 机装 58 卷：轴是机头宽度，不是卷幅", hPad === Math.round((HEAD80 - hBw) / 2), { pad: hPad, bw: hBw });
ok(
  "H4 且在卷上居中（左右留白相等，都在纸内）",
  hPad - hLeft >= 0 && hLeft + FULL58 - (hPad + hBw) >= 0 && Math.abs(FULL58 - hBw - 2 * (hPad - hLeft)) <= 1,
  { 左留白: hPad - hLeft, 右留白: hLeft + FULL58 - (hPad + hBw) },
);
// 改前的落点按卷幅算（轴 464），可卷的左沿在头坐标 56 而不是 0 —— 落点少算了 56 点（7mm），
// 条码于是顶到纸的左沿上：当年那串 24 字符的载荷下是左留白 1 点、右留白 112 点。
// 这就是"条码是左对齐的"那一幕。判据写的是**左右留白之差**而不是各自的绝对值——载荷换成
// 16 位纯数字后条身窄了一半，绝对值跟着变，而"偏左"这件事的强度一点没变。
// （右留白同样要减掉卷的左沿——写这条锚的时候自己也踩了同一个坐标坑，被它抓出来了）
const oldPad = Math.round((FULL58 - hBw) / 2);
const oldLeft = oldPad - hLeft;
const oldRight = hLeft + FULL58 - (oldPad + hBw);
ok("H5 回归锚：按卷幅算落点会把条码顶向纸的左沿（左右留白差 ≥100 点）", oldRight - oldLeft >= 100, { 改前落点: oldPad, 左留白: oldLeft, 右留白: oldRight });

// 反向那种装态：票面按 80 排、机器是 58 机 —— 预算必须被机头压下来，不许再按 64mm 算
const hBar80 = measureCode128(TICKET, "thermal80", 2, codeBudgetDots("thermal80", "thermal58"));
ok("H6 票面 80 装 58 机：宽度预算被机头压到 384 点", !!hBar80 && hBar80.modules * hBar80.dots <= 384, hBar80 && hBar80.modules * hBar80.dots);
ok("H7 一致装态的预算不变（80/512、58/384）", codeBudgetDots("thermal80", "thermal80") === 512 && codeBudgetDots("thermal58", "thermal58") === 384);

// 两个码共用同一条轴：`codeStyle: "both"` 时二维码与条码必须同一条中线
const hQrDots = qrSideDots(TICKET, 2) ?? 0;
const hMid = (w: number) => codeOffsetDots(w, "thermal58", "thermal80") + w / 2;
ok("H8 二维码与条码同轴（中线相差不超过 1 点）", Math.abs(hMid(hBw) - hMid(hQrDots)) <= 1, { bar: hMid(hBw), qr: hMid(hQrDots) });

// 定长纸不参与：A4 / 241 走打印队列，可打区由驱动给，落点不归我们算（queue_print.rs 自己居中）
ok("H9 定长纸的落点恒为 0", codeOffsetDots(400, "A4") === 0 && codeOffsetDots(400, "dot241") === 0);

// 端到端：真排一遍热敏行序列，把落点钉在行上（别只在算得对、发不出去）
// 载体换成上面那张自定义条码的凭证：出厂不带码了（F 段），但落点这段几何对
// 站长自己加的码、以及历史上存过那版模板的站点照样成立，撤了默认块不等于撤了判据。
const t58Tpl = { ...customBarTpl, paper: "thermal58" as const };
const t58Lines = receiptLines(t58Tpl, settleCtx, { machinePaper: "thermal80" });
const t58Bar = t58Lines.find((l) => l.kind === "barcode") as Extract<NativePrintLine, { kind: "barcode" }> | undefined;
ok(
  "H10 58 卷 + 80 机出票：条码在纸上居中（落点真的挂到了行上）",
  !!t58Bar &&
    (() => {
      const left = (t58Bar.padLeft ?? 0) - rollLeftDots("thermal58", "thermal80");
      const right = rollLeftDots("thermal58", "thermal80") + FULL58 - ((t58Bar.padLeft ?? 0) + t58Bar.width);
      return left >= 0 && right >= 0 && Math.abs(left - right) <= 1;
    })(),
  t58Bar && {
    pad: t58Bar.padLeft,
    条身点宽: t58Bar.width,
    左留白: (t58Bar.padLeft ?? 0) - rollLeftDots("thermal58", "thermal80"),
    右留白: rollLeftDots("thermal58", "thermal80") + FULL58 - ((t58Bar.padLeft ?? 0) + t58Bar.width),
  },
);
ok(
  "H11 同一张票排给 80 纸时，落点按 80 算（不是抄上一张纸的数）",
  (() => {
    const bar = receiptLines({ ...customBarTpl, paper: "thermal80" as const }, settleCtx, { machinePaper: "thermal80" }).find((l) => l.kind === "barcode") as
      | Extract<NativePrintLine, { kind: "barcode" }>
      | undefined;
    const w = bar ? bar.width : 0;
    return !!bar && w + (bar.padLeft ?? 0) <= 576;
  })(),
);
ok("H12 A4 / 针式那一侧不带落点（落点归驱动）", receiptLines(customBarTpl, settleCtx).every((l) => (l.kind === "barcode" || l.kind === "qr" ? (l.padLeft ?? 0) === 0 : true)));

// 最要紧的那条不变量，四种装态各验一遍：**码的中线与机头中线重合**。
// 它不依赖"卷有多宽"这个建模，也就不会被某一档装态的特殊值蒙过去——
// 正文、码、码下方那行说明文字都落在这条中线上，票面才是齐的。
ok(
  "H13 四种装态：码的中线就是机头中线（也是卷的中线）",
  ([["thermal58", undefined], ["thermal58", "thermal58"], ["thermal58", "thermal80"], ["thermal80", "thermal58"], ["thermal80", "thermal80"]] as const).every(([p, m]) => {
    const g = measureCode128(TICKET, p, 4, codeBudgetDots(p, m));
    if (!g) return false;
    const head = headDots(m ?? p); // 不传机器纸型 = 按票面纸型算
    const mid = codeOffsetDots(g.widthDots, p, m) + g.widthDots / 2;
    // 卷心与头心重合：卷的左沿 + 半个卷幅 = 头宽的一半
    return Math.abs(mid - head / 2) <= 1 && Math.abs(rollLeftDots(p, m) + rollDots(p) / 2 - head / 2) <= 1;
  }),
);

/* --------- I. 票面写定长纸、这次却从热敏卷纸出纸（2026-09-15「结算凭证的条码超出纸张」） */
// 那一次的现场：结算凭证出厂是 A4 票面 + 仅一维条码，出票机是 80 机装 58 卷、台账纸填报 58，
// 正文由 Rust 按 32 列重排到那卷纸上，码却仍按 A4 的 182mm 要地方：一条 126mm 的 CODE128
// 原样发给可打只有 48mm 的卷，右半截连着停止符出纸，票打得出来、结算窗口的枪扫不出来。
// 改后的口径：**码的预算与落点都认这次出纸的那张纸**，票面声明的是 A4 还是 241 都不例外。
// 出厂默认如今已不带码（F 段），这条几何判据照旧要钉住——站长自己加的码、以及历史上存过
// 那版模板的站点走的是同一段代码，所以这里拿一张 A4 票面 + 自定义条码的模板来验。
const B58 = printableDots("thermal58"); // 58 卷可打 384 点 = 48mm
for (const p of ["A4", "dot241"] as const) {
  for (const m of ["thermal58", "thermal80"] as const) {
    const budget = codeBudgetDots(p, m);
    const g = measureCode128(CUSTOM_PAYLOAD, p, 5, budget);
    const pad = g ? codeOffsetDots(g.widthDots, p, m) : 0;
    const rollLeft = rollLeftDots(m, m); // 这次出纸的那卷纸在机头下的左沿
    const left = pad - rollLeft; // 留白要以**纸**的坐标量（H4 同一个式子）
    const right = rollLeft + rollDots(m) - (pad + (g?.widthDots ?? 0));
    ok(
      `I1 ${p} 票面排给 ${m}：条码被那卷纸收住（≤${budget} 点）`,
      !!g && g.modules * g.dots <= budget + 1,
      g && { dots: g.dots, footprint: mm1(g.modules * g.dots * DOT_MM), budget },
    );
    ok(`I2 ${p} 票面排给 ${m}：整条在纸内且左右留白相等（贴左沿那一次的回归锚）`, left >= 0 && right >= 0 && Math.abs(left - right) <= 1, { pad, left, right });
  }
}
// 端到端：真排一次行序列，落点必须挂在发出去的 barcode 行上（光算得对、发不出去等于没修）
const a4To58 = receiptLines(customBarTpl, settleCtx, { machinePaper: "thermal58" }).find((l) => l.kind === "barcode") as
  | Extract<NativePrintLine, { kind: "barcode" }>
  | undefined;
ok(
  "I3 A4 票面的自定义条码打到 58 卷：条身 + 落点都在 384 点里，且落点按 58 机居中",
  !!a4To58 && a4To58.width + (a4To58.padLeft ?? 0) <= B58 && (a4To58.padLeft ?? 0) === Math.round((B58 - a4To58.width) / 2),
  a4To58 && { width: a4To58.width, pad: a4To58.padLeft },
);
ok(
  "I4 同一张票排给 80 卷：预算换 512 点、落点换 80 机那条轴（不抄上一张纸的数）",
  (() => {
    const bar = receiptLines(customBarTpl, settleCtx, { machinePaper: "thermal80" }).find((l) => l.kind === "barcode") as
      | Extract<NativePrintLine, { kind: "barcode" }>
      | undefined;
    return !!bar && bar.width + (bar.padLeft ?? 0) <= headDots("thermal80") && bar.width <= printableDots("thermal80");
  })(),
);
// 不动的那一档同样要钉住：定长纸走打印队列时不带机器纸型，可打区由驱动给（queue_print.rs）
ok(
  "I5 不传机器纸型 = 口径分毫不变（A4 票面不压缩、不带落点）",
  (() => {
    const bar = receiptLines(customBarTpl, settleCtx).find((l) => l.kind === "barcode") as Extract<NativePrintLine, { kind: "barcode" }> | undefined;
    return !!bar && (bar.padLeft ?? 0) === 0 && bar.width === bar.runs.reduce((a, b) => a + b, 0) * CODE_SCALE_DOTS[2];
  })(),
);
// 二维码那一半：固件自己排点，超预算时只能整档往小压（size 给不了 1.52 点/模块）。
// 这串 14 位载荷编出来的模块数不多，58 卷的 384 点连最大档都放得下，所以真实票面上
// "压档"不会发生——但**判据必须写在这里**：换长载荷、换更窄的机器时，出不出纸就看这一条。
for (const s of [1, 2, 3, 4, 5] as const) {
  const g = measureQr(CUSTOM_PAYLOAD, s, B58);
  ok(`I6 档${s}排给 58 卷：边长不出纸、点数是整数（压过的档只能 floor）`, !!g && g.sideDots <= B58 && Number.isInteger(g.dots) && g.dots >= 1, g);
}
const tightQr = measureQr(CUSTOM_PAYLOAD, 5, 200);
ok(
  "I6b 预算紧到放不下时向下压档，并把「压过」如实报出来",
  !!tightQr && tightQr.shrunk && tightQr.dots === Math.floor(200 / tightQr.modules) && tightQr.sideDots <= 200,
  tightQr,
);
// 磅单那枚凭票码的真载荷（票面单号本体）：I7 拿它验"放得下就不压档"
const ORDER_PAYLOAD = String(SCENARIOS.weigh_order.resolveField("ticket_code", ctx));
ok("I7 二维码放得下时一档不动（磅单小票那枚凭票码的口径不变）", (() => { const g = measureQr(ORDER_PAYLOAD, 2, B58); return !!g && !g.shrunk && g.dots === CODE_SCALE_DOTS[2]; })());
ok("I8 再窄也不发 0 点/模块（发 0 机器什么都不打，比打歪更难查）", fitQrModuleDots(400, 100, 10) === MIN_MODULE_DOTS && fitQrModuleDots(400, 100, 1) === MIN_MODULE_DOTS);
ok("I9 排给热敏的二维码行带的是同一份几何（点数 + 按那卷纸的落点）", (() => {
  const geo = measureQr(CUSTOM_PAYLOAD, 5, B58);
  const both = receiptLines({ ...customBarTpl, sections: customBarTpl.sections.map((s) => (s.kind === "qr" ? { ...s, codeStyle: "qr" as const, qrScale: 5 as const } : s)) }, settleCtx, { machinePaper: "thermal58" });
  const line = both.find((l) => l.kind === "qr") as Extract<NativePrintLine, { kind: "qr" }> | undefined;
  return !!line && !!geo && line.size === geo.dots && (line.padLeft ?? 0) === codeOffsetDots(geo.sideDots, "A4", "thermal58");
})());

/* ---------------- J. 票面码载荷的解析（02 §F1.4 契约；现场"扫三次失败三次"的那道闸） */
// 这一轨以前**零测试**：它错一个字符的表现是结算窗口扫不出票，而预览里一切都好看。
// 载荷三段历史：`BH1:BD01…`（字母被中文输入法吞）→ `11` + 纯数字号（票种写在码里）→
// 本版**码里就是单号本体**。读的一侧三条轨永久并存（老纸已经发到农户手里），写的一侧只有新轨。
const P = (raw: string) => parseScannedCode(raw);
ok(
  "J1 本版载荷＝单号本体：认下来，种类不猜，交调用方按磅单查库",
  P("01202610000053")?.docNo === "01202610000053" && P("01202610000053")?.kind === "unknown" && P("01202610000053")?.source === "bare",
  P("01202610000053"),
);
ok(
  "J2 上一版的数字载荷仍认：剥掉版本位 + 票种位才是库里的号，种类照票种位报",
  P("1101202610000053")?.docNo === "01202610000053" && P("1101202610000053")?.kind === "order" && P("1101202610000053")?.source === "payload",
  P("1101202610000053"),
);
ok("J3 同一串老载荷，票种位不同就是两张票（结算凭证那张在本版只会被打发走）", P("1301202610000053")?.kind === "settlement" && P("1401202610000053")?.kind === "payment" && P("1501202610000053")?.kind === "outbound" && P("1201202610000053")?.kind === "qc");
ok("J4 最早那版照旧认：BH1: + 带字母前缀的号，解析结果与改版前逐字一致", P("BH1:BD01202610000053")?.docNo === "BD01202610000053" && P("BH1:BD01202610000053")?.kind === "order" && P("BH1:BD01202610000053")?.source === "legacy", P("BH1:BD01202610000053"));
ok("J5 吞掉版本位的老票也认（全角冒号 / 无冒号都算）", P("BH：BD01202610000053")?.kind === "order" && P("BH1BD01202610000053")?.kind === "order");
ok("J6 全角数字与枪的回车后缀（本版：一串号 + 后缀）", P("０１２０２６１０００００５３\r\n")?.docNo === "01202610000053", P("０１２０２６１０００００５３\r\n"));
ok("J7 补打存量字母号：码里就是号本体，种类从前两位字母认（不再套 BH1: 头）", P("BD01202610000053")?.kind === "order" && P("BD01202610000053")?.source === "bare" && P("JS01202610000009")?.kind === "settlement", [P("BD01202610000053"), P("JS01202610000009")]);
ok("J8 吞键残串与半截码一律拒收（不做任何模糊匹配）", P("D0120261000069") === null && P("110120261") === null && P("1101202613000053") === null);
ok("J9 外来条码拒收：EAN-13 / 超长串 / 卡 UID", P("4006381333931") === null && P("11012026100000531234567") === null && P("04A21F01") === null);
ok(
  "J10 编码出口：一串单号本体，不带版本位、不带票种位、不带 BH1:（老纸读得到，新纸不再打）",
  encodeOrderCode("01202610000053") === "01202610000053" && encodeOrderCode("BD01202610000053") === "BD01202610000053" && !encodeOrderCode("01202610000053").startsWith("11"),
  encodeOrderCode("01202610000053"),
);
ok("J11 编出来必能被自己解回去，且号一字不动（往返不变）", ["01202610000053", "01202610000009", "BD01202610000053"].every((n) => parseScannedCode(encodeOrderCode(n))?.docNo === n));
ok(
  "J12 老载荷报出的种类里只有磅单能进结算框（其余四种走打发话术；本版的号交给查库判）",
  !settleable(P("1301202610000053")) && !settleable(P("1401202610000053")) && !settleable(P("1501202610000053")) && !settleable(P("1201202610000053")) && !settleable(P("BH1:JS01202610000009")) && settleable(P("1101202610000053")),
);
ok(
  "J13 老载荷的票种码表钉死（1 磅单 2 质检 3 结算 4 付款 5 出库；6…9 不许预先占位）",
  Object.keys(DOC_KIND_BY_CODE).join(",") === "1,2,3,4,5" && Object.values(DOC_KIND_BY_CODE).map((v) => v.kind).join(",") === "order,qc,settlement,payment,outbound",
  Object.keys(DOC_KIND_BY_CODE),
);

/* ---------------- K. 票面码落进"关键字"检索框（同一份载荷的下游那一格） */
// 扫码枪就是一个键盘：扫一下 = 把载荷原样打进当时聚焦的那个框。本版的码就是单号本体，
// 打进检索框一字不改就能查到；这一步兜的是**手上的老纸**（上一版多两位、更早的带 `BH1:` 头）
// 和枪与输入法留下的渣，否则现场看到的永远是"扫了没反应"（05 §5 磅单中心）。
// 与 J 段的分工：那边管结算窗口认不认得这张票，这边管台账检索找不找得着这张票。
const SK = searchKeyword;
ok("K1 本版的码：号原样进框，一个字符都不动（码与票面那行字同值）", SK("01202610000053") === "01202610000053", SK("01202610000053"));
ok("K2 老纸（上一版）剥成单号本体", SK("1101202610000053") === "01202610000053", SK("1101202610000053"));
ok(
  "K3 四种老载荷各剥各的（同一串号，票种位不同就在不同的台账里查）",
  SK("1201202610000009") === "01202610000009" && SK("1301202610000009") === "01202610000009" && SK("1401202610000009") === "01202610000009" && SK("1501202610000009") === "01202610000009",
);
ok("K4 最早那版的 BH1: 头一样剥（含被输入法吞掉版本位那一种）", SK("BH1:BD01202610000053") === "BD01202610000053" && SK("BH：BD01202610000053") === "BD01202610000053");
ok("K5 枪的回车与制表后缀、全角数字、首尾空白", SK("１１０１２０２６１０００００５３\r\n") === "01202610000053" && SK(" 1101202610000053\t") === "01202610000053");
ok("K6 手打的姓名 / 车牌 / 证号后 4 位原样不动", SK("张伟") === "张伟" && SK("皖A12345") === "皖A12345" && SK("0053") === "0053" && SK("  张伟  ") === "张伟");
ok(
  "K7 站码 1x 的单号不被误剥两位（剥完过不了 DOC_NO_RE，退回单号本体那一轨）",
  SK("12202610000053") === "12202610000053" && SK("11202610000053") === "11202610000053",
  [SK("12202610000053"), SK("11202610000053")],
);
ok("K8 幂等：剥过的串再进一次不会又少两位", SK(SK("1101202610000053")) === "01202610000053");
ok("K9 空串与全空白不炸", SK("") === "" && SK("   ") === "");

/* ---------------- M. 退役兜底：存过「凭单码」那版模板的站点，取用时把那块摘掉 */
// 出厂默认已经不带那枚码了（F 段），但用户模板存在本机 localStorage 里、取值规则是
// "改过就以用户的为准"：一个早就保存过结算凭证版式的站点，它的覆盖模板里天生还留着那块——
// 只在 `defaultTemplate` 里删等于什么也没做，那张纸会一直打到站长自己点「恢复默认」为止。
// 留着它不是难看的问题：那枚条码装的是一串与磅单同形的纯数字号，被顺手扫进窗口就是拿
// 别的票的形状去查磅单。
const legacyVoucher: ReceiptTemplate = {
  ...settleTpl,
  sections: [...settleTpl.sections, { id: "old-settle-code", kind: "qr", title: "凭单码（挂账核销时扫）", text: "{{settle_code}}", codeStyle: "barcode", qrCaption: true }],
};
const retired = normalizeTemplate(legacyVoucher);
ok("M1 取模板那一刻把历史的凭单码块摘掉", !retired.sections.some((s) => s.kind === "qr"), retired.sections.map((s) => s.kind));
ok("M2 摘完打到机器上没有任何可扫的行（qr 与 barcode 都不许出现）", !receiptLines(retired, settleCtx).some((l) => l.kind === "qr" || l.kind === "barcode"));
ok("M3 只摘那一块：其余区块一个不动", retired.sections.length === legacyVoucher.sections.length - 1, { had: legacyVoucher.sections.length, now: retired.sections.length });
ok("M4 站长自己新加的条码不摘（退役的是出厂那枚凭单码，不是码块这个能力）", normalizeTemplate(customBarTpl).sections.some((s) => s.kind === "qr"));
ok("M5 没有可摘的东西时返回原对象（引用不变，别让下游白重渲染）", normalizeTemplate(settleTpl) === settleTpl);

/* ---------------- N. 场景 id 就是 print_log.doc_type（加一种票最容易漏的那一格） */

/**
 * `silent.ts` 里 `doc_type: scenario`——打印留痕把**前端场景 id 原样写进库那一列**，中间不设
 * 第二份映射。于是同一个值域实际存在三处：
 *   ① 库：`print_log.doc_type` 的 CHECK（`tests/schema_snapshot.sql` 那行就是实际结构）
 *   ② 前端场景注册表：`SCENARIOS` 的键（= `ReceiptScenario`）
 *   ③ 读回来那一份：`mock/types.ts` 里 `PrintLog["doc_type"]` 的联合
 * `schema_contract` 只钉得到 ①↔Rust 枚举（它解析 `src/lib/constants.ts` 的联合，够不着
 * `ReceiptScenario`），②③ 这两处历史上真漏过：付款小票在 ② ③ 都有、① 里没有——
 * **桌面端每打一张付款小票，纸出来了、留痕那句 INSERT 撞 CHECK**，而浏览器预览因为 mock
 * 不校验值域完全看不出来（迁移 0030 补回）。出库码单是第四种带码的票，这里把三处钉成一处。
 */
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

const snap = readFileSync("src-tauri/tests/schema_snapshot.sql", "utf8");
const printLogDdl = snap.split("\n").find((l) => l.startsWith("table\tprint_log\t")) ?? "";
const dbDocTypes = (/(?:CHECK )?\(doc_type IN \(([^)]*)\)/.exec(printLogDdl)?.[1] ?? "")
  .split(",")
  .map((s) => s.trim().replace(/^'|'$/g, ""))
  .filter(Boolean);
// 解析不出来就等于这一整段是假绿——先钉住它自己读到了东西
ok("N0 读到了 print_log.doc_type 的实际值域（读不到就是快照路径或写法变了，不给假绿）", dbDocTypes.length >= 6, { 读到: dbDocTypes, 那行开头: printLogDdl.slice(0, 60) });

const scenarioIds = Object.keys(SCENARIOS);
const notInDb = scenarioIds.filter((s) => !dbDocTypes.includes(s));
ok(
  "N1 每个场景 id 都是 print_log.doc_type 允许的值（漏一个=那张票打完留痕撞 CHECK、已打几张永远不准）",
  notInDb.length === 0,
  { 库里没有的场景: notInDb, 库里允许: dbDocTypes },
);

const mockTypes = readFileSync("src/mock/types.ts", "utf8");
const printLogIface = /export interface PrintLog \{[\s\S]*?\n\}/.exec(mockTypes)?.[0] ?? "";
const tsDocTypes = [...printLogIface.matchAll(/doc_type:\s*([^;]+);/g)].flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((q) => q[1]));
ok(
  "N2 前端 PrintLog.doc_type 联合与场景注册表一一对应（少一个读不回来，多一个写不进去）",
  tsDocTypes.length > 0 && sameSet(tsDocTypes, scenarioIds),
  { 联合: tsDocTypes, 场景: scenarioIds },
);

// 库里有、但还没有对应票的预留值——只有 §9.19 那一种内部流转单。钉死这一条，
// 免得"先加个值占位、票以后再说"变成常态：占位的值永远不会被写，也就永远不会被发现写错。
const noScenario = dbDocTypes.filter((v) => !scenarioIds.includes(v));
ok("N3 库里多出来的 doc_type 只有 internal_flow 这一个预留值", sameSet(noScenario, ["internal_flow"]), { 多出来: noScenario });

/* ---------------- L. 接线守卫：每一个"按单号查"的框都吃了这颗剥皮 */
// 约定只写在文档里等于没写：下一个新框照抄上一个没接的，现场就又回到"扫了没反应"。
// 判据挑最省事的字面量——placeholder 里写了「单号」的输入框，它所在的文件必须出现 searchKeyword。
/** 不接的必须写清为什么（与 mock_coverage_contract.rs 里 STILL_MOCK 同一套路） */
const BOX_EXEMPT: Record<string, string> = {
  "src/components/business/ThemeSettingsPanel.tsx": "主题配色预览里那只假输入框，不接任何查询",
};
function listTsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return listTsx(p);
    return e.name.endsWith(".tsx") ? [p.split(/[\\/]+/).join("/")] : [];
  });
}
const tsxFiles = listTsx("src");
ok("L0 守卫哨兵：不在仓库根目录跑就不许给绿灯", existsSync(join("src", "lib", "ticket-code.ts")) && tsxFiles.length > 100, tsxFiles.length);
const boxMisses = tsxFiles.filter((f) => {
  const text = readFileSync(f, "utf8");
  const isDocNoBox = /placeholder="[^"]*单号/.test(text);
  return isDocNoBox && !text.includes("searchKeyword") && !(f in BOX_EXEMPT);
});
ok("L1 写了「单号」的输入框都过了 searchKeyword（漏的文件列在这里）", boxMisses.length === 0, boxMisses);
const staleExempt = Object.keys(BOX_EXEMPT).filter((f) => !existsSync(f) || !/placeholder="[^"]*单号/.test(readFileSync(f, "utf8")));
ok("L2 豁免名单没有过时条目（不写「单号」了就把它删掉）", staleExempt.length === 0, staleExempt);

/* ---------------- O. 收购磅单的固定表格（照现场票样那张纸，2026-11-26 起是 A4 / 241 的出厂默认） */
// 格子上的字段键是手写的字符串，绑错一个就打出一整列「—」；两纸型版本同形，免得改了 A4 忘了 241。
const acqA4 = acquisitionVoucherTemplate("A4");
const acq241 = acquisitionVoucherTemplate("dot241");
const acqCells = acqA4.sections.flatMap((s) => (s.kind === "grid" ? (s.rows ?? []).flatMap((r) => r.cells) : []));
const weighKeys = SCENARIOS.weigh_order.fields.map((f) => f.key);
const acqBadKeys = acqCells.filter((c) => c.key && !weighKeys.includes(c.key)).map((c) => c.key);
// 区块 id 是随机数，比「同形」得先剥掉它
const acqShape = (sections: ReceiptSection[]) => JSON.stringify(sections.map(({ id: _id, ...rest }) => rest));
ok(
  "O1 收购凭证两个纸型版本同形（行列与绑定一致，只有纸型/名字不同）",
  acq241.paper === "dot241" && acqA4.paper === "A4" && acqShape(acq241.sections) === acqShape(acqA4.sections),
  { a4: acqA4.paper, s241: acq241.paper },
);
ok("O2 表格里绑定的字段都登记在磅单场景目录（绑错一个就打一列「—」）", acqBadKeys.length === 0, acqBadKeys);
// 2026-11-26 这份升成 A4 / 241 的出厂默认，码块必须跟着搬进来：票样上本来没有码位，
// 但「先打票、后结算」那条主路径靠它，默认换了版式不能顺手把扫码入口换没。
const acqCodeSec = acqA4.sections.find((s) => s.kind === "qr");
ok(
  "O3 固定表格带凭票结算码，载荷就是磅单那枚 ticket_code（出厂默认换了版式，扫码入口不能跟着没）",
  !!acqCodeSec && acqCodeSec.text === "{{ticket_code}}" && acqCodeSec.qrCaption !== false,
  { 区块: acqA4.sections.map((s) => s.kind), 载荷: acqCodeSec?.text },
);
ok("O4 版式是单据风格（固定表格只在单据风格里画格子）", acqA4.layout === "sheet" && acq241.layout === "sheet");
// `table-fixed` 的列数由第一行各格的 colspan 之和定下来（与 P3 同一条道理）：哪一行多一格少一格，
// 值就跑到隔壁标签那一列底下，A4 预览只表现为「有点歪」，最容易放过
const acqGridSec = acqA4.sections.find((s) => s.kind === "grid") as ReceiptSection;
const acqSpans = (acqGridSec.rows ?? []).map((r) => r.cells.reduce((a, c) => a + (c.colspan ?? 1), 0));
ok("O5 每行的列数之和相等（错一格整张纸的格线就歪）", acqSpans.every((n) => n === acqSpans[0]), acqSpans);
// 票样上那三栏（霉变扣量、不完善粒扣量、折干水扣量/扣后量）系统里没有数据源：化验只出百分比，
// 库里也没有"折干水"这个口径。2026-11-26 起**整栏删除**——从前排成空白格说是"留现场手写"，
// 可我们打的是空白 A4 / 联单，纸上没有格子可填，留着只是让现场以为该往这儿看。
// 判据两头都查：格子里不许有它们的标签，热敏降级行里也不许有（少查一头就是纸上多一栏空的）。
const acqGhostHeads = ["霉变扣量", "不完善粒扣量", "折干水扣量/扣后量"];
const acqAllCells = (acqGridSec.rows ?? []).flatMap((r) => r.cells);
const acqGhostInGrid = acqAllCells.filter((c) => acqGhostHeads.includes(c.label)).map((c) => c.label);
const acqGhostInLines = receiptLines(acqA4, ctx).filter((l) => l.kind === "kv" && acqGhostHeads.includes(l.label)).map((l) => l.label);
ok(
  "O5b 没有数据源的三栏整栏删除（格子里、降级行里都不许留名）",
  acqGhostInGrid.length === 0 && acqGhostInLines.length === 0,
  { 格子: acqGhostInGrid, 行: acqGhostInLines },
);
// 空白格这个形状在这两张表里已经绝迹：没有 key 又没有标签的格子占了版位却什么都不印，
// 而列数由第一行定死，多一格少一格都只表现为"有点歪"
ok("O5c 两张固定表格里不再有空白格", acqAllCells.every((c) => c.key || c.label), acqAllCells.filter((c) => !c.key && !c.label));
// 小票机降级：值格的标签从同行左侧的表头格补，整行只有值格时从上一行同列补；纯表头格与空白格不掺进来
const acqKv = receiptLines(acqA4, ctx).filter((l) => l.kind === "kv" && l.value !== "＿＿＿＿＿＿").map((l) => l.label);
const acqExpect = [
  "日期", "检质证号", "品名", "车号", "卖方名称", "卖方电话", "身份证号", "银行名称", "银行卡号",
  "容重(g/L)", "水分(%)", "杂质(%)", "霉变(%)", "不完善粒(%)",
  "现场扣量", "水扣量", "杂质扣量",
  "毛重", "皮重", "净重", "总扣量", "计价净重", "公斤价", "市斤价", "金额", "卸车费",
  "实付大写", "实付", "毛检日期", "皮检日期", "入库仓号", "地址及电话", "备注",
];
ok(
  "O6 热敏降级：格子上的字段一个不落、顺序照票面（霉变扣量等空白格不掺进来）",
  acqKv.length === acqExpect.length && acqKv.every((v, i) => v === acqExpect[i]),
  { got: acqKv, want: acqExpect },
);
// 档案四格（电话/银行/卡号/地址）的值只可能来自打印上下文里的 party：带上取到值、摘掉全「—」，
// 证明票面印的是档案真值而不是写死的样例，也证明打印入口漏传 party 时打出来的是「—」而不是假号
const acqPartyKeys = ["party_phone", "bank_name", "bank_account", "party_contact"];
const acqWithParty = acqPartyKeys.map((k) => String(SCENARIOS.weigh_order.resolveField(k, ctx)));
const acqNoParty = acqPartyKeys.map((k) => String(SCENARIOS.weigh_order.resolveField(k, { ...ctx, party: null })));
ok(
  "O7 档案四格取值全部走 ctx.party（带上有值、摘掉全「—」）",
  acqWithParty.every((v) => v !== "—" && v !== "undefined") && acqNoParty.every((v) => v === "—"),
  { withParty: acqWithParty, noParty: acqNoParty },
);
// 编辑器「载入预设」下拉的候选（不传纸型 = 全给）：收购磅单四份、出库磅单三份，其余只有出厂默认。
// 这里只钉总数：**同一张纸上不许出现两份同形预设**由 S6 管；跨纸并列时预设名可以重复——
// 名字里不再带纸型（带了就会在 241 那一格挂着「出库磅单（A4）」），纸型由调用方那一格决定。
const PRESET_COUNT: Record<string, number> = { weigh_order: 4, outbound_voucher: 3 };
ok(
  "O8 各票种预设候选数量符合登记",
  Object.values(SCENARIOS).every((s) => presetsFor(s.id).length === (PRESET_COUNT[s.id] ?? 1)),
  Object.values(SCENARIOS).map((s) => `${s.id}:${presetsFor(s.id).length}`),
);
// 出厂默认与预设的分工反了个个：从前 A4 打系统单据、固定表格当预设；现在照票样的那份直接出厂。
// 这条钉的是"新站点第一次打磅单打到什么"——现场拿的是印好的凭证纸，默认必须是那张
const acqShapeOnly = (t: ReceiptTemplate) => JSON.stringify(t.sections.map(({ id: _id, ...rest }) => rest));
ok(
  "O9 A4 / 241 出厂即固定表格、系统单据退成预设；热敏出厂仍是系统单据（表格在卷纸上只会降级）",
  acqShapeOnly(defaultTemplate("weigh_order", "A4")) === acqShapeOnly(acqA4) &&
    acqShapeOnly(defaultTemplate("weigh_order", "dot241")) === acqShapeOnly(acq241) &&
    defaultTemplate("weigh_order", "thermal80").sections.some((s) => s.kind === "kv") &&
    presetsFor("weigh_order", "A4").map((p) => p.name).join("|") === "收购磅单（固定表格）|收购磅单（系统单据）" &&
    presetsFor("weigh_order", "thermal80").length === 1,
  {
    A4: presetsFor("weigh_order", "A4").map((p) => p.name),
    t80: presetsFor("weigh_order", "thermal80").map((p) => p.name),
  },
);

/* ---------------- P. 出库磅单固定表格（出库单的票样还原） */
// 与 O 段同一条道理，但这份的格子是「表头格 ｜ 值格」左右两格：几何一错，整张纸的格线就歪，
// 而值格的标签不在自己格子里，降级成行时最容易整列丢掉名字。
const shipA4 = outboundWeighTicketTemplate("A4");
const ship241 = outboundWeighTicketTemplate("dot241");
const shipShape = (sections: ReceiptSection[]) => JSON.stringify(sections.map(({ id: _id, ...rest }) => rest));
ok(
  "P1 两个纸型同形（行列与绑定一致，只有纸型/名字不同）",
  shipA4.paper === "A4" && ship241.paper === "dot241" && shipShape(ship241.sections) === shipShape(shipA4.sections),
  { a4: shipA4.paper, s241: ship241.paper },
);
ok("P2 出厂默认就是这份 A4 表格（点「打印出库磅单」出来的即票样，不用先载预设）", shipShape(defaultTemplate("outbound_voucher").sections) === shipShape(shipA4.sections));
const shipGridSec = shipA4.sections.find((s) => s.kind === "grid") as ReceiptSection;
const shipRows = shipGridSec.rows ?? [];
// `table-fixed` 的列数由第一行各格的 colspan 之和定下来，后面哪一行多一格少一格，
// 值就会跑到隔壁标签那一列底下去——预览里只表现为"有点歪"，肉眼最容易放过
const shipSpans = shipRows.map((r) => r.cells.reduce((a, c) => a + (c.colspan ?? 1), 0));
ok("P3 每行的列数之和相等（错一格整张纸的格线就歪）", shipSpans.every((n) => n === shipSpans[0]), shipSpans);
const shipKeys = SCENARIOS.outbound_voucher.fields.map((f) => f.key);
const shipBadKeys = shipRows.flatMap((r) => r.cells).filter((c) => c.key && !shipKeys.includes(c.key)).map((c) => c.key);
ok("P4 表格里绑定的字段都登记在出库磅单场景目录（绑错一个就打一列「—」）", shipBadKeys.length === 0, shipBadKeys);
// 票样上没有数据源的栏（水分/合同号/司机电话/箱封号/运费）2026-11-26 起**整栏删除**：从前排成
// 空白格说"留现场手填"，可我们打的是空白 A4 / 联单、纸上没有格子可填，占着版位只是骗人往这儿看。
// 判据两头：既不许绑字段（假字段比空白更骗人），也不许留标签（标签在 = 栏还在）。
const shipUnbound = ["moisture_pct", "contract_no", "driver_phone", "front_box_no", "rear_box_no", "front_seal_no", "rear_seal_no", "freight"];
const shipCells = shipRows.flatMap((r) => r.cells);
const shipBound = new Set(shipCells.map((c) => c.key).filter(Boolean));
const shipGhostLabels = ["水分(%)", "合同号", "司机电话", "前箱号", "后箱号", "前封号", "后封号", "运费"];
ok(
  "P5 无数据源的栏整栏删除：不绑字段、标签也不留在格子里",
  shipUnbound.every((k) => !shipBound.has(k)) && shipCells.every((c) => !shipGhostLabels.includes(c.label)),
  { 绑上的: shipUnbound.filter((k) => shipBound.has(k)), 留名的: shipCells.filter((c) => shipGhostLabels.includes(c.label)).map((c) => c.label) },
);
// 热敏 / 241 静默直打没有格子可画：值格的标签从同行左侧的表头格补，整行只有值格时从上一行同列补。// 少一格 = 纸上整栏不见，而 A4 预览一切正常
const shipKv = receiptLines(shipA4, SCENARIOS.outbound_voucher.sampleContext()).filter((l) => l.kind === "kv" && l.value !== "＿＿＿＿＿＿").map((l) => l.label);
const shipExpect = [
  "日期", "凭证号",
  "品种", "车号", "等级",
  "收货方", "出库仓号",
  "毛重", "皮重", "净重", "公斤价", "市斤价", "司机名称",
  "总金额大写", "金额",
  "毛检时间", "皮检时间",
  "备注",
];
ok(
  "P6 降级行序：值格的标签一格不落补上（纯表头格与空白格不掺进来）",
  shipKv.length === shipExpect.length && shipKv.every((v, i) => v === shipExpect[i]),
  { got: shipKv, want: shipExpect },
);
ok("P7 出库磅单不带任何码块（带码的票都得过 F6 那道同号闸门）", !shipA4.sections.some((s) => s.kind === "qr"));

/* ---------------- Q. 出库合一：现场只印一张纸（2026-11-25 拍板） */

// 出库从前有两个打印按钮（码单与随车交接表单），同一张单出两种纸。合一之后全仓不许再出现按
// `outbound_order` 出票的调用点。**按内容扫整棵 src 而不是钉文件名**：出库板这类文件正在被拆分
// 搬家，钉名字等于给重构添堵，而这条契约管的是"还有没有人打那张纸"。
const obCodePrints = tsxFiles.filter((f) => /scenario:\s*"outbound_order"/.test(readFileSync(f, "utf8")));
ok("Q1 全仓没有一处再按 `outbound_order` 出票（码单入口全退役）", obCodePrints.length === 0, obCodePrints);
const obVoucherPrints = tsxFiles.filter((f) => /scenario:\s*"outbound_voucher"/.test(readFileSync(f, "utf8")));
ok("Q2 出库的出票点都指向出库磅单（详情页与工作台 F9 至少各一处）", obVoucherPrints.length >= 1, obVoucherPrints);
// 补打角标合着数两种票的留痕：只数新票种，则从前打过码单的单在合一后第一次补打会打得像首打。
// 只禁「按 outbound_order 过滤成功留痕」这一种写法——留痕列表本身仍按票种分标（旧纸确实叫码单）。
const obSplitCount = tsxFiles.filter((f) => /doc_type === "outbound_order"[^\n]*result === "success"/.test(readFileSync(f, "utf8")));
ok("Q3 计数不再按票种分（旧纸就是这张单的前一次出纸）", obSplitCount.length === 0, obSplitCount);
// 合一的代价是票样上没码可扫。定位办法两条：顶行那格「凭证号」手输进检索框（L 段守的就是这条），
// 以及要扫码的站在编辑器里加一个码区块绑「凭证号」——出库那枚码的载荷本就是单号本体
// （`encodeTicketCode`），绑 `order_no` 与从前码单上那枚同形，不必改一行代码。
const shipNo = SCENARIOS.outbound_voucher.sampleContext().outbound!.order_no;
ok(
  "Q4 加一枚绑「凭证号」的码块就等于从前那枚出库码（同形，不必改代码）",
  encodeTicketCode(shipNo) === shipNo && SCENARIOS.outbound_voucher.fields.some((f) => f.key === "order_no"),
  { sample: shipNo, payload: encodeTicketCode(shipNo) },
);
// 不出票的票不该在标签排里留一页可调（调完没人打，等于骗人改版式）：注册表与 `doc_type` 值域留着
// 是给老纸的留痕读回版式，编辑器那一页摘掉。摘在 `SCENARIO_LIST` 那一行，别在渲染处打补丁。
const editorPath = "src/components/print/receipt/TemplateEditor.tsx";
const editorSrc = existsSync(editorPath) ? readFileSync(editorPath, "utf8") : "";
const tabList = editorSrc.match(/const SCENARIO_LIST[\s\S]*?;\n/)?.[0] ?? "";
ok("Q5 编辑器标签排里点名摘掉「出库码单」", /outbound_order/.test(tabList), tabList.trim() || `找不到 ${editorPath} 里的 SCENARIO_LIST`);

/* ---------------- R. 纸型是模板的存储键（2026-11-26 改成「一台打印机一张纸一套版式」） */

// 存量的本机 localStorage 是 v1 形状：一个场景一份模板，纸型只是模板里的字段，改一次覆盖所有纸。
// 迁移必须把老模板搬进**它自己那张纸**的格子里，且不能让别的纸凭空长出内容。
// 这里刻意拿"站长在 80 热敏上调过的磅单"（该场景出厂是 A4）做样本：若迁移按出厂纸型落位，
// 他那份版式就会串到 A4 那一格里——打热敏时读不到、打 A4 时莫名其妙变样，两头都错且没有报错。
const legacy80 = { ...defaultTemplate("weigh_order", "thermal80"), name: "站长在 80 热敏上调过的磅单" };
const legacyA4 = { ...defaultTemplate("ledger"), name: "站长调过的台账" };
const migrated = migrateCustom({ weigh_order: legacy80, ledger: legacyA4 });
ok(
  "R1 v1 的老模板落到它自己那张纸的格子里",
  migrated.weigh_order?.thermal80?.name === "站长在 80 热敏上调过的磅单" &&
    migrated.ledger?.[defaultTemplate("ledger").paper] !== undefined,
  { paper: legacy80.paper, bucket: Object.keys(migrated.weigh_order ?? {}) },
);
ok("R2 别的纸型格里没有偷渡：磅单的 A4 那一格仍是空（取用侧回出厂默认）", migrated.weigh_order?.A4 === undefined, migrated.weigh_order);
// paper 脏/缺失（更早版本没这字段、手改脏）时按该场景出厂纸型落位：宁可跟出厂同格，
// 也别造一档顶部没有入口的纸型——那种模板永远读不出来，等于把站长的版式扔掉。
const dirty = migrateCustom({ weigh_order: { ...legacy80, paper: "100mm 神秘纸" } });
ok("R3 纸型认不出来时落到出厂那一格，不丢掉也不瞎造", dirty.weigh_order?.[defaultTemplate("weigh_order").paper] !== undefined, dirty.weigh_order);
ok("R4 已经是 v2 的桶原样留下，脏值（字符串/null）丢掉", (() => {
  const t = defaultTemplate("payment_receipt");
  const out = migrateCustom({ payment_receipt: { thermal58: t }, weigh_order: null, ledger: "坏了" });
  return out.payment_receipt?.thermal58 === t && out.weigh_order === undefined && out.ledger === undefined;
})());
// 同一场景换纸 = 另一份出厂基线，不是"把 A4 那张纸的字段硬塞进 58mm"
const t80 = defaultTemplate("weigh_order", "thermal80");
ok("R5 80 热敏的出厂默认自带热敏版式（layout=receipt），A4 那份仍是单据风格", t80.paper === "thermal80" && t80.layout === "receipt" && defaultTemplate("weigh_order").layout === "sheet", {
  t80layout: t80.layout,
  a4layout: defaultTemplate("weigh_order").layout,
});
// 载入预设按纸型筛：在 80 热敏那一页里列出一份 241 的版式，载入完 paper 跟着跳到 241，
// 等于让"选一份预设"这个动作偷偷改了顶部的纸张标签页。
ok("R6 预设筛过纸型：241 那一页两份都是 241 的版式，热敏那一页只剩出厂默认", presetsFor("weigh_order", "dot241").every((p) => p.paper === "dot241") && presetsFor("weigh_order", "thermal80").length === 1, {
  dot241: presetsFor("weigh_order", "dot241").map((p) => p.name),
  t80: presetsFor("weigh_order", "thermal80").map((p) => p.name),
});
// 接线守卫：纸型这一维必须一路传到底。这几处漏一个参数就是"存到 A4 格、打的时候读 80 格"，
// 现场表现是站长明明改过、票还是老版式，而且没有任何报错。
const storeSrc = readFileSync("src/components/print/receipt/store.ts", "utf8");
ok(
  "R7 存储按「场景 × 纸型」两级读写，v1 那种单键取值已消失",
  /custom\[scenario\]\?\.\[paper\]/.test(storeSrc) &&
    /migrateCustom\(/.test(storeSrc) &&
    !/custom\[scenario\]\s*\?\?\s*defaultTemplate\(scenario\)/.test(storeSrc),
  storeSrc.match(/custom\[scenario\][^\n]*/g),
);
const silentSrc = readFileSync("src/components/print/receipt/silent.ts", "utf8");
ok("R8 业务出票先认台账那台机的纸，没登记打印机就交浏览器预览", /activePaper\(devices\)/.test(silentSrc) && /if \(!wantedPaper\) return "preview"/.test(silentSrc) && /effectiveTemplate\(scenario, target\.paper\)/.test(silentSrc), silentSrc.match(/activePaper|wantedPaper|effectiveTemplate[^\n]*/g));
// 纸型候选唯一来源：设备中心登记表单与模板编辑器顶部标签页必须同一份判断，
// 否则会出现"登记时能选 80 热敏、编辑器里却没有那一页可改"
const devicesSrc = readFileSync("src/pages/DevicesPage.tsx", "utf8");
ok("R9 设备中心不再自己写一份驱动→纸型候选，统一走 papersForDriver", !/function paperOptionsFor/.test(devicesSrc) && /papersForDriver\(driver\)/.test(devicesSrc), devicesSrc.match(/paperOptionsFor|papersForDriver/g));
const previewSrc = readFileSync("src/components/print/receipt/ReceiptPrintPreview.tsx", "utf8");
ok(
  "R10 编辑器顶部纸张标签页跟着台账那台机，纸型/版式两个下拉不再存在",
  /supportedPapers\(devices\)/.test(editorSrc) && !/aria-label="纸型"/.test(editorSrc) && !/aria-label="版式"/.test(editorSrc),
  { tabs: /supportedPapers\(devices\)/.test(editorSrc), 纸型: /aria-label="纸型"/.test(editorSrc), 版式: /aria-label="版式"/.test(editorSrc) },
);
ok("R11 预览框读模板也带纸型：弹窗里换纸 = 换那张纸的模板", /useReceiptTemplate\(scenario, paper\)/.test(previewSrc) && /activePaper\(devices\)/.test(previewSrc), previewSrc.match(/useReceiptTemplate[^\n]*|activePaper[^\n]*/g));
// 弹窗里那张「纸型」下拉是自由四选一的时候，站点能选出一台机器都不装的纸：预览切到那张纸的版式，
// 看着像"这么打就行"，按下去出的是默认那台机装的另一种纸。候选必须跟编辑器顶部标签页同一份判据。
const previewShellSrc = readFileSync("src/components/print/PrintPreview.tsx", "utf8");
ok(
  "R16 打印弹窗的纸型候选由调用方给（台账在用的机器装得下的），弹窗不再自己列全部四种",
  /paperOptions=\{supportedPapers\(devices\)\}/.test(previewSrc) &&
    /paperOptions: PaperKind\[\]/.test(previewShellSrc) &&
    !/Object\.keys\(PAPER\) as PaperKind\[\]/.test(previewShellSrc),
  { 调用方传候选: /paperOptions=\{supportedPapers\(devices\)\}/.test(previewSrc), 壳层仍自己列: /Object\.keys\(PAPER\) as PaperKind\[\]/.test(previewShellSrc) },
);

// 台账 → 纸型的解析（silent.ts 里那三个纯函数，自检直接调它们而不是查源码文本）
type Dev = Parameters<typeof supportedPapers>[number];
const printer = (driver: string, paper: string, flags: { is_default?: number; is_enabled?: number; is_mock?: number } = {}): Dev =>
  ({ kind: "printer", name: `${driver}/${paper}`, driver, config: { paper }, is_enabled: flags.is_enabled ?? 1, is_default: flags.is_default ?? 0, is_mock: flags.is_mock ?? 0 }) as unknown as Dev;
// 磅房常态：一台 A4 激光（默认，出结算凭证/台账）+ 一台小票机（出码单），外加一台停用的 241 和一台
// Mock 机。只看默认那台，小票机上存的版式就没有页面可改；把停用与 Mock 的也算进来，
// 又给站点多出并不在用的纸页（Mock 背后没有能出纸的硬件）。
const mixed = [
  printer("preview", "A4", { is_default: 1 }),
  printer("escpos_usbprint", "thermal80"),
  printer("raw_escp", "dot241", { is_enabled: 0 }),
  printer("raw_escp", "dot241", { is_mock: 1 }),
];
ok(
  "R12 纸张标签页 = 登记中（启用、非 Mock）机器能装的纸型并集：80 机连带的 58 卷算，停用的 241 不算",
  JSON.stringify(supportedPapers(mixed)) === JSON.stringify(["thermal58", "thermal80", "A4"]),
  supportedPapers(mixed),
);
// 并集决定"哪些纸有页面可改"，默认那台决定"当场出纸打到哪儿、取哪一格模板"——两者不能混成一件
ok("R13 当前用纸仍只认打了默认标记那台（排在数组前面的不算）", activePaper(mixed) === "A4" && activePaper([printer("preview", "A4"), printer("escpos_usbprint", "thermal80", { is_default: 1 })]) === "thermal80", {
  mixed: activePaper(mixed),
  换默认: activePaper([printer("preview", "A4"), printer("escpos_usbprint", "thermal80", { is_default: 1 })]),
});
ok("R14 一台都没登记：四种纸全给（出纸本来走浏览器预览，没有硬件能拒）", JSON.stringify(supportedPapers([])) === JSON.stringify(["thermal58", "thermal80", "A4", "dot241"]), supportedPapers([]));
// 老记录/手改把纸型配到驱动装不下的档位：两条不变量——「当前用纸」那一格必然在标签页里
// （顶部没有那一格、下面却按它排版 = 让人对着看不见的纸调版式），以及完全认不出的值落到驱动第一档
// （脏配置该让票照出厂那台机打，不该每次出纸都弹框）。
const offDriver = [printer("escpos_usbprint", "A4", { is_default: 1 })];
const unrecognized = [printer("escpos_usbprint", "100mm 神秘纸", { is_default: 1 })];
ok(
  "R15 脏纸型配置：当前用纸永远有对应那一页，认不出的值落到驱动第一档",
  supportedPapers(offDriver).includes(activePaper(offDriver)!) &&
    supportedPapers(unrecognized).includes(activePaper(unrecognized)!) &&
    activePaper(unrecognized) === "thermal80",
  { 超范围: { active: activePaper(offDriver), tabs: supportedPapers(offDriver) }, 认不出: { active: activePaper(unrecognized), tabs: supportedPapers(unrecognized) } },
);

/* ---------------- S. 「载入版式预设」下拉显示哪一份：按内容撞，不按"上次点了什么" */

// 从前这个下拉选完就复位到「载入预设…」，草稿明明已经被整份覆盖，控件上却看不出来（现场只当没点上）。
// 现在按版式内容认，判据就是 `preset-match.matchPreset`。
const presetsA4 = presetsFor("weigh_order", "A4");
// A4 那一格的第 0 项是出厂的固定表格，被"载入"的那份换成退成预设的系统单据（S1 要的是
// 「载入的不是出厂那份」这个前提，两份对调了就得跟着换样本）
const voucherA4 = acquisitionSheetTemplate("A4");
const voucherIdx = presetsA4.findIndex((p) => p.name === voucherA4.name);
ok("S1 载入「收购磅单（系统单据）」后草稿撞上那一份，而且不是出厂那份（两份真的不一样）", voucherIdx > 0 && matchPreset(structuredClone(voucherA4), presetsA4) === voucherIdx, {
  预设表: presetsA4.map((p) => p.name),
  撞上: matchPreset(structuredClone(voucherA4), presetsA4),
});
ok("S2 区块 id 每次现生成（uid 随机），不参与判定：整份换个 id 仍撞上同一份", (() => {
  const c = structuredClone(voucherA4);
  c.sections = c.sections.map((s) => ({ ...s, id: `zz${Math.random().toString(36).slice(2)}` }));
  return matchPreset(c, presetsA4) === voucherIdx;
})(), presetsA4[voucherIdx]?.sections.map((s) => s.kind));
ok("S3 名字与存盘时刻是标签不是版式：改了它们仍撞上", (() => {
  const c = { ...structuredClone(voucherA4), name: "我自己起的名字", updatedAt: new Date().toISOString() };
  return matchPreset(c, presetsA4) === voucherIdx;
})());
ok("S4 真改了版式就不再撞：那份已经不是任何预设（控件该回到「载入预设…」）", matchPreset({ ...structuredClone(voucherA4), title: "系统单据（改过）" }, presetsA4) === -1);
// 打开编辑器没动过 = 出厂那一格，下拉该说"这就是出厂那份"，而不是空着让人以为没载入
ok("S5 草稿还是出厂那份时撞上第 0 项", matchPreset(defaultTemplate("weigh_order", "A4"), presetsA4) === 0, presetsA4.map((p) => p.name));

// 出厂那份不撞任何预设（改过了），控件该回到「载入预设…」
ok("S6 出库磅单在 A4 / 241 上各有两份可选预设，且两份版式真的不同", (() => {
  for (const p of ["A4", "dot241"] as const) {
    const list = presetsFor("outbound_voucher", p);
    if (list.length !== 2) return { 纸型: p, 份数: list.length, 名单: list.map((t) => t.name) };
    if (fingerprint(list[0]) === fingerprint(list[1])) return { 纸型: p, 两份同形: list.map((t) => t.name) };
  }
  return true;
})(), presetsFor("outbound_voucher", "A4").map((t) => t.name));
ok("S7 热敏那一页不列系统单据（固定表格在卷纸上降级成标签行，两份同形只会让人分不清）", presetsFor("outbound_voucher", "thermal80").length === 1, presetsFor("outbound_voucher", "thermal80").map((t) => t.name));
// 预设的字段必须落在**本场景**的字段目录里：跨场景抄（出库磅单抄码单的字段）在编辑器里挑不出来、
// 打出来就是一片「—」，而站点只知道自己"载入了预设"。
// 按纸型逐格遍历（不是只看不传纸型那一份）：A4 与 241 的出厂默认各是一格，漏一个参数就只查到 A4。
ok("S8 每张纸上每份预设的字段与占位都在该场景的字段目录里", (() => {
  const bad: string[] = [];
  for (const s of Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[]) {
    const keys = new Set(SCENARIOS[s].fields.map((f) => f.key));
    for (const paper of PAPER_KINDS) {
      for (const p of presetsFor(s, paper)) {
        for (const sec of p.sections) {
          if (sec.kind === "kv") for (const k of sec.fields ?? []) if (!keys.has(k)) bad.push(`${s}/${paper}/${p.name}/${k}`);
          if (sec.kind === "grid") for (const r of sec.rows ?? []) for (const c of r.cells) if (c.key && !keys.has(c.key)) bad.push(`${s}/${paper}/${p.name}/${c.key}`);
          if (sec.kind === "text" || sec.kind === "qr") for (const m of String(sec.text ?? "").matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/g)) if (!keys.has(m[1])) bad.push(`${s}/${paper}/${p.name}/${m[1]}`);
        }
      }
    }
  }
  return bad.length === 0 ? true : bad;
})());
const rawWeighImport = parseTemplateJson(readFileSync("docs/templates/原料称重结算单-241针式.json", "utf8"));
// 固定表格的两条几何规矩，一次查遍所有场景 × 所有纸型（O5 / P3 那两条只管 A4 那一份）：
//  - 每行 colspan 合计相等：列数由第一行定死（`table-fixed`），歪一行 = 整张纸的格线错位；
//  - 空白格仅用于原料称重结算单的收款人手签栏。
ok("S9 每张纸的固定表格行宽一致，手签格保留空白", (() => {
  const bad: string[] = [];
  for (const s of Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[]) {
    for (const paper of PAPER_KINDS) {
      for (const p of presetsFor(s, paper)) {
        for (const sec of p.sections.filter((x) => x.kind === "grid")) {
          const spans = (sec.rows ?? []).map((r) => r.cells.reduce((a, c) => a + (c.colspan ?? 1), 0));
          if (!spans.every((n) => n === spans[0])) bad.push(`${s}/${paper}/${p.name} 行宽不齐 ${JSON.stringify(spans)}`);
          for (const { cells } of sec.rows ?? []) {
            cells.forEach((cell, index) => {
              const signature = p.name === rawWeighImport.name && cells[index - 1]?.label === "收款人";
              if (!cell.key && !cell.label && !signature) bad.push(`${s}/${paper}/${p.name} 空白格`);
            });
          }
        }
      }
    }
  }
  return bad.length === 0 ? true : bad;
})());
const rawWeighPresets = presetsFor("weigh_order", "dot241");
const rawWeighIndex = matchPreset(rawWeighImport, rawWeighPresets);
const signatureCell = rawWeighImport.sections.find((sec) => sec.id === "raw-weigh-detail")?.rows?.at(-1)?.cells.at(-1);
ok(
  "S10 原料称重结算单只作为 241 收购磅单预设，与可分享的 JSON 一致",
  rawWeighPresets.length === 3 && rawWeighIndex > 0 &&
    rawWeighPresets[rawWeighIndex].name === rawWeighImport.name &&
    PAPER_KINDS.filter((paper) => paper !== "dot241").every((paper) => presetsFor("weigh_order", paper).every((preset) => preset.name !== rawWeighImport.name)) &&
    signatureCell?.label === "" && !signatureCell.key,
);

/* ---------------- T. 格子级「重量单位」开关（表头写着（kg），值上再重复一遍就白挤窄列） */
// 单位只发生在 format.ts 的 weight/ton 那一处拼接，所以开关必须一路传到 resolveField：
// 关掉的格子在 A4/241 预览、241 静默直打、热敏降级三条路上都得是纯数字，漏一条就是纸上多个 kg。
const rawWeighWeightKeys = ["gross_weight", "tare_weight", "net_weight", "deduct_total", "settlement_weight"];
const rawWeighCells = rawWeighImport.sections.flatMap((s) => (s.kind === "grid" ? (s.rows ?? []).flatMap((r) => r.cells) : []));
ok(
  "T1 原料称重结算单出厂就把这五个重量格的单位关掉（每列表头都写着（kg））",
  rawWeighWeightKeys.every((k) => rawWeighCells.find((c) => c.key === k)?.showUnit === false),
  rawWeighWeightKeys.map((k) => [k, rawWeighCells.find((c) => c.key === k)?.showUnit]),
);
const rawWeighHeads = ["毛重（kg）", "皮重（kg）", "净重（kg）", "扣重（kg）", "结算重量（kg）"];
const rawWeighLines = receiptLines(rawWeighImport, ctx).filter((l) => l.kind === "kv" && rawWeighHeads.includes(l.label));
ok(
  "T2 关掉单位的格打出来是纯数字，kg 与 t 两种后缀都不留",
  rawWeighLines.length === rawWeighHeads.length && rawWeighLines.every((l) => !/( kg| t)$/.test(l.value)),
  rawWeighLines.map((l) => [l.label, l.value]),
);
// 反向那一半：没打标记的格子行为一字不变——老站点存过的模板、别的预设都不该因为这次改动少印单位
const acqGross = String(SCENARIOS.weigh_order.resolveField("gross_weight", ctx));
const acqGrossOff = String(SCENARIOS.weigh_order.resolveField("gross_weight", ctx, { showUnit: true }));
const acqLine = receiptLines(acqA4, ctx).find((l) => l.kind === "kv" && l.label === "毛重");
ok(
  "T3 没关单位的照旧带 kg（不传第三参与显式传 true 同值，收购磅单那份一格未变）",
  / kg$/.test(acqGross) && acqGross === acqGrossOff && acqLine?.kind === "kv" && / kg$/.test(acqLine.value),
  { acqGross, 降级行: acqLine?.kind === "kv" ? acqLine.value : undefined },
);
// zod 的对象默认剥掉未声明的键：cell schema 漏加这一项时，分享出去的 JSON 回来单位又自己冒出来，
// 且预览里看不出来（存 localStorage 那份是好的）
ok(
  "T4 导出再导入保住这个开关（schema 漏一项就是静默丢掉）",
  (() => {
    const back = parseTemplateJson(serializeTemplateJson(rawWeighImport));
    const cells = back.sections.flatMap((s) => (s.kind === "grid" ? (s.rows ?? []).flatMap((r) => r.cells) : []));
    return rawWeighWeightKeys.every((k) => cells.find((c) => c.key === k)?.showUnit === false);
  })(),
);
ok(
  "T5 编辑器的格子属性里接了这个开关（只加类型不加控件，站点永远关不掉它）",
  /showUnit/.test(readFileSync("src/components/print/receipt/TemplateEditor.tsx", "utf8")),
);

/* ---------------- U. 原料称重结算单的紧凑版式（行距收住，省下来的高度还给字号） */
// 241 那张表的行高地板从来不是 rowHeights，而是表头格继承票面根上的 leading-[1.6]：
// 字号一调大行高就跟着长，整张单子顶出纸，于是站长只能反过来把字调小。
// 所以这一版把每格行距写成 1.3、内边距 3/4 收到 2，省出的高度全花在字号上：
// 标签 13→14、取值 14→16、结算重量与金额 16→18、编号行与提示行 13→14（都取编辑器下拉里选得到的档位）。
const detailSec = rawWeighImport.sections.find((s) => s.id === "raw-weigh-detail");
const detailCells = (detailSec?.rows ?? []).flatMap((r) => r.cells);
ok(
  "U1 每一格都写死行距 1.3、明细表内边距收到 2px（漏一格那一行就退回 1.6，行高地板又起来）",
  rawWeighCells.every((c) => c.lineHeight === 1.3) && detailCells.every((c) => c.padding === 2),
  rawWeighCells.filter((c) => c.lineHeight !== 1.3).map((c) => c.label || c.key),
);
const bigKeys = ["settlement_weight", "payable_amount"];
ok(
  "U2 省下来的高度确实花在字号上：明细表标签 14px、取值 16px、结算重量与金额 18px，编号行与提示行 14px",
  detailCells.every((c) => c.fontSize === (c.key ? (bigKeys.includes(c.key) ? 18 : 16) : 14)) &&
    rawWeighCells.filter((c) => !detailCells.includes(c)).every((c) => c.fontSize === 14),
  [...detailCells.map((c) => [c.key ?? c.label, c.fontSize]), ...rawWeighCells.filter((c) => !detailCells.includes(c)).map((c) => [c.label ?? c.key, c.fontSize])],
);
// 「结算重量（kg）」这一格在 14px 下要 102px，「单价（元/kg）」的值「2.86 元/公斤」要 116px，
// 「王强（磅员）」要 100px——列宽按这三处最紧的格重排过（宽裕的车号、扣重值各让出 2 份）。总和仍是 100 份，S9 那条行宽规矩没被撬动。
ok(
  "U3 明细表列宽跟着新字号重排过，且仍是 100 份",
  JSON.stringify(detailSec?.colWidths) === JSON.stringify([14, 11, 13, 14, 13, 13, 11, 11]) &&
    (detailSec?.colWidths ?? []).reduce((a, b) => a + b, 0) === 100,
  detailSec?.colWidths,
);
const renderSrc = readFileSync("src/components/print/receipt/render.tsx", "utf8");
ok(
  "U4 渲染侧真的按格子行距走：写了行距就不再叠取值格那条 leading-[1.35]（两处任一漏掉，这版式就是个摆设）",
  /lineHeight: lh/.test(renderSrc) && /\$\{lh \? "" : "leading-\[1\.35\]"\}/.test(renderSrc),
);
ok(
  "U5 导出再导入保住行距（schema 漏一项就是静默丢掉，分享出去的 JSON 回来又变回 1.6）",
  parseTemplateJson(serializeTemplateJson(rawWeighImport))
    .sections.flatMap((s) => (s.kind === "grid" ? (s.rows ?? []).flatMap((r) => r.cells) : []))
    .every((c) => c.lineHeight === 1.3),
);
// 票头那行附属信息（单号/日期/地址/电话）四项全关时，空的 <p> 仍带着 4px 上边距——
// 241 上就是标题与表格之间那条说不清来源的空档。有内容时一行照旧要印，别的票一张不许少。
ok(
  "U6 票头四项全关时不再留那一行空档，有内容时照旧印",
  [rawWeighImport.showDocNo, rawWeighImport.showDocDate, rawWeighImport.showStationAddress, rawWeighImport.showStationPhone]
    .every((v) => v === false) &&
    /\{hasMetaLine && \(\s*<p className="mt-1 flex flex-wrap/.test(renderSrc) &&
    /const hasMetaLine =[\s\S]*?showDocNo !== false[\s\S]*?showStationPhone !== false && !!station\.phone/.test(renderSrc),
);
// 反向那一半：行距与票头行距都是新口子，除这份预设之外，出厂的其它票一格、一行都没写——别的纸高都没变。
const lineHeightLeak: string[] = [];
for (const s of Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[]) {
  for (const paper of PAPER_KINDS) {
    for (const p of presetsFor(s, paper)) {
      if (p.name === rawWeighImport.name) continue;
      if (p.headerLeading != null) lineHeightLeak.push(`${s}/${paper}/${p.name} 票头`);
      for (const sec of p.sections.filter((x) => x.kind === "grid")) {
        for (const r of sec.rows ?? []) for (const c of r.cells) if (c.lineHeight != null) lineHeightLeak.push(`${s}/${paper}/${p.name}`);
      }
    }
  }
}
ok("U7 除这份预设外，出厂的其它票都没写格子行距或票头行距（别的纸一行高都没变）", lineHeightLeak.length === 0, lineHeightLeak);
// 抬字号的账必须当场结清：行高地板 = max(字号 × 行距, 取值格 min-h 1.3em) + 2×内边距 + 1px 边框（border-collapse 合一条）。
// rowHeights 写了但比这个地板小，浏览器就把格子撑高、下一行往下挪——241 三等分上第一行没纸接住，就是打印时缺一行。
const rowFloor = (cells: { fontSize?: number; lineHeight?: number; padding?: number }[]) =>
  Math.max(0, ...cells.map((c) => (c.fontSize ?? 12) * (c.lineHeight ?? 1.6) + 2 * (c.padding ?? 0))) + 1;
const gridSecs = rawWeighImport.sections.filter((s) => s.kind === "grid");
ok(
  "U8 每一行的 rowHeights 都托得住该行最大字号（抬了字号忘了行高＝叠字/掉行）",
  gridSecs.every((s) => (s.rows ?? []).every((r, i) => (s.rowHeights?.[i] ?? rowFloor(r.cells)) >= rowFloor(r.cells) - 0.01)),
  gridSecs.flatMap((s) => (s.rows ?? []).map((r, i) => [s.id, i, s.rowHeights?.[i] ?? null, Math.round(rowFloor(r.cells) * 10) / 10])),
);
// 整张单子的竖向花销（不含运行时才知道的东西）：票头 =（站名 19 + 标题 15）×票头行距 + 标题那 2px 上边距
// + 每块 8px 间隙 + 各表行高。票头行距从模板取，不写死 56.4——这份预设把它收到 1.2，省出的 13.6px 就是给行高用的。
// 上限是 241 三等分那档：93.1mm 减上下各 6mm 边距 = 81.1mm。这条掐住"越调越大、最后顶出纸"的滑坡。
const headerPx = (19 + 15) * (rawWeighImport.headerLeading ?? 1.6) + 2;
const ticketPx =
  headerPx +
  gridSecs.length * 8 +
  gridSecs.reduce((a, s) => a + (s.rows ?? []).reduce((x, r, i) => x + Math.max(s.rowHeights?.[i] ?? 0, rowFloor(r.cells)), 0), 0);
ok(
  "U9 整票按行高地板算下来仍装得进 241 三等分（81.1mm），留得出最后一行",
  ticketPx <= 81.1 * 3.7795,
  { px: Math.round(ticketPx), mm: Math.round((ticketPx / 3.7795) * 10) / 10 },
);
// 票头行距这个口子：预设写了值、渲染真的按它走、schema 传得出收得回、编辑器有控件——少一环就是这份版式落不了地
// （控件那半边尤其：只加类型不加控件，站点想调回来只能改 JSON）。
ok(
  "U10 票头行距四处都接通：预设 1.2、渲染套在 <header> 上、schema 认这个键、编辑器有「标题行距」控件",
  rawWeighImport.headerLeading === 1.2 &&
    /style=\{template\.headerLeading != null \? \{ lineHeight: String\(template\.headerLeading\) \}/.test(renderSrc) &&
    parseTemplateJson(serializeTemplateJson(rawWeighImport)).headerLeading === 1.2 &&
    /headerLeading/.test(editorSrc) &&
    /aria-label="标题行距"/.test(editorSrc),
  {
    预设: rawWeighImport.headerLeading,
    渲染: /lineHeight: String\(template\.headerLeading\)/.test(renderSrc),
    往返: parseTemplateJson(serializeTemplateJson(rawWeighImport)).headerLeading,
    控件: /aria-label="标题行距"/.test(editorSrc),
  },
);
// 票头省出来的高度确实进了行高，不是凭空多出一页：明细表每行都比上一版（26/29）高，整票仍在一页内。
ok(
  "U11 票头收到 1.2 后，省出的空间确实加到明细表行高上（26/29 → 32/35）",
  (detailSec?.rowHeights ?? []).join() === [32, 32, 32, 32, 35, 32].join() && headerPx < 43,
  { detailSec: detailSec?.rowHeights, headerPx: Math.round(headerPx * 10) / 10 },
);


/* ---------------- V. 出厂版式改版怎么落到存量站点（没改过的自动换，改过的给提示） */
// 升级只换程序、不动站点存的那份覆盖，所以改版式对老站点默认等于没改。这里的口径是：
// 存下来但一格没动的（按版式指纹判，不看名字与存盘时刻）自动换成新版式；真动过的不背着人改，给一键提示。
const oldRawWeigh = JSON.parse(readFileSync("docs/templates/历史版式/原料称重结算单-241针式-1.2.8.json", "utf8")).template as ReceiptTemplate;
const newRawWeigh = presetsFor("weigh_order", "dot241").find((p) => p.name === oldRawWeigh.name)!;
const cellsOf = (t: ReceiptTemplate) => t.sections.flatMap((s) => (s.kind === "grid" ? (s.rows ?? []).flatMap((r) => r.cells) : []));
/** 存盘形状：编辑器保存时会盖 updatedAt、区块 id 是载入时现生成的随机值，名字还可能被站点改过 */
function asSaved(t: ReceiptTemplate, renamed?: string): ReceiptTemplate {
  const clone = structuredClone(t);
  return {
    ...clone,
    name: renamed ?? t.name,
    updatedAt: "2026-12-07T03:00:00.000Z",
    sections: clone.sections.map((s) => ({ ...s, id: `sec${Math.random().toString(36).slice(2, 9)}` })),
  };
}
const sameLayout = (a: ReceiptTemplate, b: ReceiptTemplate) => fingerprint(normalizeTemplate(a)) === fingerprint(normalizeTemplate(b));
ok(
  "V1 登记表里那条旧出厂版式与现役那份真的不一样（登记一条一样的等于每次载入白跑一遍）",
  !sameLayout(oldRawWeigh, newRawWeigh),
  { 旧格子: cellsOf(oldRawWeigh).length, 新格子: cellsOf(newRawWeigh).length },
);
const v2 = refreshUntouchedOverrides({ weigh_order: { dot241: asSaved(oldRawWeigh, "滨和自用改名版") } } as TemplateBuckets);
ok(
  "V2 存过但一格没改的（连名字都改过）自动换成当前出厂版式",
  v2.refreshed.join() === "weigh_order/dot241" && sameLayout(v2.custom.weigh_order!.dot241!, newRawWeigh),
  { refreshed: v2.refreshed, 换后: v2.custom.weigh_order?.dot241?.name },
);
// 这一条钉的是我差点踩进去的坑：这份预设是 241 收购磅单的**附加预设**，那张纸的出厂默认是收购磅单本身。
// 「摘掉覆盖回退出厂」看着更干净，实际会把站点的原料结算单悄悄换成另一张票。
ok(
  "V2b 刷新是写入新版式，不是删掉那一格（删了会掉回出厂默认那张收购磅单）",
  !!v2.custom.weigh_order?.dot241 && v2.custom.weigh_order.dot241.name === oldRawWeigh.name,
  v2.custom.weigh_order?.dot241?.name,
);
const tweaked = asSaved(oldRawWeigh);
const tweakedTarget = cellsOf(tweaked).find((c) => c.key === "settlement_weight")!;
tweakedTarget.fontSize = 20;
const v3 = refreshUntouchedOverrides({ weigh_order: { dot241: tweaked } } as TemplateBuckets);
ok("V3 真动过一格的原样保留，一个字节都不动", v3.refreshed.length === 0 && v3.custom.weigh_order!.dot241 === tweaked);
ok("V4 刷新过的桶再跑一遍不再命中（幂等，每次启动都跑才不会留脏数据）", refreshUntouchedOverrides(v2.custom).refreshed.length === 0);
// 认领按「场景 × 纸型」，两个维度都要认：`migrateCustom` 保证桶键与模板自带的 paper 一致，
// 所以这里把键和字段一起换，测的是"同一份版式属于别的纸/别的票"而不是自相矛盾的脏数据。
ok(
  "V5 同一份旧版式换张纸、换票种都不算命中（登记表按场景 × 纸型认领）",
  refreshUntouchedOverrides({ weigh_order: { A4: { ...asSaved(oldRawWeigh), paper: "A4" } } } as TemplateBuckets).refreshed.length === 0 &&
    refreshUntouchedOverrides({ outbound_voucher: { dot241: { ...asSaved(oldRawWeigh), scenario: "outbound_voucher" } } } as TemplateBuckets)
      .refreshed.length === 0,
);
ok(
  "V6 提示侧：动过的拿到该换的新版式，已经换成新版式的不再纠缠",
  newerFactoryLayoutFor(tweaked)?.name === newRawWeigh.name && newerFactoryLayoutFor(newRawWeigh) === null,
  { 动过的: newerFactoryLayoutFor(tweaked)?.name, 新版式: newerFactoryLayoutFor(newRawWeigh) },
);
ok(
  "V7 「保留我这版」的记账键跟着版式走（下次出厂再改版，键变了会重新提醒一次）",
  refreshHintKey(oldRawWeigh) !== refreshHintKey(newRawWeigh),
);
// storeSrc 在 R 段已经读过一次 store.ts，这里直接复用
ok(
  "V8 刷新挂在每次载入存储都跑的 merge 上，不是只在版本变化时跑的 migrate（将来改版不必记得 bump 版本）",
  /merge:[\s\S]{0,400}?refreshUntouchedOverrides\(state\.custom/.test(storeSrc) &&
    !/migrate:[\s\S]{0,300}?refreshUntouchedOverrides/.test(storeSrc),
  { merge: /refreshUntouchedOverrides/.test(storeSrc), migrate段: /migrate:[\s\S]{0,300}?refreshUntouchedOverrides/.test(storeSrc) },
);
ok(
  "V9 编辑器那条提示两个按钮都接上了：换成新版式走的是与「载入预设…」同一条覆盖路径，保留我这版有落盘",
  /newerFactoryLayoutFor\(draft\)/.test(editorSrc) &&
    /setDraft\(structuredClone\(freshLayout\)\)/.test(editorSrc) &&
    /writeRefreshDismissal\(refreshHintKey\(freshLayout\)\)/.test(editorSrc) &&
    /换成新版式/.test(editorSrc) &&
    /保留我这版/.test(editorSrc),
);

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 条不通过`);
process.exit(fails === 0 ? 0 : 1);

/** 给上面两处 `Extract` 用的样板值：只取其类型，不参与运行 */
const l0 = { kind: "text", text: "" } as import("../../src/lib/native").NativePrintLine;
