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
import { bindDict, bindingsOf, displaySegments, EST_SUFFIX, fillContent, fromDisplay, hasContent, insertMention, liftLegacyContents, mapCaret, mentionAt, parseDisplay, primaryBinding, renderContent, sanitizeContents, segmentDisplay, segmentsToDisplay, stripContents, suspiciousParts, toDisplay } from "../../src/components/print/receipt/content";
import { migrateCustom, type TemplateBuckets } from "../../src/components/print/receipt/migrate";
import { customPaperId, isPaperKind, PAPER, paperLabel, parseCustomPaper, PAPER_KINDS } from "../../src/lib/constants";
import { paperAllowedForDriver, papersForDriver, QUEUE_DRIVERS } from "../../src/lib/print-guard";
import { newerFactoryLayoutFor, refreshHintKey, refreshUntouchedOverrides, upgradeStoredContents } from "../../src/components/print/receipt/preset-refresh";
import { fingerprint, matchPreset } from "../../src/components/print/receipt/preset-match";
import { activePaper, supportedPapers } from "../../src/components/print/receipt/silent";
import { contentBoxMm, defaultLayout, dragMarginMm, effectivePaperSpec, isRollPaper, PAPER_SPEC, paperSpecOf, resolveMarginMm, toMarginOverride } from "../../src/components/print/receipt/paper";
import { SCENARIOS, feeItemDefs, withFeeItems } from "../../src/components/print/receipt/scenarios";
import { feeBinding, readFeeBinding } from "../../src/lib/fee-binding";
import type { FeeItem } from "../../src/lib/fee-types";
import { colEdgeAtRight, dragColWidths, placeGridCells } from "../../src/components/print/receipt/grid-layout";
import { parseTemplateJson, serializeTemplateJson, unavailableTemplateBindings } from "../../src/components/print/receipt/template-json";
import { DOC_KIND_BY_CODE, encodeOrderCode, encodeTicketCode, parseScannedCode, searchKeyword, settleable } from "../../src/lib/ticket-code";
import type { GridCell, ReceiptSection, ReceiptTemplate } from "../../src/components/print/receipt/types";
import { FONT_LABEL, fontStack } from "../../src/components/print/receipt/types";
import type { NativePrintLine } from "../../src/lib/native";

/** 一格取哪个值 = 内容串里第一个 `{{字段}}`（`GridCell.key` 那根平行真值已删） */
const ownKey = (c: GridCell): string | undefined => primaryBinding(c.content);
/** 这一串"没写单位"：把绑定全换成空串后什么都不剩，只剩取值本身 */
const bareContent = (tpl: string | undefined) => !hasContent(tpl) || fillContent(tpl!, () => "") === "";
/**
 * 老存储 / 老分享文件里那种现行类型已经不认的写法（`key`、`prefix`/`suffix`、`fieldAffixes`）。
 * 迁移测试要喂的就是这些脏形状，类型上不再给它们留位置。
 */
type LegacyTemplate = ReceiptTemplate & { sections: Record<string, unknown>[] };
const oldShape = (t: unknown) => t as LegacyTemplate;
/** 历史快照（`docs/templates/历史版式/`）里的格子还是 `key` 那一代，认它取哪个值时两种写法都接 */
const cellKey = (c: GridCell) => ownKey(c) ?? ((c as GridCell & { key?: string }).key);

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
for (const paper of ["thermal58", "thermal80", "A4", "A5", "dot241"] as const) {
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
ok("C9 压过之后一定放得进这张纸", (["thermal58", "thermal80", "A4", "A5", "dot241"] as const).every((p) => {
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
ok("H9 定长纸的落点恒为 0", codeOffsetDots(400, "A4") === 0 && codeOffsetDots(400, "A5") === 0 && codeOffsetDots(400, "dot241") === 0);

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
for (const p of ["A4", "A5", "dot241"] as const) {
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
const acqBadKeys = acqCells.map(ownKey).filter((k): k is string => !!k && !weighKeys.includes(k));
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
ok("O5c 两张固定表格里不再有空白格", acqAllCells.every((c) => ownKey(c) || c.label), acqAllCells.filter((c) => !ownKey(c) && !c.label));
// 小票机降级：值格的标签从同行左侧的表头格补，整行只有值格时从上一行同列补；纯表头格与空白格不掺进来
const acqKv = receiptLines(acqA4, ctx).filter((l) => l.kind === "kv" && l.value !== "＿＿＿＿＿＿").map((l) => l.label);
const acqExpect = [
  "日期", "检质证号", "品名", "车号", "卖方名称", "卖方电话", "身份证号", "银行名称", "银行卡号",
  "容重(g/L)", "水分(%)", "杂质(%)", "霉变(%)", "不完善粒(%)",
  "现场扣量", "水扣量", "杂质扣量",
  "毛重", "皮重", "净重", "总扣量", "计价净重", "公斤价", "市斤价", "金额", "合计扣款",
  "实付大写", "实付", "人工费用", "人工费用明细", "毛检日期", "皮检日期", "入库仓号", "地址及电话", "备注",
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
// U18 卸货扣款拆分：默认票面只印合计（未启用卸货的站点不多印空行），新增的 unload_deduction /
// other_deduction 两个字段按「农户实际扣款」拆分：粮站承担时卸货扣款为 0、合计只剩其他扣款；
// 历史单无拆分值（unload_deduction_fen 为空）时按原合计展示，不推断曾收过多少卸货费。
const dedCtx = (deduction: number, unload?: number) => ({
  ...ctx,
  order: { ...ctx.order!, deduction_fee_fen: deduction, unload_deduction_fen: unload },
});
const dedOf = (c: typeof ctx, k: string) => String(SCENARIOS.weigh_order.resolveField(k, c));
const farmerDed = dedCtx(27000, 24000);
const stationDed = dedCtx(3000, 0);
const legacyDed = dedCtx(27000, undefined);
const dedTriple = (c: typeof ctx) => ["deduction_fee", "unload_deduction", "other_deduction"].map((k) => dedOf(c, k));
ok(
  "O7b 农户票扣款拆分：卸货 240、其他 30、合计 270；粮站承担时卸货 0；历史单保留原合计",
  dedTriple(farmerDed).join("|") === "270.00|240.00|30.00" &&
    dedTriple(stationDed).join("|") === "30.00|0.00|30.00" &&
    dedTriple(legacyDed).join("|") === "270.00|0.00|270.00",
  { farmer: dedTriple(farmerDed), station: dedTriple(stationDed), legacy: dedTriple(legacyDed) },
);
// 默认磅单票面（三种纸）不内置卸货扣款/其他扣款字段：关开关的站点共用同一模板，不出现空卸货费行
ok(
  "O7c 默认磅单票面不内置卸货扣款行",
  (["A4", "A5", "dot241", "thermal80"] as const).every((p) => {
    const text = JSON.stringify(defaultTemplate("weigh_order", p).sections);
    return !text.includes("unload_deduction") && !text.includes("other_deduction");
  }),
);
// 编辑器「载入预设」下拉的候选（不传纸型 = 全给）：收购磅单五份（A4/A5/241 三张定长纸各一份系统单据 + 出厂固定表格 + 241 原料单）、出库磅单四份（A4/A5/241 三张定长纸各两份），其余只有出厂默认。
// 这里只钉总数；**同一张纸上不许出现两份同形预设**（S6 管；跨纸并列时预设名可以重复——
// 名字里不再带纸型（带了就会在 241 那一格挂着「出库磅单（A4）」），纸型由调用方那一格决定。
const PRESET_COUNT: Record<string, number> = { weigh_order: 5, outbound_voucher: 4 };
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
// 人工费用（0064 费用引擎）：票面要支持印合计与明细，默认各纸型都带，取值与台账同口径
const weighFeeFields = ["fee_total", "fee_detail"];
ok(
  "O10 收购磅单默认票面支持人工费用（各纸型都带合计与明细，合计只算已确认项）",
  (["A4", "A5", "dot241", "thermal80"] as const).every((p) => {
    const text = JSON.stringify(defaultTemplate("weigh_order", p).sections);
    return weighFeeFields.every((k) => text.includes(k));
  }) &&
    String(SCENARIOS.weigh_order.resolveField("fee_total", ctx)) === "320.00" &&
    String(SCENARIOS.weigh_order.resolveField("fee_detail", ctx)) === "卸车费 320.00元（张三·粮站承担）",
  {
    fee_total: String(SCENARIOS.weigh_order.resolveField("fee_total", ctx)),
    fee_detail: String(SCENARIOS.weigh_order.resolveField("fee_detail", ctx)),
  },
);

/* ---------------- P. 出库磅单固定表格（出库单的票样还原） */
// 与 O 段同一条道理，但这份的格子是「表头格 ｜ 值格」左右两格：几何一错，整张纸的格线就歪，
// 而值格的标签不在自己格子里，降级成行时最容易整列丢掉名字。
const shipA4 = outboundWeighTicketTemplate("A4");
const salesCtx = SCENARIOS.outbound_voucher.sampleContext();
ok("销售单可指定与客户不同的收货方", SCENARIOS.outbound_voucher.resolveField("receiver", {
  ...salesCtx, outbound: { ...salesCtx.outbound!, party_name: "客户甲", counterparty_label: "收货方乙" },
}) === "收货方乙");
const recordCtx = { ...salesCtx, outbound: { ...salesCtx.outbound!, kind: "record" as const } };
ok("销售单打印抬头", receiptLines(shipA4, salesCtx).some(l => l.kind === "text" && l.text === "销售单"));
ok("登记出库不打印成销售单", receiptLines(shipA4, recordCtx).some(l => l.kind === "text" && l.text === "登记出库单"));
ok("旧版默认抬头随销售类型更新", receiptLines({ ...shipA4, title: "出库磅单" }, salesCtx).some(l => l.kind === "text" && l.text === "销售单"));
ok("保留自定义抬头", receiptLines({ ...shipA4, title: "交货凭证" }, salesCtx).some(l => l.kind === "text" && l.text === "交货凭证"));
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
const shipBadKeys = shipRows.flatMap((r) => r.cells).map(ownKey).filter((k): k is string => !!k && !shipKeys.includes(k));
ok("P4 表格里绑定的字段都登记在出库磅单场景目录（绑错一个就打一列「—」）", shipBadKeys.length === 0, shipBadKeys);
// 票样上没有数据源的栏（水分/合同号/司机电话/箱封号/运费）2026-11-26 起**整栏删除**：从前排成
// 空白格说"留现场手填"，可我们打的是空白 A4 / 联单、纸上没有格子可填，占着版位只是骗人往这儿看。
// 判据两头：既不许绑字段（假字段比空白更骗人），也不许留标签（标签在 = 栏还在）。
const shipUnbound = ["moisture_pct", "contract_no", "driver_phone", "front_box_no", "rear_box_no", "front_seal_no", "rear_seal_no", "freight"];
const shipCells = shipRows.flatMap((r) => r.cells);
const shipBound = new Set(shipCells.map(ownKey).filter(Boolean));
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
  "商品", "车号", "等级",
  "收货方", "出库仓号",
  "毛重", "皮重", "净重", "公斤价", "市斤价", "司机名称",
  "总金额大写", "金额",
  "人工费用", "人工费用明细",
  "毛检时间", "皮检时间",
  "备注",
];
ok(
  "P6 降级行序：值格的标签一格不落补上（纯表头格与空白格不掺进来）",
  shipKv.length === shipExpect.length && shipKv.every((v, i) => v === shipExpect[i]),
  { got: shipKv, want: shipExpect },
);
ok("P7 出库磅单不带任何码块（带码的票都得过 F6 那道同号闸门）", !shipA4.sections.some((s) => s.kind === "qr"));
// 人工费用（0064 费用引擎）：出库磅单默认票面同样支持合计与明细，取值与销售台账同口径
ok(
  "P8 出库磅单默认票面支持人工费用（各纸型都带合计与明细，明细带对象与承担方）",
  (["A4", "A5", "dot241", "thermal80"] as const).every((p) => {
    const text = JSON.stringify(defaultTemplate("outbound_voucher", p).sections);
    return weighFeeFields.every((k) => text.includes(k));
  }) &&
    String(SCENARIOS.outbound_voucher.resolveField("fee_total", salesCtx)) === "150.00" &&
    String(SCENARIOS.outbound_voucher.resolveField("fee_detail", salesCtx)) === "装车费 150.00元（李四·粮站承担）",
  {
    fee_total: String(SCENARIOS.outbound_voucher.resolveField("fee_total", salesCtx)),
    fee_detail: String(SCENARIOS.outbound_voucher.resolveField("fee_detail", salesCtx)),
  },
);

/* ---------------- P9. 单个费用项目 / 对应工人（0064 费用引擎·模板绑定）
 * 站长自建了多个费用项目时，票面要能只印其中一个的金额、连它的收款对象（工人）一起印。
 * 绑定键 `fee:<费用项目 id>:amount|provider`：项目名出票时按 id 现取，取值读详情上的 `fee_lines`。 */
const feeItemRow = (id: number, code: string, name: string, doc_scope: FeeItem["doc_scope"], sort_order = 0): FeeItem => ({
  id, station_id: 1, code, name, doc_scope, calc_unit: "ton_net", default_rate_fen: null, default_payer: "station",
  required_on_create: 0, required_on_confirm: 1, allow_exempt: 1, enabled: 1, sort_order,
  remark: null, created_at: "", updated_at: "",
});
const stationFeeItems: FeeItem[] = [
  feeItemRow(1, "unload", "卸车费", "both", 10),
  feeItemRow(2, "load", "装车费", "outbound", 20),
  feeItemRow(3, "haul", "拉货费", "inbound", 30),
];
const feeStatusCtx = {
  ...ctx,
  feeItems: stationFeeItems,
  order: {
    ...ctx.order!,
    fee_lines: [
      { fee_item_id: 1, fee_item_name: "卸车费", status: "confirmed" as const, is_exempt: 0 as const, provider_id: 1, provider_name: "张三", payer: "station" as const, amount_fen: 32000 },
      { fee_item_id: 2, fee_item_name: "装车费", status: "pending" as const, is_exempt: 0 as const, provider_id: null, provider_name: null, payer: null, amount_fen: 0 },
      { fee_item_id: 3, fee_item_name: "拉货费", status: "exempt" as const, is_exempt: 1 as const, provider_id: null, provider_name: null, payer: null, amount_fen: 0 },
    ],
  },
};
ok(
  "P9a 单个费用项目按 id 取金额与对应工人（确认 / 待确认 / 免收 / 本单没有该项）",
  SCENARIOS.weigh_order.resolveField(feeBinding(1, "amount"), feeStatusCtx) === "320.00" &&
    SCENARIOS.weigh_order.resolveField(feeBinding(1, "provider"), feeStatusCtx) === "张三" &&
    SCENARIOS.weigh_order.resolveField(feeBinding(2, "amount"), feeStatusCtx) === "待确认" &&
    SCENARIOS.weigh_order.resolveField(feeBinding(2, "provider"), feeStatusCtx) === "—" &&
    SCENARIOS.weigh_order.resolveField(feeBinding(3, "amount"), feeStatusCtx) === "免收" &&
    SCENARIOS.weigh_order.resolveField(feeBinding(3, "provider"), feeStatusCtx) === "—" &&
    SCENARIOS.weigh_order.resolveField(feeBinding(99, "amount"), feeStatusCtx) === "—",
  {
    amount: SCENARIOS.weigh_order.resolveField(feeBinding(1, "amount"), feeStatusCtx),
    provider: SCENARIOS.weigh_order.resolveField(feeBinding(1, "provider"), feeStatusCtx),
  },
);
// 字段目录按单据方向过滤：入库票只列入库/both 项目，出库票只列出库/both 项目；金额与工人成对出现
const weighFeeCatalog = withFeeItems(SCENARIOS.weigh_order, stationFeeItems);
const voucherFeeCatalog = withFeeItems(SCENARIOS.outbound_voucher, stationFeeItems);
const weighFeeKeys = weighFeeCatalog.fields.filter((f) => f.group === "人工费用").map((f) => f.key);
const voucherFeeKeys = voucherFeeCatalog.fields.filter((f) => f.group === "人工费用").map((f) => f.key);
ok(
  "P9b 费用项目字段成对进目录并按单据方向过滤（入库不含出库专用项，反之亦然）",
  weighFeeKeys.includes("fee:1:amount") && weighFeeKeys.includes("fee:1:provider") &&
    weighFeeKeys.includes("fee:3:amount") && !weighFeeKeys.includes("fee:2:amount") &&
    voucherFeeKeys.includes("fee:1:amount") && voucherFeeKeys.includes("fee:2:amount") && !voucherFeeKeys.includes("fee:3:amount"),
  { weighFeeKeys, voucherFeeKeys },
);
const feeDefs = feeItemDefs(stationFeeItems, "weigh_order");
ok(
  "P9c 费用项目字段标签带「人工费用·」前缀（@人工 能筛出全部人工费用字段），金额字段按金额字体排版",
  feeDefs.find((f) => f.key === "fee:1:amount")?.label === "人工费用·卸车费" &&
    feeDefs.find((f) => f.key === "fee:1:amount")?.kind === "money" &&
    feeDefs.find((f) => f.key === "fee:1:provider")?.label === "人工费用·卸车费·工人" &&
    feeDefs.find((f) => f.key === "fee:1:provider")?.kind === "text",
  feeDefs.filter((f) => f.key.startsWith("fee:1:")),
);
const feeKv = kvClusters(SCENARIOS.weigh_order, ["fee:1:amount", "fee:1:provider"], feeStatusCtx);
ok(
  "P9d 字段区出票时按 id 现取项目名与分组（不把 fee:1:amount 原样印上纸），已删项目整行不印",
  feeKv.length === 1 && feeKv[0].group === "人工费用" &&
    feeKv[0].rows[0].label === "人工费用·卸车费" && feeKv[0].rows[0].kind === "money" &&
    String(feeKv[0].rows[0].value) === "320.00" &&
    feeKv[0].rows[1].label === "人工费用·卸车费·工人" && String(feeKv[0].rows[1].value) === "张三" &&
    kvClusters(SCENARIOS.weigh_order, ["fee:99:amount"], feeStatusCtx).length === 0 &&
    readFeeBinding("fee:99:amount", feeStatusCtx).state === "deleted",
  feeKv,
);
// 编辑器样例：选中某个具体项目时预览按当前字典合成已确认样例行，看得到版式效果而不是一排「—」
const feeSampleCtx = weighFeeCatalog.sampleContext();
ok(
  "P9e 编辑器样例上下文为当前费用项目合成取值（金额 320.00 / 工人 张三）",
  SCENARIOS.weigh_order.resolveField(feeBinding(1, "amount"), feeSampleCtx) === "320.00" &&
    SCENARIOS.weigh_order.resolveField(feeBinding(1, "provider"), feeSampleCtx) === "张三",
  {
    amount: SCENARIOS.weigh_order.resolveField(feeBinding(1, "amount"), feeSampleCtx),
    provider: SCENARIOS.weigh_order.resolveField(feeBinding(1, "provider"), feeSampleCtx),
  },
);
// 导入校验：fee: 绑定按本机费用项目字典判存在，同站导回自己模板不该被报「无法识别」
const feeTpl = {
  ...defaultTemplate("weigh_order", "A4"),
  sections: [{ id: "fee-test", kind: "text" as const, text: "人工费 {{fee:1:amount}} {{fee:1:provider}}" }],
} as unknown as ReceiptTemplate;
ok(
  "P9f 导入模板校验认本机费用项目 id（字典里有就放行，没有才报缺）",
  unavailableTemplateBindings(feeTpl, [], [1]).length === 0 &&
    unavailableTemplateBindings(feeTpl, [], []).join() === "fee:1:amount,fee:1:provider",
  {
    alive: unavailableTemplateBindings(feeTpl, [], [1]),
    dead: unavailableTemplateBindings(feeTpl, [], []),
  },
);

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
    /paperOptions: PaperId\[\]/.test(previewShellSrc) &&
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
  "R12 纸张标签页 = 登记中（启用、非 Mock）机器能装的纸型并集（80 机连带的 58 卷算，停用的 241 不算）",
  JSON.stringify(supportedPapers(mixed)) === JSON.stringify(["thermal58", "thermal80", "A4", "A5"]),
  supportedPapers(mixed),
);
// 并集决定"哪些纸有页面可改"，默认那台决定"当场出纸打到哪儿、取哪一格模板"——两者不能混成一件
ok("R13 当前用纸仍只认打了默认标记那台（排在数组前面的不算）", activePaper(mixed) === "A4" && activePaper([printer("preview", "A4"), printer("escpos_usbprint", "thermal80", { is_default: 1 })]) === "thermal80", {
  mixed: activePaper(mixed),
  换默认: activePaper([printer("preview", "A4"), printer("escpos_usbprint", "thermal80", { is_default: 1 })]),
});
ok("R14 一台都没登记：五种纸全给（出纸本来走浏览器预览，没有硬件能拒）", JSON.stringify(supportedPapers([])) === JSON.stringify(["thermal58", "thermal80", "A4", "A5", "dot241"]), supportedPapers([]));
// A5 单页：与 A4 同属激光/喷墨打印队列的定长纸，几何 148×210mm；A5 页上磅单/出库磅单
// 出厂同样是固定表格，另有系统单据可载入。
const a5Probe = printer("preview", "A5", { is_default: 1 });
ok(
  "R17 A5 单页：几何 148×210mm、出厂固定表格与系统单据预设齐备、activePaper/页面标签认得它",
  PAPER_SPEC.A5.widthMm === 148 && PAPER_SPEC.A5.heightMm === 210 &&
    activePaper([a5Probe]) === "A5" && supportedPapers([a5Probe]).includes("A5") &&
    defaultTemplate("weigh_order", "A5").sections.some((s) => s.kind === "grid") &&
    defaultTemplate("outbound_voucher", "A5").sections.some((s) => s.kind === "grid") &&
    presetsFor("weigh_order", "A5").map((p) => p.name).join("|") === "收购磅单（固定表格）|收购磅单（系统单据）" &&
    presetsFor("outbound_voucher", "A5").length === 2,
  {
    spec: PAPER_SPEC.A5,
    tabs: supportedPapers([a5Probe]),
    weigh: presetsFor("weigh_order", "A5").map((p) => p.name),
    out: presetsFor("outbound_voucher", "A5").map((p) => p.name),
  },
);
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

/* ---------------- R18. 自定义纸型：几何在 id 里、名字在登记表里（队列机开放任意尺寸） */

// `PaperKind` 五个字面量被 Rust 契约三方同源锁死，自定义纸走独立的 `custom:<宽>x<高>` id 空间。
// 这一组钉的是：id 自解释（排版/打印/留痕不查登记表）、候选与放行只有一份判据、
// 名字丢了只是标签回落——任何一条断了，现场看到的都是"下拉里没有那张纸"或"打了 A4 的废票"。
ok(
  "R18a parseCustomPaper ↔ customPaperId 往返：1 位小数原样进出，脏串一律 null",
  (() => {
    const s = parseCustomPaper("custom:210x140");
    const f = parseCustomPaper(customPaperId(100.5, 150));
    return !!s && s.widthMm === 210 && s.heightMm === 140 &&
      customPaperId(s.widthMm, s.heightMm) === "custom:210x140" &&
      !!f && f.widthMm === 100.5 && f.heightMm === 150 &&
      // 210.0 归成 210：同一个尺寸只长出一个 id，模板格子不会分裂
      customPaperId(210.0, 140) === "custom:210x140" &&
      parseCustomPaper("custom:210x140.25") === null &&
      parseCustomPaper("A4") === null &&
      parseCustomPaper("custom:x140") === null &&
      parseCustomPaper(null) === null;
  })(),
  { rt: customPaperId(100.5, 150) },
);
ok("R18b PAPER_KINDS 仍是五个内置值（自定义纸不挤契约锁死的那份；schema_contract 的三方同源才有得对）", PAPER_KINDS.length === 5 && PAPER_KINDS.every(isPaperKind), PAPER_KINDS);
// 候选判据仍只有 papersForDriver 一份：登记表里的自定义接在内置后面，不传就只有内置那几档；
// 热敏那一侧永远吃不到自定义（机身纸宽是物理属性）
ok(
  "R18c papersForDriver：队列机内置在前 + 自定义按传入顺序；热敏机不认自定义",
  papersForDriver("preview").join(",") === "A4,A5" &&
    papersForDriver("preview", ["custom:210x140", "custom:241x139.7"]).join(",") === "A4,A5,custom:210x140,custom:241x139.7" &&
    papersForDriver("raw_escp", ["custom:210x140"]).join(",") === "dot241,custom:210x140" &&
    papersForDriver("escpos_usbprint", ["custom:210x140"]).join(",") === "thermal80,thermal58" &&
    QUEUE_DRIVERS.join(",") === "preview,raw_escp",
  { preview: papersForDriver("preview", ["custom:210x140"]), escpos: papersForDriver("escpos_usbprint", ["custom:210x140"]) },
);
ok(
  "R18d paperAllowedForDriver：自定义只认队列机；登记表外的合法 id 也算装得下（几何在 id 里，别的站导入照样排）",
  paperAllowedForDriver("preview", "custom:210x140") &&
    paperAllowedForDriver("raw_escp", "custom:210x140") &&
    paperAllowedForDriver("preview", "custom:300x100") &&
    !paperAllowedForDriver("escpos_usbprint", "custom:210x140") &&
    !paperAllowedForDriver("preview", "thermal80") &&
    !paperAllowedForDriver("preview", "100mm 神秘纸") &&
    !paperAllowedForDriver("preview", "custom:210x140.25"),
);
// 台账把自定义纸登记在队列机上 → 当前用纸与标签页都认得它；同样的 id 配到热敏机 = 脏值，
// 照 R15 的老规矩落到驱动第一档，绝不让 80 小票机"按 210×140 排版"打半张
ok(
  "R18e activePaper/supportedPapers 吃队列机登记的自定义纸：内置在前、自定义按首次出现",
  activePaper([printer("preview", "custom:210x140", { is_default: 1 })]) === "custom:210x140" &&
    activePaper([printer("escpos_usbprint", "custom:210x140", { is_default: 1 })]) === "thermal80" &&
    JSON.stringify(supportedPapers([printer("preview", "custom:210x140", { is_default: 1 }), printer("raw_escp", "custom:241x139.7")])) ===
      JSON.stringify(["A4", "A5", "dot241", "custom:210x140", "custom:241x139.7"]),
  { tabs: supportedPapers([printer("preview", "custom:210x140", { is_default: 1 }), printer("raw_escp", "custom:241x139.7")]) },
);
// 几何从 id 现算，不查任何表：这条断了 = 换台没登记过名字的机器导入模板，排版直接回落 A4
ok(
  "R18f 自定义纸几何自解释：effectivePaperSpec 不查表给出 210×140、四边 10mm 默认边距、定长",
  (() => {
    const s = effectivePaperSpec("custom:210x140", "half");
    return s.widthMm === 210 && s.heightMm === 140 && s.marginMm.top === 10 && s.marginMm.left === 10 && s.cssSize === "210mm 140mm";
  })(),
  effectivePaperSpec("custom:210x140", "half"),
);
ok(
  "R18g 自定义纸是定长纸：isRollPaper=false、defaultLayout=sheet、rollDots=0（不参与热敏落点）",
  isRollPaper("custom:210x140") === false && defaultLayout("custom:210x140") === "sheet" && rollDots("custom:210x140") === 0,
);
// 210 − 10 − 10 = 190mm 可打宽 = 1520 点（DOT_MM=0.125）；不是照抄 A4 的 760 点那档
ok(
  "R18h printableDots 对自定义按自身 mm 几何换算（210×140 → 190mm → 1520 点）",
  printableDots("custom:210x140") === 1520 && printableMm("custom:210x140") === mm1(1520 * 0.125),
  { dots: printableDots("custom:210x140") },
);
ok(
  "R18i paperLabel：登记过叫名字、没登记按尺寸、内置照旧；note 同口径",
  paperLabel("custom:210x140", { "custom:210x140": "磅单二联" }) === "磅单二联" &&
    paperLabel("custom:210x140") === "自定义 210 × 140 mm" &&
    paperLabel("A4") === PAPER.A4 &&
    paperSpecOf("custom:210x140", "磅单二联").note === "磅单二联 · 210 × 140 mm 定长纸" &&
    paperSpecOf("custom:210x140").note === "自定义 · 210 × 140 mm 定长纸",
  { 无名: paperLabel("custom:210x140"), note: paperSpecOf("custom:210x140").note },
);
// 直打通道把这张纸的宽高交给 Rust（queue_print 写 DEVMODE + PHYSICAL* 核对）；漏传 = 悄悄按默认纸打
ok(
  "R18j 静默直打带台账纸的宽高：定长纸必传，卷纸才不传（native.receiptToQueue 的 paper 入参）",
  /paper: spec\.heightMm == null \? undefined : \{ widthMm: spec\.widthMm, heightMm: spec\.heightMm \}/.test(previewSrc) &&
    /paper\?: \{ widthMm: number; heightMm: number \}/.test(readFileSync("src/lib/native.ts", "utf8")),
);
// 模板存储的键认 PaperId：z.enum 五值过滤会把 custom:210x140 的格子整个丢掉（版式无声蒸发）
const migrateSrc = readFileSync("src/components/print/receipt/migrate.ts", "utf8");
const templateJsonSrcR18 = readFileSync("src/components/print/receipt/template-json.ts", "utf8");
ok(
  "R18k 模板读写认 PaperId：migrate 与导入校验都不再把自定义纸的格子当脏键丢弃",
  /isPaperId/.test(migrateSrc) && !/isPaperKind\(/.test(migrateSrc) && /isPaperId/.test(templateJsonSrcR18) && /paper: PaperId/.test(readFileSync("src/components/print/receipt/types.ts", "utf8")),
  { migrate: migrateSrc.match(/isPaper(Kind|Id)/g), json: templateJsonSrcR18.match(/isPaper(Kind|Id)/g) },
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
ok(  "S6 出库磅单在 A4 / A5 / 241 上各有两份可选预设，且两份版式真的不同", (() => {
  for (const p of ["A4", "A5", "dot241"] as const) {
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
          if (sec.kind === "grid") for (const r of sec.rows ?? []) for (const c of r.cells) { const k = ownKey(c); if (k && !keys.has(k)) bad.push(`${s}/${paper}/${p.name}/${k}`); }
          if (sec.kind === "text" || sec.kind === "qr") for (const m of String(sec.text ?? "").matchAll(/\{\{\s*([a-z0-9_]+)\s*\}\}/g)) if (!keys.has(m[1])) bad.push(`${s}/${paper}/${p.name}/${m[1]}`);
        }
      }
    }
  }
  return bad.length === 0 ? true : bad;
})());
const rawWeighImport = parseTemplateJson(readFileSync("docs/templates/原料称重结算单-241针式.json", "utf8"));
const cellsOf = (t: ReceiptTemplate) => t.sections.flatMap((s) => (s.kind === "grid" ? (s.rows ?? []).flatMap((r) => r.cells) : []));
const rawWeighCells = cellsOf(rawWeighImport);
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
              if (!ownKey(cell) && !cell.label && !signature) bad.push(`${s}/${paper}/${p.name} 空白格`);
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
    signatureCell?.label === "" && !ownKey(signatureCell),
);

/* ---------------- T. 单位只活在版式上（数据层一律裸值；要单位就在格子 / 字段行 / 表格列上写前后缀） */
// 1.2.9 及以前，单位拼在 `format.ts` 的出口上（`weight()` 补 " kg"、`money()` 补 "¥"、`price()` 补 " 元/公斤"），
// 唯一的开关 `showUnit` 只管得住重量。于是 241 那张原料称重结算单：表头写着「单价（元/kg）」，
// 值上又跟一个「元/公斤」，格子上五枚 `showUnit: false` 一枚都拦不住——单位根本不在版式这一侧。
// 现在数据层只给数字，单位是版式上的一串内容模板（`GridCell.content`、`fieldContents/columnContents`），
// 所以三件事必须钉住：
//  ① 任何字段、任何表格列取出来都不带单位（否则开关又变成"去不掉"）；
//  ② 出厂票面逐字等于 1.2.9（单位是**搬进**版式，不是搬没了——热敏小票尤其要原样，磅房照着票念给客户）；
//  ③ 用户手写的组合（含 `{{字段}}`）在预览与热敏两条路上都原样生效，导出导入不丢。
const txt = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));
const renderSrc = readFileSync("src/components/print/receipt/render.tsx", "utf8");
/** 存下来的一份覆盖长什么样：编辑器会盖存盘时刻，区块 id 是载入时现生成的随机值 */
const asSavedForUnits = (t: ReceiptTemplate): ReceiptTemplate => ({
  ...structuredClone(t),
  updatedAt: "2026-12-07T03:00:00.000Z",
  sections: structuredClone(t).sections.map((s) => ({ ...s, id: `sec${Math.random().toString(36).slice(2, 9)}` })),
});
/** 当年数据层会自己补上的那些串：kg / t / % / g/L / 元每公斤每斤 / ¥ / 量词（张行单人）。大写金额是文字不是单位 */
const ANY_UNIT = /(?:^|[^0-9])¥|(?: kg| t| %| g\/L| 元\/\S+| 张| 行| 单| 人)$/;
const scenarioKeys = Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[];
/** 1.2.9 出厂票面的对照物：`sampleContext()` 那批固定样例上，每个字段 / 每张表每一列印出来的原文 */
const golden = (
  JSON.parse(readFileSync("scripts/receipt-code/票面单位-1.2.9.json", "utf8")) as {
    fields: Record<string, { fields: Record<string, string>; tables: Record<string, Record<string, string>[]> }>;
  }
).fields;

const unitLeaks: string[] = [];
for (const s of scenarioKeys) {
  const spec = SCENARIOS[s];
  const c = spec.sampleContext();
  for (const f of spec.fields) {
    const v = txt(spec.resolveField(f.key, c));
    if (ANY_UNIT.test(v)) unitLeaks.push(`${s}.${f.key}=${v}`);
  }
  for (const t of spec.tables ?? []) {
    for (const row of spec.tableRows?.(t.dataset, c) ?? []) {
      for (const col of t.columns) {
        const v = txt(row[col.key]);
        if (ANY_UNIT.test(v)) unitLeaks.push(`${s}.${t.dataset}.${col.key}=${v}`);
      }
    }
  }
}
ok("T1 数据层一律裸值：8 种票的每个字段、每张表的每一列都不带单位（要不要单位是版式说的话）", unitLeaks.length === 0, unitLeaks);

// 出厂的每一份版式（8 票种 × 4 张纸的出厂默认 + 各纸上的附加预设）都要复现 1.2.9 那一版票面。
// 走的是渲染真用的那一层：kv 用 `kvClusters`（预览与热敏共用），表格用 `receiptLines` 的行序。
const seenTpl = new Set<string>();
const factoryTemplates = scenarioKeys
  .flatMap((s) => PAPER_KINDS.flatMap((paper) => [defaultTemplate(s, paper), ...presetsFor(s, paper)]))
  .filter((t) => {
    const k = `${t.scenario}/${t.paper}@${fingerprint(t)}`;
    if (seenTpl.has(k)) return false;
    seenTpl.add(k);
    return true;
  });
const kvDrift: string[] = [];
const tableDrift: string[] = [];
for (const tpl of factoryTemplates) {
  const spec = SCENARIOS[tpl.scenario];
  const c = spec.sampleContext();
  const tag = `${tpl.scenario}/${tpl.paper}/${tpl.name}`;
  for (const sec of tpl.sections) {
    if (sec.kind === "kv") {
      for (const row of kvClusters(spec, sec.fields ?? [], c, sec.fieldContents).flatMap((cl) => cl.rows)) {
        const want = golden[tpl.scenario]?.fields[row.key];
        // 取值是节点（状态徽标那类）的两边都没法逐字比，跳过
        if (want === undefined || typeof row.value !== "string") continue;
        if (row.value !== want) kvDrift.push(`${tag} ${row.key}: 现在「${row.value}」 1.2.9「${want}」`);
      }
      continue;
    }
    if (sec.kind !== "table" || !sec.dataset || !sec.title) continue;
    const rows = golden[tpl.scenario]?.tables?.[sec.dataset];
    const cols = sec.columns ?? [];
    if (!rows?.length || cols.length < 2 || cols.some((k) => !(k in rows[0]))) continue;
    // 按**位置**对行，不按首列文字对：台账每一行的首列都是同一个业务日期，按文字找会把三行都认成第一行。
    // `escpos.ts` 把一个表格区块印成「标题行 + 每行一条 kv」，所以标题之后那几条就是它（顺序即行序）。
    const lines = receiptLines(tpl, c);
    const start = lines.findIndex((l) => l.kind === "text" && l.text === sec.title) + 1;
    const [first, ...rest] = cols;
    rows.forEach((grow, i) => {
      const line = lines[start + i];
      const want = rest.map((k) => grow[k]).join("  ");
      if (!line || line.kind !== "kv" || txt(line.label) !== grow[first] || line.value !== want) {
        tableDrift.push(`${tag} ${sec.dataset}[第${i + 1}行 ${grow[first]}]: 现在「${line?.kind === "kv" ? `${line.label}=${line.value}` : "无此行"}」 1.2.9「${grow[first]}=${want}」`);
      }
    });
  }
}
ok("T2 出厂字段行逐字复现 1.2.9 的票面（单位搬进版式了，不是搬没了）", kvDrift.length === 0, kvDrift);
ok("T2b 出厂表格列逐字复现 1.2.9 的票面（结算明细、质检指标、台账行、分商品）", tableDrift.length === 0, tableDrift);

// 用户投诉的那一张：241 原料称重结算单。它从前有 5 枚 showUnit:false，照样印「2.86 元/公斤」。
// 这一版它一格单位都不写，单位只在表头格里出现一次。
const rawWeighLines = receiptLines(rawWeighImport, ctx).filter((l) => l.kind === "kv");
const priceLine = rawWeighLines.find((l) => txt(l.label).includes("单价"));
ok(
  "T3 241 原料称重结算单出厂一个单位都不带（表头格自己写着「毛重（kg）」「单价（元/kg）」「金额（元）」），单价那格就是裸的 2.86",
  rawWeighCells.every((c) => bareContent(c.content)) &&
    rawWeighImport.sections.every((s) => !s.fieldContents && !s.columnContents) &&
    rawWeighLines.length > 0 &&
    rawWeighLines.every((l) => l.kind === "kv" && !ANY_UNIT.test(l.value)) &&
    priceLine?.kind === "kv" && priceLine.value === "2.86",
  { 格子数: rawWeighCells.length, 单价行: priceLine, 带单位的行: rawWeighLines.filter((l) => l.kind === "kv" && ANY_UNIT.test(l.value)) },
);
// 反过来也要钉住：固定表格不带单位是**这份预设的选择**，不是渲染把单位吞了。
// 同一批字段在热敏收购磅单的字段区里仍然按版式带上 kg / ¥（T2 已覆盖，这里补一次显式对照，
// 免得将来有人把 renderContent 接断了而 T2 因为两边都裸"恰好"通过）。
const acqGross = txt(SCENARIOS.weigh_order.resolveField("gross_weight", ctx));
const acqGrossRow = kvClusters(SCENARIOS.weigh_order, ["gross_weight"], ctx, { gross_weight: "{{gross_weight}} kg" })[0]?.rows[0];
const thermalGross = receiptLines(defaultTemplate("weigh_order", "thermal80"), ctx).find((l) => l.kind === "kv" && l.label === "毛重");
ok(
  "T3b 裸值 + 版式内容串 = 带单位的票面；一格什么都不写时就是裸数字（去掉 renderContent 这条链会当场红）",
  acqGross === "6,123.4" && acqGrossRow?.value === "6,123.4 kg" && thermalGross?.kind === "kv" && thermalGross.value === "6,123.4 kg",
  { 裸值: acqGross, 补后缀: acqGrossRow?.value, 热敏出厂: thermalGross?.kind === "kv" ? thermalGross.value : undefined },
);

// 固定表格的另一半，和上一条正好对称：表头只写「毛重」「公斤价」「金额」的那张（A4 / 241 收购磅单），
// 单位必须留在值上——两头都没有，整张票就看不见 kg 与 ¥，磅房对着票和客户对不上账。
const acqGridLines = receiptLines(defaultTemplate("weigh_order", "A4"), ctx).filter((l) => l.kind === "kv");
const gridValueOf = (label: string) => acqGridLines.find((l) => l.label === label)?.value;
ok(
  "T3c 表头没写单位的固定表格照旧在值上带单位（一头都没有＝票面丢了量纲）",
  gridValueOf("毛重") === "6,123.4 kg" && gridValueOf("计价净重") === "4,269.0 kg" &&
    gridValueOf("公斤价") === "2.86 元/公斤" && gridValueOf("市斤价") === "1.43 元/斤" && gridValueOf("金额") === "¥122,133.40",
  ["毛重", "计价净重", "公斤价", "市斤价", "金额"].map((k) => [k, gridValueOf(k)]),
);

// 拼装的三条规矩（`content.ts::renderContent`）：空值不补单位、单位贴数字、状态标记留在最外层。
// 「— kg」是把没称过的东西说成称过了；「181.6（预估） kg」这种顺序，磅房对着票念出来就是另一句话。
// 第四条是这一代新出现的形状：一格也可以只有固定文字（「签字：」），它不跟任何取值走，永远照印。
const kg = (v: string) => renderContent("{{gross_weight}} kg", "gross_weight", () => v);
ok(
  "T4 空值不补单位、（预估）留在最外层（单位紧跟数字）、纯固定文字不受取值影响",
  kg("—") === "—" &&
    renderContent("¥{{goods_amount}}", "goods_amount", () => "") === "" &&
    kg("181.6") === "181.6 kg" &&
    kg(`181.6${EST_SUFFIX}`) === "181.6 kg（预估）" &&
    renderContent("签字：", "gross_weight", () => "—") === "签字：" &&
    renderContent(undefined, "gross_weight", () => "181.6") === "181.6",
  [kg("—"), kg(`181.6${EST_SUFFIX}`), renderContent("签字：", "gross_weight", () => "—")],
);
// 内容串里再夹一个 {{字段}} 是"最大自由度"那半句的落点：字段区认本场景字段，表格列认**本行**的列
// （质检的水分 % 与容重 g/L 就在同一列里，一行一种量纲才印得对）。
const tplWithFill = structuredClone(defaultTemplate("weigh_order", "thermal80"));
tplWithFill.sections = tplWithFill.sections.map((sec) =>
  sec.kind === "kv" ? { ...sec, fieldContents: { ...sec.fieldContents, gross_weight: "{{gross_weight}} kg（{{variety_name}}）" } } : sec,
);
const filledRow = kvClusters(SCENARIOS.weigh_order, ["gross_weight"], ctx, tplWithFill.sections.find((s) => s.kind === "kv")!.fieldContents)[0]?.rows[0];
// 表格列的 {{字段}} 取**本行**那一格：质检的水分是 %、容重是 g/L，同一列里一行一种量纲才印得对。
// 顺带钉住这次顺手修掉的 bug——1.2.9 对任何指标都走 percent()，于是容重 760 g/L 印成「7.60 %」、
// 国标基准 720 印成「7.20 %」（`QcDetailPage` 上明明按 g/L 显示）。这里直接喂一张只含指标表的票。
const qcCtx = SCENARIOS.quality_report.sampleContext();
const qcTableTpl: ReceiptTemplate = {
  ...defaultTemplate("quality_report", "thermal80"),
  sections: [{ id: "qc-table", kind: "table", dataset: "indicators", columns: ["name", "value", "std", "over", "note"], columnContents: { value: "{{value}}{{unit}}", std: "{{std}}{{unit}}" } }],
};
const qcLines = receiptLines(qcTableTpl, qcCtx);
const lineOf = (label: string) => qcLines.find((l) => l.kind === "kv" && l.label === label);
ok(
  "T5 内容串里的 {{字段}} 会解析：字段区取本场景字段，表格列取本行的列",
  filledRow?.value === "6,123.4 kg（晚粳稻）",
  filledRow?.value,
);
ok(
  "T5b 同一列按行给量纲：容重「760 g/L / 720 g」（1.2.9 把它当百分比印成「7.60 %」「7.20 %」），水分照旧是 %，文字项不硬凑单位",
  lineOf("容重")?.value === "760 g/L  720 g/L  合格  按 GB 2715 限量" &&
    lineOf("水分")?.value === "14.00 %  14.00 %  合格  按 GB 2715 限量" &&
    lineOf("气味")?.value === "正常无异味  —  合格  正常无异味",
  { 容重: lineOf("容重"), 水分: lineOf("水分"), 气味: lineOf("气味") },
);

// 分享 JSON 的三代写法：v1（单位还在数据层，文件里一格内容都没有）读进来要按当年口径补上，
// 否则导出者票面带 kg、导进来变成裸数字；v2（「值前 / 值后」两个框）折成一格一串但一个都不补
// （作者写什么就是什么）；本版 v3 原样通过。没有信封的裸对象按 v3 处理，同理不补。
const acqThermal = defaultTemplate("weigh_order", "thermal80");
/** 1.2.9 那份形状：格子只有 `key`、一格内容都没写（单位当时拼在数据层） */
const v1AcqThermal = stripContents(acqThermal);
const wrap = (version: number, template: unknown) => JSON.stringify({ format: "banghe.receipt-template", version, template });
const fromV1 = parseTemplateJson(wrap(1, v1AcqThermal));
const plainObject = parseTemplateJson(JSON.stringify(v1AcqThermal));
// v2 = 这版开发期间存的那一代：格子还是 `key`，单位分「值前 / 值后」两个框
const v2AcqThermal = structuredClone(v1AcqThermal);
(v2AcqThermal.sections as Record<string, unknown>[]).find((sec) => sec.kind === "kv")!.fieldAffixes = { gross_weight: { suffix: " 公斤" } };
const fromV2 = parseTemplateJson(wrap(2, v2AcqThermal));
ok(
  "T6 v1 老文件回读补回当年的单位（与出厂同形）；v3 与无信封裸对象一个都不补",
  fingerprint(fromV1) === fingerprint(acqThermal) &&
    fingerprint(stripContents(plainObject)) === fingerprint(v1AcqThermal) &&
    plainObject.sections.every((s) => !s.fieldContents) &&
    fromV1.sections.some((s) => s.kind === "kv" && !!s.fieldContents),
  { v1: fromV1.sections.filter((s) => s.kind === "kv").map((s) => s.fieldContents), 裸对象: plainObject.sections.filter((s) => s.kind === "kv").map((s) => s.fieldContents) },
);
ok(
  "T6b 旧写法折成一格一串：v2 的前后缀并进内容、出厂单位一个都不补、旧键不留在对象里",
  fromV2.sections.some((s) => s.fieldContents?.gross_weight === "{{gross_weight}} 公斤") &&
    fromV2.sections.every((s) => !oldShape(s).fieldAffixes && !oldShape(s).columnAffixes) &&
    fromV2.sections.filter((s) => s.kind === "kv").every((s) => Object.keys(s.fieldContents ?? {}).length <= 1),
  fromV2.sections.filter((s) => s.kind === "kv").map((s) => s.fieldContents),
);
ok(
  "T6c 版本号不认就报错（不猜未来格式），单格内容超长也挡得住（81 字那条走不到票面上）",
  (() => {
    const tooLong = () =>
      parseTemplateJson(wrap(3, { sections: [{ kind: "kv", fields: ["gross_weight"], fieldContents: { gross_weight: "元".repeat(81) } }] }));
    const throws = (fn: () => unknown) => {
      try {
        fn();
        return "";
      } catch (e) {
        return (e as Error).message;
      }
    };
    return /当前版本无法读取/.test(throws(() => parseTemplateJson(wrap(4, acqThermal)))) && /格式有误|content/.test(throws(tooLong));
  })(),
);
// 用户自己拼的组合过一遍导出导入：zod 的对象 schema 默认剥掉未声明的键，漏一项就是"分享出去的票回来单位自己没了"，
// 而本机 localStorage 那份还是好的——预览里根本看不出来。三处（格子 / 字段行 / 表格列）各验一份。
const customKv = structuredClone(acqThermal);
customKv.sections = customKv.sections.map((sec) => (sec.kind === "kv" ? { ...sec, fieldContents: { gross_weight: "毛={{gross_weight}} kg" } } : sec));
const customGrid = structuredClone(rawWeighImport);
customGrid.sections = customGrid.sections.map((sec) => ({
  ...sec,
  rows: sec.rows?.map((r) => ({ cells: r.cells.map((c) => (ownKey(c) === "net_weight" ? { ...c, content: "{{net_weight}} 元/公斤" } : c)) })),
}));
const customTable = structuredClone(defaultTemplate("settlement_voucher", "thermal80"));
customTable.sections = customTable.sections.map((sec) => (sec.kind === "table" ? { ...sec, columnContents: { price: "{{price}} 元/公斤" } } : sec));
const roundTrip = (t: ReceiptTemplate) => parseTemplateJson(serializeTemplateJson(t));
ok(
  "T6d 内容串过导出导入不丢（grid 格 / kv 行 / table 列三处都验；schema 漏一项就是静默丢掉）",
  roundTrip(customKv).sections.some((s) => s.kind === "kv" && s.fieldContents?.gross_weight === "毛={{gross_weight}} kg") &&
    roundTrip(customGrid).sections.some((s) => s.rows?.some((r) => r.cells.some((c) => ownKey(c) === "net_weight" && c.content === "{{net_weight}} 元/公斤"))) &&
    roundTrip(customTable).sections.some((s) => s.kind === "table" && s.columnContents?.price === "{{price}} 元/公斤"),
  {
    kv: roundTrip(customKv).sections.filter((s) => s.kind === "kv").map((s) => s.fieldContents),
    grid: roundTrip(customGrid).sections.flatMap((s) => s.rows ?? []).flatMap((r) => r.cells).filter((c) => ownKey(c) === "net_weight"),
    table: roundTrip(customTable).sections.filter((s) => s.kind === "table").map((s) => s.columnContents),
  },
);
// 落盘前清的是"整串空白"，串里的空格留着：「 kg」靠那个空格才与数字分开。
ok(
  "T6e 整串空白当作没写（不落键）、与「只印裸值」等价的串也不留，串里那个空格原样保留",
  (() => {
    const saved = sanitizeContents(customGrid);
    const cell = saved.sections.flatMap((s) => s.rows ?? []).flatMap((r) => r.cells).find((c) => ownKey(c) === "net_weight");
    const cleared = sanitizeContents({ ...acqThermal, sections: [{ kind: "kv", fields: ["tare_weight"], fieldContents: { tare_weight: "   ", net_weight: "{{net_weight}}" } }] } as unknown as ReceiptTemplate);
    return cell?.content === "{{net_weight}} 元/公斤" && cleared.sections[0].fieldContents === undefined &&
      sanitizeContents(customKv).sections.find((s) => s.kind === "kv")?.fieldContents?.gross_weight === "毛={{gross_weight}} kg";
  })(),
);
// 接线守卫：内容模板这个机制必须同时挂在预览、241 静默直打、热敏降级三条路上，少一条就是"预览有纸上没有"。
const contentSrc = readFileSync("src/components/print/receipt/content.ts", "utf8");
const escposSrc = readFileSync("src/components/print/receipt/escpos.ts", "utf8");
const typesSrc = readFileSync("src/components/print/receipt/types.ts", "utf8");
const editorUnitSrc = readFileSync("src/components/print/receipt/TemplateEditor.tsx", "utf8");
// 注释里提一句「取代从前的 showUnit」是交代来历，不算还在用；要禁的是**字段声明与读取**——
// 两套单位口径同时在场，下一版改版就没人记得哪一个说了算。`content.ts::stripContents` 是**擦除器**，
// 它读 showUnit 与 prefix/suffix 正是为了把老存储里的这几键抹掉，所以不在这份名单里。
// `docs/templates/历史版式/` 那份是 1.2.8 出厂原样快照（登记表要能还原当年那张票），里面留着 showUnit 才对，
// 所以只扫在用的出厂 JSON。
const noShowUnitFiles = ["types.ts", "render.tsx", "escpos.ts", "scenarios.tsx", "defaults.ts", "TemplateEditor.tsx", "store.ts", "preset-refresh.ts"];
const staleShowUnit = noShowUnitFiles.filter((f) =>
  /showUnit/.test(readFileSync(join("src/components/print/receipt", f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "")),
);
const staleFactoryJson = readdirSync("docs/templates").filter((f) => f.endsWith(".json") && /showUnit/.test(readFileSync(join("docs/templates", f), "utf8")));
// 「值前 / 值后」那一代（这版开发期间的 v2）也一并退场：只有 `content.ts` 作为**擦除器**读它们，
// 别处再出现就是同一件事有了两套口径，下一版改版没人记得哪一个说了算。
const noAffixFiles = ["types.ts", "render.tsx", "escpos.ts", "defaults.ts", "TemplateEditor.tsx", "store.ts", "preset-refresh.ts", "template-json.ts"];
const noAffixRe = (f: string) =>
  !/fieldAffixes|columnAffixes|AffixInputs|interface Affix/.test(
    readFileSync(join("src/components/print/receipt", f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, ""),
  );
const staleAffix = noAffixFiles.filter((f) => !noAffixRe(f));
ok(
  "T7 旧开关 showUnit 与「值前/值后」那一代的控件都从类型 / 三条渲染路 / 编辑器 / 在用出厂 JSON 里退掉",
  staleShowUnit.length === 0 && staleFactoryJson.length === 0 && staleAffix.length === 0 && !existsSync("src/components/print/receipt/affix.ts"),
  { 源码: staleShowUnit, 旧单位控件: staleAffix, 出厂JSON: staleFactoryJson },
);
/** `GridCell` 那段声明的原文（要单独看它有没有留下第二根真值 `key`） */
const gridCellSrc = (typesSrc.match(/export interface GridCell \{[\s\S]*?\n\}/) ?? [""])[0];
ok(
  "T7b 三条打印路都过 renderContent，内容表都在类型上，且格子上没有第二根真值（`key` 与 `content` 并存 = 谁说了算没人记得）",
  /renderContent/.test(renderSrc) && /fieldContents/.test(renderSrc) && /columnContents/.test(renderSrc) &&
    /renderContent/.test(escposSrc) && /fieldContents/.test(escposSrc) && /columnContents/.test(escposSrc) &&
    /fieldContents\?: Record<string, string>/.test(typesSrc) && /columnContents\?: Record<string, string>/.test(typesSrc) &&
    /content\?: string/.test(gridCellSrc) && !/^\s+key\?:/m.test(gridCellSrc),
  { 渲染: /contentNode\(/.test(renderSrc), GridCell: gridCellSrc.split("\n").filter((l) => /^\s+(key|content)\?:/.test(l)) },
);
ok(
  "T7c 编辑器里三处都是同一个内容框（格子 / 字段行 / 表格列），拆块与换占位符只在 content.ts 发生一处",
  (editorUnitSrc.match(/<ContentInput/g) ?? []).length === 3 &&
    /fieldContents/.test(editorUnitSrc) && /columnContents/.test(editorUnitSrc) && /patchCell\(\{[\s\S]{0,24}content[,}]/.test(editorUnitSrc) &&
    /insertMention\(/.test(editorUnitSrc) && /parseDisplay\(/.test(editorUnitSrc) && /displaySegments\(/.test(editorUnitSrc) &&
    !/function mentionAt|function fromDisplay|function parseDisplay|const BINDING/.test(editorUnitSrc) &&
    /export function fromDisplay/.test(contentSrc) && /export function toDisplay/.test(contentSrc) &&
    /export function mentionAt/.test(contentSrc) && /export function insertMention/.test(contentSrc) &&
    /export function parseDisplay/.test(contentSrc) && /export function mapCaret/.test(contentSrc),
  {
    ContentInput: (editorUnitSrc.match(/<ContentInput/g) ?? []).length,
    框里另起的口径: editorUnitSrc.match(/function (mentionAt|fromDisplay|parseDisplay)|const BINDING/g) ?? [],
  },
);

/* -------- T'. 单位搬家怎么落到存量站点已经存着的那份覆盖上（一次性的存储迁移 → v4） */
const acqFactory = defaultTemplate("weigh_order", "thermal80");
// ① 照出厂存的、一格没改（存的时候单位还在数据层，所以那一格里什么内容都没有）→ 整份换成当前出厂。
const unt = upgradeStoredContents({ weigh_order: { thermal80: asSavedForUnits(stripContents(acqFactory)) } } as TemplateBuckets);
ok(
  "T8 照出厂存的 1.2.9 覆盖（没写单位）换成当前出厂版式，单位该不该有由出厂自己说",
  fingerprint(unt.weigh_order!.thermal80!) === fingerprint(acqFactory) && unt.weigh_order!.thermal80!.sections.some((s) => s.kind === "kv" && !!s.fieldContents),
  unt.weigh_order?.thermal80?.sections.filter((s) => s.kind === "kv").map((s) => s.fieldContents),
);
// ①b 两种旧写法折成一格一串（`content.ts::liftLegacyContents`，存储迁移与老分享 JSON 都走它）：
//     1.2.9 的格子只有 `key`、开发期间的格子带「值前/值后」；已是本版写法的格子一概不动。
//     用 241 那张固定表格做样本（热敏那份没有格子，查不到这条链）。
const v1Grid = stripContents(rawWeighImport);
const v2Grid = structuredClone(v1Grid);
ok(
  "T8a 两代旧写法都折进内容模板：key → 裸串、前后缀 → 夹着取值的串、旧键一个不剩",
  (() => {
    const rows = (v2Grid.sections as Record<string, unknown>[]).find((sec) => sec.rows)!.rows as { cells: Record<string, unknown>[] }[];
    const target = rows.flatMap((r) => r.cells).find((c) => typeof c.key === "string")!;
    const picked = String(target.key);
    target.prefix = "约 ";
    target.suffix = " 公斤";
    const lifted129 = liftLegacyContents(v1Grid);
    const lifted2 = liftLegacyContents(v2Grid);
    const cells129 = lifted129.sections.flatMap((s) => s.rows ?? []).flatMap((r) => r.cells);
    const cells2 = lifted2.sections.flatMap((s) => s.rows ?? []).flatMap((r) => r.cells);
    const hit = cells2.find((c) => ownKey(c) === picked);
    return cells129.filter((c) => ownKey(c)).length >= 10 &&
      cells129.every((c) => (ownKey(c) ? c.content === `{{${ownKey(c)}}}` : !c.content) && oldShape(c).key === undefined) &&
      hit?.content === `约 {{${picked}}} 公斤` &&
      cells2.every((c) => oldShape(c).prefix === undefined && oldShape(c).suffix === undefined && oldShape(c).key === undefined) &&
      // 折完与当年那份出厂同形 → 迁移把它认成"照出厂存的"，整份换成当前版式
      fingerprint(stripContents(lifted2)) === fingerprint(stripContents(rawWeighImport));
  })(),
  {
    折前: (v1Grid.sections as Record<string, unknown>[]).flatMap((sec) => (sec.rows as { cells: Record<string, unknown>[] }[] | undefined) ?? []).flatMap((r) => r.cells).filter((c) => c.key).slice(0, 2),
    折后: liftLegacyContents(v1Grid).sections.flatMap((s) => s.rows ?? []).flatMap((r) => r.cells).filter((c) => c.content).slice(0, 2),
  },
);
// ①c 存的是开发期间那代（kv 行带前后缀）且一格没改 → 同样认成"照出厂存的"，换成当前出厂版式
ok(
  "T8b 开发期间那代的热敏覆盖也换成当前出厂（迁移不漏中间那一代）",
  fingerprint(upgradeStoredContents({ weigh_order: { thermal80: asSavedForUnits(v2AcqThermal) } } as TemplateBuckets).weigh_order!.thermal80!) === fingerprint(acqFactory),
  upgradeStoredContents({ weigh_order: { thermal80: asSavedForUnits(v2AcqThermal) } } as TemplateBuckets).weigh_order?.thermal80?.sections
    .filter((s) => s.kind === "kv")
    .map((s) => s.fieldContents),
);
// ② 站点自己动过版式（这一格改成 20 号字）→ 不背着人改版式，只按字段名把当年数据层自动带的那些串补成内容模板，
//    票面与升级前逐字相同，不会一夜之间满纸变成裸数字。
const tweakedUnits = stripContents(acqFactory);
const touchedKv = tweakedUnits.sections.find((s) => s.kind === "kv")!;
touchedKv.title = "磅单信息（自定）";
const own = upgradeStoredContents({ weigh_order: { thermal80: asSavedForUnits(tweakedUnits) } } as TemplateBuckets).weigh_order!.thermal80!;
ok(
  "T8c 自己改过版式的：版式一格不动，只按字段名补回当年的单位",
  own.sections.find((s) => s.kind === "kv")?.title === "磅单信息（自定）" &&
    fingerprint(stripContents(own)) === fingerprint(tweakedUnits) &&
    touchedKv.fields!.filter((k) => golden.weigh_order.fields[k] !== undefined).every((k) => {
      const [row] = kvClusters(SCENARIOS.weigh_order, [k], ctx, own.sections.find((s) => s.kind === "kv")?.fieldContents).flatMap((c) => c.rows);
      return typeof row?.value === "string" && row.value === golden.weigh_order.fields[k];
    }),
  own.sections.find((s) => s.kind === "kv")?.fieldContents,
);
// ③ 241 那张固定表格：照出厂存的那份换完出厂版式之后仍然一格单位都没有（补单位补到固定表格上 = 又回到投诉现场）
const unt241 = upgradeStoredContents({ weigh_order: { dot241: asSavedForUnits(rawWeighImport) } } as TemplateBuckets).weigh_order!.dot241!;
ok(
  "T8d 迁移不许把单位补到固定表格上（那张纸的单位在表头里）",
  cellsOf(unt241).every((c) => bareContent(c.content)) && unt241.sections.every((s) => !s.fieldContents && !s.columnContents),
  cellsOf(unt241).filter((c) => !bareContent(c.content)).map((c) => c.label ?? ownKey(c)),
);
ok(
  "T8e 迁移幂等：补过一次再跑，一个字节都不动（每次启动都跑也不会反复改数据）",
  fingerprint(upgradeStoredContents(unt).weigh_order!.thermal80!) === fingerprint(unt.weigh_order!.thermal80!) &&
    fingerprint(upgradeStoredContents({ weigh_order: { thermal80: own } }).weigh_order!.thermal80!) === fingerprint(own),
);
ok(
  "T8f 迁移挂在存储版本 4 的 migrate 上，不挂在每次载入都跑的 merge 上（否则永远不许人删单位），保存时先清空白内容",
  /STORE_VERSION = 4/.test(storeSrc) &&
    /migrate:[\s\S]{0,900}?upgradeStoredContents\(/.test(storeSrc) &&
    !/merge:[\s\S]{0,400}?upgradeStoredContents/.test(storeSrc) &&
    /sanitizeContents\(/.test(storeSrc),
  { migrate: /migrate:[\s\S]{0,900}?upgradeStoredContents/.test(storeSrc), merge: /merge:[\s\S]{0,400}?upgradeStoredContents/.test(storeSrc) },
);

/* ---------------- T''. `@字段` 只是输入框里的写法：存的一直是 {{字段}}，别添第二套机制 */
// 用户要的是「输入 @ 选字段，底层自动换成占位符」，所以 `@` 与 `{{}}` 必须严格互转：
// 转错一个字段，票面上就是**别的字段**的值——比没单位严重得多。三条钉住：
//  ① 认得全：中文名与 key 都能插，目录里没有的 `@xxx`（邮箱、句子里的 @）原样留着；
//  ② 不抢：一个字段名是另一个的前缀时（@净重 / @净重率），长的那个先试；
//  ③ 往返一致：存出去的串再显示回输入框，与用户当初打的字一模一样。
const weighDict = bindDict(SCENARIOS.weigh_order.fields);
const weighLabel = (k: string) => SCENARIOS.weigh_order.fields.find((f) => f.key === k)?.label;
ok(
  "T9a @ 认中文名也认 key，目录里没有的原样留着（邮箱、句子里的 @ 都不该被改写）",
  fromDisplay("@毛重 kg", weighDict) === "{{gross_weight}} kg" &&
    fromDisplay("@gross_weight kg", weighDict) === "{{gross_weight}} kg" &&
    fromDisplay("抄送 zhang@example.com", weighDict) === "抄送 zhang@example.com" &&
    fromDisplay("@不存在的字段", weighDict) === "@不存在的字段" &&
    fromDisplay("{{gross_weight}} kg", weighDict) === "{{gross_weight}} kg",
  [fromDisplay("@毛重 kg", weighDict), fromDisplay("抄送 zhang@example.com", weighDict)],
);
// 真实词表里挑不出前缀套前缀的名字（下面 T9b2 钉住这件事），所以这一条只能喂一张人造词表：
// 「按最长先试」的实现细节一旦回退成正则替换，@净重率 会被拆成「@净重 + 率」——插进去的是净重，印出来还是净重。
const ambDict: [string, string][] = [["净重", "net_weight"], ["净重率", "net_rate"]];
ok(
  "T9b 一个字段名是另一个的前缀时长的那个先试（@净重率 不被 @净重 抢走前半截）",
  fromDisplay("@净重率", ambDict) === "{{net_rate}}" && fromDisplay("@净重", ambDict) === "{{net_weight}}" &&
    fromDisplay("约@净重率公斤", ambDict) === "约{{net_rate}}公斤",
  [fromDisplay("@净重率", ambDict), fromDisplay("约@净重率公斤", ambDict)],
);
// 词表里确实有前缀套前缀的名字（「毛重」与「毛重时间」、「应付」与「应付大写」），所以这条查的是
// 插完之后绑的是不是**打字那一串**对应的字段：整名打完必须命中它自己，不能被长的或短的抢走。
ok(
  "T9b2 真实字段表里每个 @字段名 都命中自己（毛重 ≠ 毛重时间，应付 ≠ 应付大写）",
  scenarioKeys.every((s) => {
    const dict = bindDict(SCENARIOS[s].fields);
    return SCENARIOS[s].fields.every((f) => fromDisplay(`@${f.label}`, dict) === `{{${f.key}}}` &&
      fromDisplay(`@${f.label} kg`, dict) === `{{${f.key}}} kg`);
  }),
  scenarioKeys.map((s) => {
    const dict = bindDict(SCENARIOS[s].fields);
    return SCENARIOS[s].fields.filter((f) => fromDisplay(`@${f.label}`, dict) !== `{{${f.key}}}`).map((f) => [f.label, fromDisplay(`@${f.label}`, dict)]);
  }).filter((x) => x.length),
);
ok(
  "T9c 存出去的串显示回输入框与打的字一致（来回一次不漂移），目录里没有的旧 key 露出 {{}} 而不是被吞成文字",
  (() => {
    const typed = `约@计价净重公斤（@商品）`;
    const stored = fromDisplay(typed, weighDict);
    return toDisplay(stored, weighLabel) === typed &&
      toDisplay("{{no_such_key}} kg", weighLabel) === "{{no_such_key}} kg" &&
      toDisplay(undefined, weighLabel) === "" &&
      bindingsOf("{{a}} 与 {{ b }} 与 {{a}}").join(",") === "a,b";
  })(),
  toDisplay(fromDisplay("约@计价净重公斤（@商品）", weighDict), weighLabel),
);
// `@` 只是写法，落盘与渲染认的仍是那一个 `{{字段}}`：编辑器里打的字过一遍存储链路，回来还是那串占位符。
ok(
  "T9d 编辑器里 @毛重 kg 存成 {{gross_weight}} kg，导出导入原样，未知字段照样被绑不上清单挑出来",
  (() => {
    const t = structuredClone(acqThermal);
    const typed = fromDisplay("@毛重 kg（@商品）", weighDict);
    t.sections = t.sections.map((sec) => (sec.kind === "kv" ? { ...sec, fieldContents: { ...sec.fieldContents, gross_weight: typed } } : sec));
    const back = roundTrip(t).sections.find((s) => s.kind === "kv")?.fieldContents?.gross_weight;
    return typed === "{{gross_weight}} kg（{{variety_name}}）" && back === typed && unavailableTemplateBindings(t).length === 0 &&
      unavailableTemplateBindings({ ...t, sections: [{ kind: "kv", fields: ["gross_weight"], fieldContents: { gross_weight: "{{no_such}}" } }] } as unknown as ReceiptTemplate).join() === "no_such";
  })(),
);

/* ---------------- T9e/T9f. 清单选中那一下：换掉整截 @xxx，不是在 @ 后面再插一个 @ */
// start 少算一格时框里看着仍是「@毛重 kg」、票面却印成「@@毛重 kg」，而且落盘的是认不出的
// `{{@gross_weight}}`——只有真打一遍键才露得出来，所以这里把下标口径本身钉死。
ok(
  "T9e 选中一项：正在写的 @xxx 整截换成 @中文名，前后写好的字原样留着，绝不多出第二个 @",
  insertMention("@毛", 2, "毛重时间").text === "@毛重时间" && insertMention("@毛", 2, "毛重时间").caret === 5 &&
    insertMention("约@毛", 3, "毛重").text === "约@毛重" && insertMention("约@毛", 3, "毛重").caret === 4 &&
    insertMention("@毛 kg", 2, "毛重").text === "@毛重 kg" && insertMention("@毛 kg", 2, "毛重").caret === 3 &&
    insertMention("约@毛 公斤", 3, "毛重").text === "约@毛重 公斤",
  [insertMention("@毛", 2, "毛重时间"), insertMention("@毛 kg", 2, "毛重")],
);
ok(
  "T9f mentionAt 的 start 就是 @ 的下标；邮箱里那截不算 token（选中也不动它）",
  mentionAt("@毛", 2)?.start === 0 && mentionAt("约@毛", 3)?.start === 1 && mentionAt("@毛重", 3)?.start === 0 &&
    mentionAt("@毛重 kg", 6) === null && mentionAt("抄送 zhang@ma", 12) === null &&
    insertMention("抄送 zhang@ma", 12, "毛重").text === "抄送 zhang@ma" &&
    fromDisplay(insertMention("@毛 kg", 2, "毛重").text, weighDict) === "{{gross_weight}} kg",
  [mentionAt("约@毛", 3), mentionAt("抄送 zhang@ma", 12)],
);

/* ---------------- T10. 框里的 @字段 是一整块：与固定文字分得开、进不到中间、删就是一整块 */
// 「值」那一格里两种东西必须一眼分得开，也要在编辑时就不是同一种东西：固定文字照常打，绑哪个字段
// 是一颗整块。拆块（displaySegments）、把框里的字合成块（parseDisplay）、两侧光标互算（mapCaret）
// 都在 content.ts，编辑器只画不判——判据写两份的话，改一处绑定语法就会让某一边偷偷漏出半截名字。
const weighFields = SCENARIOS.weigh_order.fields;
const blockSegs = displaySegments("约{{net_weight}}公斤", weighFields);
ok(
  "T10a 拆块：前后是普通文字、中间那一块认得出是哪个字段，显示串与 toDisplay 逐字相同",
  blockSegs.length === 3 && blockSegs[0].kind === "text" && blockSegs[0].text === "约" &&
    blockSegs[1].kind === "bind" && blockSegs[1].key === "net_weight" && blockSegs[1].known === true &&
    blockSegs[2].kind === "text" && blockSegs[2].text === "公斤" &&
    segmentsToDisplay(blockSegs) === toDisplay("约{{net_weight}}公斤", weighLabel) &&
    segmentDisplay(blockSegs[1]) === "@净重",
  blockSegs,
);
ok(
  "T10b 认不出的旧 key 也成块，但露出 {{key}} 而不是被吞成中文名——票面会原样印它，得让人看见",
  JSON.stringify(displaySegments("{{legacy_box}} 元", weighFields)) ===
    JSON.stringify([{ kind: "bind", key: "legacy_box", label: "legacy_box", known: false }, { kind: "text", text: " 元" }]) &&
    segmentsToDisplay(displaySegments("{{legacy_box}} 元", weighFields)) === "{{legacy_box}} 元",
  displaySegments("{{legacy_box}} 元", weighFields),
);
// 三条来源合成同一种东西：清单选的块、手打的 @中文名、手写的 {{key}}。哪一路漏了都会出现「框里看着
// 一样、票面印出来的不一样」，而落盘串是唯一真值，所以这里两头都核。
ok(
  "T10c 框里的字合成块：手打的 @中文名 与手写的 {{key}} 都成整块，落盘串与当年 fromDisplay 逐字相同",
  parseDisplay("约@净重公斤", weighFields).stored === "约{{net_weight}}公斤" &&
    JSON.stringify(parseDisplay("约@净重公斤", weighFields).segs) === JSON.stringify(blockSegs) &&
    parseDisplay("{{unit}} 元", weighFields).stored === "{{unit}} 元" &&
    parseDisplay("{{unit}} 元", weighFields).segs.length === 2 &&
    parseDisplay("约@净 公斤", weighFields).stored === "约@净 公斤" &&
    parseDisplay("约@净 公斤", weighFields).segs.every((s) => s.kind === "text") &&
    parseDisplay("抄送 a@b.com", weighFields).stored === "抄送 a@b.com",
  [parseDisplay("约@净重公斤", weighFields), parseDisplay("约@净 公斤", weighFields)],
);
// 块中间的落点必须夹到块的某一侧：光标掉进 `{{` 与 `}}` 之间，再打一个字就把占位符劈成两半，
// 那一格从此既不取值也不印文字，而且票面上看着只是"少了个数字"。
ok(
  "T10d 光标两侧互算：落盘 14 个字的占位符在框里只占 3 格，块内部没有可落脚的位置",
  mapCaret(blockSegs, "display", "stored", 1) === 1 &&
    mapCaret(blockSegs, "display", "stored", 2) === 1 &&
    mapCaret(blockSegs, "display", "stored", 3) === 1 &&
    mapCaret(blockSegs, "display", "stored", 4) === 15 &&
    mapCaret(blockSegs, "display", "stored", 6) === 17 &&
    mapCaret(blockSegs, "stored", "display", 15) === 4 &&
    mapCaret(blockSegs, "stored", "display", 8) === 1 &&
    mapCaret(blockSegs, "stored", "display", 17) === 6,
  [2, 3, 4].map((n) => [n, mapCaret(blockSegs, "display", "stored", n)]),
);
ok(
  "T10e 防呆只挑真会印歪的：没选完的 @、没闭合的 {{；正常绑定和邮箱都不报",
  suspiciousParts("{{net_weight}} 元").length === 0 &&
    JSON.stringify(suspiciousParts("约@ 公斤")) === JSON.stringify(["@"]) &&
    JSON.stringify(suspiciousParts("{{unit 元")) === JSON.stringify(["{{"]) &&
    JSON.stringify(suspiciousParts("单位 元}}")) === JSON.stringify(["}}"]) &&
    suspiciousParts("抄送 a@b.com").length === 0 &&
    JSON.stringify(suspiciousParts("签字 @张三")) === JSON.stringify(["@张三"]),
  ["约@ 公斤", "{{unit 元", "抄送 a@b.com"].map((s) => [s, suspiciousParts(s)]),
);
const chipCss = readFileSync("src/App.css", "utf8");
ok(
  "T10f 块在框里画成 contenteditable=false 的整块并有独立样式（进不到中间，也与固定文字一眼分得开）",
  /contentEditable = "false"/.test(editorUnitSrc) && /dataset\.bind/.test(editorUnitSrc) &&
    /receipt-token/.test(editorUnitSrc) && /\.receipt-token \{/.test(chipCss) &&
    /\.receipt-token\[data-unknown\]/.test(chipCss) &&
    /\.receipt-content-input\[data-placeholder\]:empty::before/.test(chipCss),
  { 样式: (chipCss.match(/receipt-token|receipt-content-input/g) ?? []).length },
);
ok(
  "T10g 那一格的标题就叫「值」（用户要的口径），旧说法「这一格印什么」不再出现在面板上",
  !/这一格印什么/.test(editorUnitSrc) && /上限同值|MAX_CONTENT_CHARS/.test(editorUnitSrc) &&
    /export const MAX_CONTENT_CHARS = 80/.test(readFileSync("src/components/print/receipt/template-json.ts", "utf8")),
  { 上限: (editorUnitSrc.match(/MAX_CONTENT_CHARS/g) ?? []).length },
);
ok(
  "T10h 重画按 DOM 现况判定，选中态只改属性：每敲一个字就重建节点会把刚打的空格吞掉（落盘少个空格），点块时焦点一跑清单就被自己关掉",
  /domSignature\(root\)/.test(editorUnitSrc) && !/dataset\.sig/.test(editorUnitSrc) &&
    /function markPick|const markPick/.test(editorUnitSrc) &&
    /boxRef\.current\?\.contains\(e\.relatedTarget\)/.test(editorUnitSrc) &&
    (editorUnitSrc.match(/paintEditor\(/g) ?? []).length === 3,
  { 重画处: (editorUnitSrc.match(/paintEditor\(/g) ?? []).length },
);
ok(
  "T10i 清单那几枚键的开合只认 keydown：keyup 再按光标算一次会把刚收起的清单弹回来（回车选完、Esc 收起都不生效）",
  /listKey\.current = true/.test(editorUnitSrc) && /if \(listKey\.current\)/.test(editorUnitSrc) &&
    !/open && \["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"\]\.includes\(e\.key\)\)\s*return/.test(editorUnitSrc),
  { 交接: (editorUnitSrc.match(/listKey/g) ?? []).length },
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
  rawWeighCells.filter((c) => c.lineHeight !== 1.3).map((c) => c.label || ownKey(c)),
);
const bigKeys = ["settlement_weight", "payable_amount"];
ok(
  "U2 省下来的高度确实花在字号上：明细表标签 14px、取值 16px、结算重量与金额 18px，编号行与提示行 14px",
  detailCells.every((c) => { const k = ownKey(c); return c.fontSize === (k ? (bigKeys.includes(k) ? 18 : 16) : 14); }) &&
    rawWeighCells.filter((c) => !detailCells.includes(c)).every((c) => c.fontSize === 14),
  [...detailCells.map((c) => [ownKey(c) ?? c.label, c.fontSize]), ...rawWeighCells.filter((c) => !detailCells.includes(c)).map((c) => [c.label ?? ownKey(c), c.fontSize])],
);
// 「结算重量（kg）」这一格在 14px 下要 102px，「单价」那列的表头「单价（元/kg）」比取值宽得多，
// 「王强（磅员）」要 100px——列宽按这三处最紧的格重排过（宽裕的车号、扣重值各让出 2 份）。总和仍是 100 份，S9 那条行宽规矩没被撬动。
// 1.3.0 把单价的取值从「2.86 元/公斤」变成裸「2.86」，最紧的那处仍是表头那一格，所以列宽一个没动。
ok(
  "U3 明细表列宽跟着新字号重排过，且仍是 100 份",
  JSON.stringify(detailSec?.colWidths) === JSON.stringify([14, 11, 13, 14, 13, 13, 11, 11]) &&
    (detailSec?.colWidths ?? []).reduce((a, b) => a + b, 0) === 100,
  detailSec?.colWidths,
);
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
const tweakedTarget = cellsOf(tweaked).find((c) => cellKey(c) === "settlement_weight")!;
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
// 单位搬家那次顺手把这条口径也钉牢了：`refreshUntouchedOverrides` 既挂在每次载入都跑的 merge 上
// （将来往登记表加改版记录不必记得 bump 存储版本），也挂在 migrate 里、且排在 `upgradeStoredContents` 之前
// （补完单位就再也不会撞上"照出厂存过"那条指纹，顺序倒了等于白刷）。
ok(
  "V8 认领旧出厂版式挂在每次载入都跑的 merge 上；migrate 里也在，且跑在补单位之前",
  /merge:[\s\S]{0,400}?refreshUntouchedOverrides\(state\.custom/.test(storeSrc) &&
    /migrate:[\s\S]{0,900}?refreshUntouchedOverrides\(migrateCustom[\s\S]{0,300}?upgradeStoredContents/.test(storeSrc),
  { merge: /refreshUntouchedOverrides/.test(storeSrc), migrate段: /migrate:[\s\S]{0,900}?refreshUntouchedOverrides/.test(storeSrc) },
);
ok(
  "V9 编辑器那条提示两个按钮都接上了：换成新版式走的是与「载入预设…」同一条覆盖路径，但要留着用户自己选的票面字体（升级换版式不该把微软雅黑刷回宋体）；保留我这版有落盘",
  /newerFactoryLayoutFor\(draft\)/.test(editorSrc) &&
    /setDraft\(\{ \.\.\.structuredClone\(freshLayout\), font: draft\.font \}\)/.test(editorSrc) &&
    /writeRefreshDismissal\(refreshHintKey\(freshLayout\)\)/.test(editorSrc) &&
    /换成新版式/.test(editorSrc) &&
    /保留我这版/.test(editorSrc),
);

/* ---------------- W. 预览里的纸边（内容比这一张纸长时，白纸不能一路画下去） */

const appCssSrc = readFileSync("src/App.css", "utf8");
const sheetEdgeCss = appCssSrc.match(/\.receipt-sheet-edge\s*\{[^}]*\}/)?.[0] ?? "";
const previewCallerSrc = previewSrc; // R11 读过的那个文件就是打印弹窗，这里只是给下面的语义起个名字
ok(
  "W1 纸边落在真实纸高上：托架按 sheetMm 换算像素定位，卷纸（null）算不出纸边",
  /sheetMm == null \? 0 : mmToPx\(sheetMm\)/.test(renderSrc) && /className="receipt-sheet-edge" style=\{\{ top: `\$\{sheetPx\}px` \}\}/.test(renderSrc),
  renderSrc.match(/sheetMm == null[^;]*|receipt-sheet-edge[^\n]*/g),
);
ok(
  "W2 只标不裁：盖层吃不到指针、也不给纸面加 overflow（藏起来就没法调超出去的那几行）",
  /pointer-events: none/.test(sheetEdgeCss) && /bottom: 0/.test(sheetEdgeCss) && !/overflow: hidden/.test(sheetEdgeCss) && !/\.receipt-fit[^-][^{]*\{[^}]*overflow: hidden/.test(appCssSrc),
  sheetEdgeCss.trim() || "App.css 里找不到 .receipt-sheet-edge 规则",
);
// 托架测的是纸盒自身高度：一旦有人把它换成 getBoundingClientRect，zoom 之下的读数就跟着缩放走，
// 和按 mm 算的 sheetPx 就不是同一把尺子了
ok("W3 量高度用的是布局像素（offsetHeight），不随显示比例缩放", /fitRef\.current[\s\S]{0,200}?box\.offsetHeight/.test(renderSrc));
ok(
  "W4 两个入口都接上了纸边：编辑器与打印弹窗谁漏一个，那一处就仍旧不截断",
  (editorSrc.match(/<PaperFrame[\s\S]*?>/)?.[0] ?? "").includes("sheetMm=") &&
    (previewCallerSrc.match(/<PaperFrame[\s\S]*?>/)?.[0] ?? "").includes("sheetMm=") &&
    /overflowTip=\{[\s\S]{0,220}?请减少行[\s\S]{0,60}?请减少行/.test(editorSrc),
  { 编辑器: (editorSrc.match(/<PaperFrame[\s\S]*?>/)?.[0] ?? "").includes("sheetMm="), 弹窗: (previewCallerSrc.match(/<PaperFrame[\s\S]*?>/)?.[0] ?? "").includes("sheetMm=") },
);
ok("W5 热敏卷纸永远不画纸边（纸型表里那两档本来就没有纸高）", (["thermal58", "thermal80"] as const).every((p) => PAPER_SPEC[p].heightMm == null && effectivePaperSpec(p, "half").heightMm == null));
// 打印通道搬走的是 #print-root 那一块纸；盖层是托架里它的兄弟节点。挪进 ReceiptDocument 就会被
// 一起搬进打印文档，纸上多出一条谁都没要的虚线——所以这条按源码位置钉住，不接受"看着没问题"
ok(
  "W6 纸边进不了打印通道：盖层只由托架渲染（在 #print-root 之外），两个入口克隆的仍是那块纸",
  renderSrc.indexOf("receipt-sheet-edge") > renderSrc.indexOf("export const MAX_FIT") &&
    (renderSrc.match(/receipt-sheet-edge/g)?.length ?? 0) === 1 &&
    /getElementById\("print-root"\)/.test(previewCallerSrc) &&
    /getElementById\("print-root"\)/.test(editorSrc),
  renderSrc.match(/receipt-sheet-edge/g),
);

/* ---------------- X. 预览里直接拖格线改列宽 */

const printBaseSrc = readFileSync("src/components/print/printPage.ts", "utf8");
ok(
  "X1 拖第 edge 条线只在这一对相邻列之间搬份数：总份数不变、左右邻列一个字节都不动",
  (() => {
    const got = dragColWidths([1, 1, 1, 1], 1, 0.1);
    return got[0] === 1 && got[3] === 1 && Math.abs(got.reduce((a, b) => a + b, 0) - 4) < 0.002;
  })(),
  dragColWidths([1, 1, 1, 1], 1, 0.1),
);
// 位移换算成"占整张表宽的比例"而不是像素减份数：预览整张纸被 zoom 缩过，比值才与显示比例无关
ok(
  "X2 拖 1/4 张表宽 = 左列多 total/4 份（这里 total=6，所以 2 份变 3.5 份，与显示缩放无关）",
  (() => {
    const got = dragColWidths([2, 2, 1, 1], 0, 0.25);
    return Math.abs(got[0] - 3.5) < 0.002 && Math.abs(got[1] - 0.5) < 0.002;
  })(),
  dragColWidths([2, 2, 1, 1], 0, 0.25),
);
ok(
  "X3 往任一侧拖到底都不把一列拖没：两列各自封在 0.2 份以上，和仍是原来那两份",
  JSON.stringify(dragColWidths([1, 1], 0, -9)) === JSON.stringify([0.2, 1.8]) && JSON.stringify(dragColWidths([1, 1], 0, 9)) === JSON.stringify([1.8, 0.2]),
  { 拖到左: dragColWidths([1, 1], 0, -9), 拖到右: dragColWidths([1, 1], 0, 9) },
);
ok(
  "X4 最右那条线（纸边）与越界下标原样返回：写不出 undefined 权重，也就不会把 colgroup 撑歪",
  JSON.stringify(dragColWidths([1, 1, 1], 2, 0.3)) === JSON.stringify([1, 1, 1]) && JSON.stringify(dragColWidths([1, 1, 1], -1, 0.3)) === JSON.stringify([1, 1, 1]),
);
ok(
  "X5 拖拽柄只在编辑器给了回写口时才出现，最右一列不给，纸面也只在有柄时才加 relative（打印弹窗那张纸一个字节不变）",
  /const edge = onColWidths && at \? colEdgeAtRight/.test(renderSrc) &&
    /edge != null \? "relative" : ""/.test(renderSrc) &&
    (renderSrc.match(/receipt-col-resizer/g)?.length ?? 0) === 1,
  renderSrc.match(/const edge = [^\n]*|receipt-col-resizer/g),
);
ok(
  "X6 按下即拖（无长按、无位移阈值），但拖完这一下不顺手选中格子",
  /onPointerDown=\{\(e\) => beginDrag\(e, edge\)\}/.test(renderSrc) &&
    /onClick=\{\(e\) => e\.stopPropagation\(\)\}/.test(renderSrc) &&
    !/Math\.abs\(e\.clientX - /.test(renderSrc),
  renderSrc.match(/onPointerDown=[^\n]*|onClick=[^\n]*/g),
);
// 拖拽柄在 #print-root 之内（它必须长在格子上才拖得准），所以靠 printPage 的基础样式在量高度之前就藏掉
ok(
  "X7 拖拽柄进不了纸：printPage 基础样式里 display:none，和占位行同一处口径",
  /\.receipt-col-resizer \{ display: none !important; \}/.test(printBaseSrc),
  printBaseSrc.match(/\.receipt-[a-z-]+ \{ display: none[^}]*\}/g),
);
ok(
  "X8 编辑器把回写接到 updateSection 的 colWidths 上（拖完改的是那一段表格，不是整张模板）",
  /onColWidths=\{\(id, w\) => updateSection\(id, \{ colWidths: w \}\)\}/.test(editorSrc) && !/onColWidths/.test(previewCallerSrc),
  { 编辑器: /onColWidths=/.test(editorSrc), 弹窗里出现: /onColWidths/.test(previewCallerSrc) },
);

// 用户实测报的那一条：拖这条线，动的却是后面那一列。柄与线只差一个下标，所以拿真出厂版式逐格打：
// 每一格的右边线必须落在「本格最后一列」与「下一列」之间，而且拖它只有这一对的份数变。
// 合并格（width>1）是这条规则最容易露馅的地方，出厂固定表格里就有跨列格。
const x9Grids = factoryTemplates.flatMap((t) => t.sections.filter((s) => s.kind === "grid").map((s) => [`${t.name}/${t.paper}`, s] as const));
const x9Drift: string[] = [];
let x9Merged = 0;
for (const [who, sec] of x9Grids) {
  const layout = placeGridCells(sec.rows ?? []);
  const base = Array.from({ length: layout.width }, () => 1);
  for (const cell of layout.cells) {
    const edge = colEdgeAtRight(cell.col, cell.width, layout.width);
    if (edge === undefined) continue;
    if (cell.width > 1) x9Merged++;
    if (edge !== cell.col + cell.width - 1) x9Drift.push(`${who} 线错位 @行${cell.row}列${cell.col}宽${cell.width} → edge=${edge}`);
    const changed = dragColWidths(base, edge, 0.1).map((w, i) => (w === base[i] ? -1 : i)).filter((i) => i >= 0);
    if (changed.join() !== [edge, edge + 1].join()) x9Drift.push(`${who} @行${cell.row}列${cell.col}宽${cell.width} 拖 edge=${edge} 却动了列 ${changed.join("/")}`);
  }
}
ok(
  "X9 拖柄落在格子右边那条线上（本格最后一列与下一列之间），跨列格也算对；写成 col+width 就是拖这条线动后面那列",
  x9Grids.length > 0 &&
    x9Merged > 0 &&
    x9Drift.length === 0 &&
    colEdgeAtRight(0, 2, 4) === 1 &&
    colEdgeAtRight(0, 4, 4) === undefined &&
    /const edge = onColWidths && at \? colEdgeAtRight\(at\.col, at\.width, cols\)/.test(renderSrc),
  { 固定表格数: x9Grids.length, 跨列格: x9Merged, 越界样例: colEdgeAtRight(0, 4, 4), 偏差: x9Drift.slice(0, 8) },
);

/* ---------------------------------------------------------------- 票面字体（F 段） */
// 字体这一维只有一个真值来源：`types.ts::FONT_LABEL`（中文名给编辑器、代号给存储与分享 JSON、
// 字体栈给渲染器）。第二份清单一旦出现，就是「下拉里有、导出去认不出」或「栈里有、选不到」那一类
// 只在现场出纸时才暴露的分叉。
const templateJsonSrc = readFileSync("src/components/print/receipt/template-json.ts", "utf8");
const queuePrintSrc = readFileSync("src-tauri/src/queue_print.rs", "utf8");
ok(
  "F1 字体只有一张表：编辑器选项与分享 JSON 的取值范围都由 FONT_LABEL 推出，渲染器里不再留第二串宋体",
  /options=\{\(Object\.keys\(FONT_LABEL\)/.test(editorUnitSrc) &&
    /font: z\.enum\(Object\.keys\(FONT_LABEL\)/.test(templateJsonSrc) &&
    !/SimSun/.test(renderSrc) &&
    /fontStack\(template\.font\)/.test(renderSrc),
  { 编辑器列了硬编码字体: /"(微软雅黑|黑体|仿宋|楷体)"/.test(editorUnitSrc), 渲染器仍写死: /SimSun/.test(renderSrc) },
);
ok(
  "F2 缺省与兜底都不许换字：不填=出厂那串宋体，填了个认不出的代号也回宋体（回 undefined 会让票面掉进界面默认雅黑，等于悄悄改版）",
    fontStack().fontFamily === '"SimSun", "宋体", "NSimSun", serif' &&
    fontStack("song").fontFamily === fontStack().fontFamily &&
    fontStack("华文中宋" as never).fontFamily === fontStack().fontFamily &&
    (Object.keys(FONT_LABEL) as (keyof typeof FONT_LABEL)[]).every((k) => /^"[A-Za-z ]+", /.test(fontStack(k).fontFamily)),
  { 缺省: fontStack().fontFamily, 乱填: fontStack("华文中宋" as never).fontFamily },
);
{
  // 真跑一遍导出→导入：字体这一项在分享文件里必须活着回来，不带这一项的老文件必须仍是「没填」
  const base = defaultTemplate("weigh_order", "A4");
  const roundTrip = parseTemplateJson(serializeTemplateJson({ ...base, font: "yahei" })).font;
  const untouched = parseTemplateJson(serializeTemplateJson(base)).font;
  ok(
    "F3 分享 JSON 往返带着字体走：导出设了微软雅黑再导进来还是微软雅黑；没填过的照旧没填（不许被补成默认值以外的东西）",
    roundTrip === "yahei" && untouched === undefined,
    { 往返: roundTrip, 未填: String(untouched) },
  );
}
ok(
  "F4 通道口径不许半接：热敏（ESC/POS）与 GDI 队列机都不读这一项——机头字库和宋体位图是硬件定的。所以 ESC/POS 与 Rust 那侧必须干净，编辑器说明必须写明只管预览与窗口打印",
  !/template\.font|fontStack/.test(escposSrc) &&
    !/font_stack|yahei/i.test(queuePrintSrc) &&
    /to_nul_wide\("宋体"\)/.test(queuePrintSrc) &&
    /热敏小票机打的是机头自带字库/.test(editorUnitSrc) &&
    /只管 A4 \/ 241 的预览与出纸/.test(editorUnitSrc),
  { escpos读了字体: /template\.font/.test(escposSrc), Rust里出现别的字面: /yahei/i.test(queuePrintSrc) },
);

const f5Base = defaultTemplate("weigh_order", "A4");
ok(
  "F5 存盘侧不吃字体：落盘前唯一的改写是 sanitizeContents，它必须原样带着 font（丢了就是「屏上换了、下次打开又回宋体」）",
  sanitizeContents({ ...f5Base, font: "yahei" }).font === "yahei" &&
    normalizeTemplate({ ...f5Base, font: "yahei" }).font === "yahei",
  { 存盘: sanitizeContents({ ...f5Base, font: "yahei" }).font, 取用: normalizeTemplate({ ...f5Base, font: "yahei" }).font },
);
{
  // 只改字体也算「这一格我动过」：版式指纹必须认这一项，否则下次预设刷新会把它悄悄换回出厂那份。
  // 241 出厂预设这轮自带雅黑，所以「改字体」的样本要换成与出厂不同的一种（宋体）来验。
  const f6Presets = presetsFor("weigh_order", "dot241");
  const f6Preset = f6Presets.find((p) => p.name.includes("原料称重结算单")) ?? f6Presets[1];
  const f6Untouched = matchPreset(f6Preset, f6Presets);
  const f6FontOnly = matchPreset({ ...f6Preset, font: "song" as const }, f6Presets);
  ok(
    "F6 字体进版式指纹：原样撞预设（能被静默升级），只改字体就不撞（预设再改版也不许把人家选的字体换回去）",
    f6Preset.font === "yahei" && f6Untouched >= 0 && f6FontOnly === -1 && fingerprint(f6Preset) !== fingerprint({ ...f6Preset, font: "song" }),
    { 原样撞第几项: f6Untouched, 只改字体撞第几项: f6FontOnly, 出厂字体: f6Preset.font },
  );
}
{
  // 241 出厂默认字体 = 微软雅黑（2026-12-09）；A4 / 热敏、以及被登记为「历史」的旧出厂那份都不动。
  const f8Raw = presetsFor("weigh_order", "dot241").find((p) => p.name.includes("原料称重结算单"));
  ok(
    "F8 241 出厂默认字体改成微软雅黑，A4 / 热敏 / 原料单历史那份都不跟着变",
    defaultTemplate("weigh_order", "dot241").font === "yahei" &&
      defaultTemplate("outbound_voucher", "dot241").font === "yahei" &&
      f8Raw?.font === "yahei" &&
      defaultTemplate("weigh_order", "A4").font === undefined &&
      defaultTemplate("weigh_order", "thermal80").font === undefined &&
      defaultTemplate("quality_report", "dot241").font === "yahei" &&
      oldRawWeigh.font === undefined,
    {
      收购241: defaultTemplate("weigh_order", "dot241").font,
      A4: defaultTemplate("weigh_order", "A4").font,
      原料单历史: oldRawWeigh.font,
    },
  );
  // 已存过、没设字体的老覆盖（宋体）取出来仍是宋体：出厂标的是工厂那份，不回头改站点存的覆盖
  const f8Stored = normalizeTemplate({ ...defaultTemplate("weigh_order", "dot241"), font: undefined });
  ok("F8b 站点存过的 241 覆盖没写字体 → 取用仍是宋体（工厂默认不越过已存覆盖）", f8Stored.font === undefined && fontStack(f8Stored.font).fontFamily.includes("SimSun"));
}
ok(
  "F7 宋体加粗那句提示挂在字体上：勾了加粗且当前是宋体（含没填）才出现，且字体得真从整张模板传到手格面板——漏传这一项 font 恒为 undefined，那句提示就变成永远在说宋体",
    /宋体是合成粗体/.test(editorUnitSrc) &&
    /「票面字体」换成黑体/.test(editorUnitSrc) &&
    /font=\{draft\.font\}/.test(editorUnitSrc) &&
    /<GridEditor[^>]*font=\{font\}/.test(editorUnitSrc),
  {
    有判据: /\(font \?\? "song"\) === "song"/.test(editorUnitSrc),
    有文案: /宋体是合成粗体/.test(editorUnitSrc),
    传了字体: /font=\{draft\.font\}/.test(editorUnitSrc),
  },
);

/* ---------------- Y. 可打印区域内缩（241 装订边压进来时，站点把正文让开） */

const ySpec241 = PAPER_SPEC.dot241;
ok(
  "Y1 没写内缩 = 纸型默认边距，四种纸一个都不动（存过旧版模板的站点票面分毫不变）",
  PAPER_KINDS.every((p) => JSON.stringify(resolveMarginMm(PAPER_SPEC[p])) === JSON.stringify(PAPER_SPEC[p].marginMm)),
);
ok(
  "Y2 只写一侧就只改那一侧，其余照纸型默认",
  JSON.stringify(resolveMarginMm(ySpec241, { left: 18 })) === JSON.stringify({ top: 6, right: 10, bottom: 6, left: 18 }),
  resolveMarginMm(ySpec241, { left: 18 }),
);
ok(
  "Y3 脏值不跟着排版：NaN / 字符串退回纸型默认，负数按 0（贴边），超出单侧上限的夹到 60",
  resolveMarginMm(ySpec241, { top: NaN }).top === ySpec241.marginMm.top &&
    resolveMarginMm(ySpec241, { right: "20" as unknown as number }).right === ySpec241.marginMm.right &&
    resolveMarginMm(ySpec241, { left: undefined }).left === ySpec241.marginMm.left &&
    resolveMarginMm(ySpec241, { left: -5 }).left === 0 &&
    resolveMarginMm(ySpec241, { left: 500 }).left === 60,
  { 负数: resolveMarginMm(ySpec241, { left: -5 }), 超界: resolveMarginMm(ySpec241, { left: 500 }) },
);
ok(
  "Y4 两侧之和吃穿版面时按比例往回收，收完正文仍守住 40mm（58 卷纸是最窄的那张）",
  (() => {
    const m = resolveMarginMm(PAPER_SPEC.thermal58, { left: 60, right: 60 });
    const v = resolveMarginMm({ ...ySpec241, heightMm: 93.1 }, { top: 60, bottom: 60 });
    return (
      m.left + m.right <= 58 - 40 + 1e-9 && m.left > 0 &&
      v.top + v.bottom <= 93.1 - 40 + 1e-9 && v.top > 0
    );
  })(),
  { 横向: resolveMarginMm(PAPER_SPEC.thermal58, { left: 60, right: 60 }), 纵向: resolveMarginMm({ ...ySpec241, heightMm: 93.1 }, { top: 60, bottom: 60 }) },
);
ok(
  "Y5 拖的方向对得上手感：拖左边那条 = 左边距变大，拖右边那条 = 右边距变小（线往纸心走就是让开）",
  dragMarginMm(ySpec241, ySpec241.marginMm, "left", 6).left === 16 &&
    dragMarginMm(ySpec241, ySpec241.marginMm, "right", 6).right === 4 &&
    dragMarginMm(ySpec241, ySpec241.marginMm, "bottom", -4).bottom === 10,
  dragMarginMm(ySpec241, ySpec241.marginMm, "left", 6),
);
ok(
  "Y6 0.5mm 吸附：拖出 13.7 也落在 13.5，联单的格线按毫米排，报小数点后一位的数读不出来",
  dragMarginMm(ySpec241, { ...ySpec241.marginMm, left: 10 }, "left", 3.7).left === 13.5 &&
    dragMarginMm(ySpec241, { ...ySpec241.marginMm, left: 10 }, "left", 3.3).left === 13.5,
);
ok(
  "Y7 拖到底不越界：宽纸到单侧上限 60mm；窄纸先被正文下限截住，对边让得越多这一侧的余量越小",
  dragMarginMm(ySpec241, ySpec241.marginMm, "left", 999).left === 60 &&
    dragMarginMm(PAPER_SPEC.thermal58, { ...PAPER_SPEC.thermal58.marginMm, right: 10 }, "left", 999).left === 58 - 40 - 10 &&
    Math.abs(dragMarginMm({ ...ySpec241, heightMm: 93.1 }, { ...ySpec241.marginMm, bottom: 20 }, "top", 999).top - (93.1 - 40 - 20)) < 1e-6,
  dragMarginMm(PAPER_SPEC.thermal58, { ...PAPER_SPEC.thermal58.marginMm, right: 10 }, "left", 999),
);
ok(
  "Y8 卷纸纵向没有纸高可依据（长度随内容走），上/下只受单侧上限管，不许因此拖不动",
  dragMarginMm(PAPER_SPEC.thermal58, PAPER_SPEC.thermal58.marginMm, "top", 999).top === 60 &&
    dragMarginMm(PAPER_SPEC.thermal80, PAPER_SPEC.thermal80.marginMm, "bottom", -999).bottom === 60,
  dragMarginMm(PAPER_SPEC.thermal58, PAPER_SPEC.thermal58.marginMm, "top", 999),
);
// 打印通道拿的是 @page 的 margin，托架画的是同一份 marginMm：两处必须从同一个 spec 出，
// 否则屏幕上让开了、纸上没让开——这条通道卖的正是所见即所得。
ok(
  "Y9 一份几何供三处：等分定高、内缩定边距，contentBoxMm 与 @page 用的是同一个数",
  (() => {
    const g = effectivePaperSpec("dot241", "third", { left: 20, right: 20 });
    const box = contentBoxMm(g);
    return g.heightMm === 93.1 && g.marginMm.left === 20 && g.widthMm === 241 && box.widthMm === 201 && box.heightMm !== null && Math.abs(box.heightMm - 81.1) < 0.01;
  })(),
  contentBoxMm(effectivePaperSpec("dot241", "third", { left: 20, right: 20 })),
);
ok(
  "Y10 内缩不改纸宽：@page size 仍是整张 241，驱动送的是那张连续纸（收窄的只有边距）",
  effectivePaperSpec("dot241", "half", { left: 30 }).widthMm === 241 && effectivePaperSpec("A4", "half", { left: 30 }).widthMm === 210,
);
ok(
  "Y11 分享 JSON 带得住这一项：导出再读回来仍是那一边，别的边没被顺手补成绝对值",
  (() => {
    const src = { ...defaultTemplate("weigh_order", "dot241"), marginMm: { left: 18 } };
    const back = parseTemplateJson(serializeTemplateJson(src));
    return JSON.stringify(back.marginMm) === JSON.stringify({ left: 18 });
  })(),
  parseTemplateJson(serializeTemplateJson({ ...defaultTemplate("weigh_order", "dot241"), marginMm: { left: 18 } })).marginMm,
);
// 内缩参与版式指纹（`fingerprint` 除 id/updatedAt/name 外全算），所以只拖过边距的那份
// 不会被「存过但一格没改」的静默升级换回出厂那份——人家明明动过。
ok(
  "Y12 只改边距也算「这一格我动过」：不撞预设，预设再改版也不许把人家让开的装订边换回去",
  (() => {
    const presets = presetsFor("weigh_order", "dot241");
    const one = presets[0];
    return matchPreset(one, presets) >= 0 && matchPreset({ ...one, marginMm: { left: 18 } }, presets) === -1;
  })(),
);
ok(
  "Y13 码的宽度预算跟着收窄：定长纸按内缩后的正文算，热敏仍以机内栅格为上限（给得再宽也印不出去）",
  printableMm("dot241", 201) === 201 && printableDots("dot241", 201) === Math.round(201 / DOT_MM) && printableDots("thermal58", 100) === 384,
  { 收窄后: printableMm("dot241", 201), 58: printableDots("thermal58", 100) },
);
ok(
  "Y14 接线：两个入口都把这张模板的内缩交给了几何（预览与打印同一份），拖柄只挂在编辑器",
  /effectivePaperSpec\(draft\.paper, division, draft\.marginMm\)/.test(editorSrc) &&
    /const geom = effectivePaperSpec\(paper, division, tpl\.marginMm\)/.test(previewCallerSrc) &&
    /effectivePaperSpec\(p, division, tpl\.marginMm\)/.test(previewCallerSrc) &&
    /onMarginsChange=\{canEdit \?/.test(editorSrc) &&
    !/onMarginsChange/.test(previewCallerSrc),
  { 编辑器有拖柄: /onMarginsChange=/.test(editorSrc), 弹窗里出现: /onMarginsChange/.test(previewCallerSrc) },
);
ok(
  "Y15 辅助线进不了纸：盖层由托架渲染（在 #print-root 之外），整页打印兜底那条路也显式删掉",
  renderSrc.indexOf("receipt-margin-layer") > renderSrc.indexOf("export const MAX_FIT") &&
    (renderSrc.match(/receipt-margin-layer/g)?.length ?? 0) === 1 &&
    /\.receipt-margin-layer \{\s*display: none !important;/.test(appCssSrc),
  renderSrc.match(/receipt-margin-layer/g),
);

ok(
  "Y16 落盘只写动过的那一边：没碰过的三条线不跟着存成绝对值（今后改纸型默认边距才不会被按住不动）",
  JSON.stringify(toMarginOverride(ySpec241, { top: 6, right: 10, bottom: 6, left: 18 })) === JSON.stringify({ left: 18 }) &&
    toMarginOverride(ySpec241, { top: 6, right: 10, bottom: 6, left: 10 }) === undefined &&
    JSON.stringify(resolveMarginMm(ySpec241, toMarginOverride(ySpec241, dragMarginMm(ySpec241, ySpec241.marginMm, "top", 12)))) ===
      JSON.stringify(dragMarginMm(ySpec241, ySpec241.marginMm, "top", 12)),
  toMarginOverride(ySpec241, { top: 6, right: 10, bottom: 6, left: 18 }),
);
ok(
  "Y17 编辑器拖完存的是折过的内缩，不是整份四边",
  /patch\(\{ marginMm: toMarginOverride\(paperSpecOf\(draft\.paper\), m\) \}\)/.test(editorSrc),
);

/* ---------------- Z. 「货物类别」取商品归类（2026-12-07 改口径） */
// 现场指着票上那格「DG」问是不是把 id 印上去了。它印的一直是 `grain_variety.code`（助记码），
// 不是自增 id，但字段名叫「货物类别」而库里真有一列 `category`（主粮/油料）——错位就在这。
// 现在类别取 category，编码另立 `variety_code` 键，谁要哪一格都能绑到。
const zGoods = String(SCENARIOS.weigh_order.resolveField("goods_type", ctx));
const zCode = String(SCENARIOS.weigh_order.resolveField("variety_code", ctx));
ok(
  "Z1 货物类别=商品归类、商品编码=编码，两个键各取各的（把编码当类别印上票就是这次投诉的形状）",
  zGoods === String(ctx.order?.variety_category) && zCode === String(ctx.order?.variety_code) && zGoods !== zCode,
  { 类别: zGoods, 编码: zCode },
);
const zNoCat = { ...ctx, order: { ...ctx.order!, variety_category: null } };
ok(
  "Z2 站里没维护归类时印「—」，不许悄悄回落到编码（回落了投诉的那格又回来了，还看不出为什么）",
  String(SCENARIOS.weigh_order.resolveField("goods_type", zNoCat)) === "—",
);
const zFields = SCENARIOS.weigh_order.fields.filter((f) => f.key === "goods_type" || f.key === "variety_code");
ok(
  "Z3 字段目录里两枚都在，说法分开（同名「货物类别」出现两次，编辑器里就选不出该绑哪个）",
  zFields.length === 2 &&
    zFields.find((f) => f.key === "goods_type")?.label === "货物类别" &&
    zFields.find((f) => f.key === "variety_code")?.label === "商品编码",
  zFields.map((f) => [f.key, f.label]),
);

console.log(fails === 0 ? "\n全部通过" : `\n${fails} 条不通过`);
process.exit(fails === 0 ? 0 : 1);

/** 给上面两处 `Extract` 用的样板值：只取其类型，不参与运行 */
const l0 = { kind: "text", text: "" } as import("../../src/lib/native").NativePrintLine;
