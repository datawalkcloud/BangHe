/**
 * 通用小票渲染器：拿到「模板 + 上下文」就能画出任意场景的票据。
 *
 * 与旧 sheets.tsx 的区别——这里没有任何业务字段的硬编码，全部走模板里的区块定义，
 * 区块的取值靠 scenarios.tsx 的 resolveField / tableRows。新增字段、改版式都不动这里。
 *
 * 两种版式（`ReceiptLayout`）：
 *  - `receipt` 小票风格：窄条、居中抬头、虚线分隔、标签左值右、无框表格、下划线署名。
 *    这一版的行序与 `escpos.ts` 一一对齐（票头 → 分隔线 → 区块 → 票尾），
 *    所以"预览什么样，热敏纸上就什么样"是有依据的，不是靠肉眼调出来的近似。
 *  - `sheet` 单据风格：分栏网格 + 带框表格 + 方框署名，给 A4 台账 / 日报表这类宽表用。
 *
 * 页面几何（纸宽 mm、页边距 mm）只写在这里，打印通道（`../printPage.ts`）直接把这块 DOM
 * 克隆进打印文档，因此屏幕与纸张是同一份排版，不存在"预览一套、打印一套"。
 */
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { OUTBOUND_KIND, type PaperId } from "@/lib/constants";
import { getSpec } from "./scenarios";
import { colEdgeAtRight, dragColWidths, placeGridCells, type GridPosition } from "./grid-layout";
import { dragMarginMm, paperSpecOf, MM_TO_PX, defaultLayout, isRollPaper, mmToPx, type MarginMm, type PaperSpec, type ReceiptLayout } from "./paper";
import { QrGraphic } from "./QrGraphic";
import { BarcodeGraphic } from "./BarcodeGraphic";
import { measureCode128 } from "./code128";
import { printableDots, scaleOf } from "./code-size";
import { BLOCK_LABEL, fontStack, gridValueLines, isValueCell, type CodeStyle, type FieldKind, type ReceiptContext, type ReceiptScenario, type ReceiptSection, type ReceiptTemplate, type ScenarioSpec } from "./types";
import { fillContent, hasContent, primaryBinding, renderContent } from "./content";
import { isCustomFieldBinding, readCustomFieldBinding } from "@/lib/custom-fields";
import { isFeeBinding, readFeeBinding } from "@/lib/fee-binding";

// 新旧出厂抬头随单据类型变化，保留站点自定义抬头。
export function receiptTitle(template: ReceiptTemplate, ctx: ReceiptContext): string {
  if (template.scenario === "outbound_voucher" && ctx.outbound &&
      (template.title === "出库磅单" || template.title === "销售单" || template.title === "销售台账")) {
    // 票面抬头跟侧栏菜单口径：销售出库印「销售台账」，登记出库仍印自己的单据名
    return ctx.outbound.kind === "sale" ? "销售台账" : OUTBOUND_KIND[ctx.outbound.kind].label;
  }
  return template.title;
}

interface EditorSelection {
  sectionId?: string;
  cell?: GridPosition;
}

/** 数字类字段用等宽：票面上的金额/重量要能一列对齐地读 */
function valueClass(kind: FieldKind): string {
  if (kind === "money" || kind === "weight" || kind === "ton" || kind === "percent") return "font-mono";
  return "";
}

const isNumericField = (kind: FieldKind) => kind === "money" || kind === "weight" || kind === "ton" || kind === "percent";

/** 场景 → 该场景的"这是哪张单、哪一天" */
const DOC_BY_SCENARIO: Record<ReceiptScenario, (ctx: ReceiptContext) => { docNo: string; dateText: string } | null> = {
  weigh_order: (c) => (c.order ? { docNo: c.order.order_no, dateText: c.order.business_date } : null),
  quality_report: (c) => (c.qc ? { docNo: c.qc.report_no, dateText: c.qc.inspected_at.slice(0, 10) } : null),
  settlement_voucher: (c) => (c.settlement ? { docNo: c.settlement.settle_no, dateText: c.settlement.business_date } : null),
  payment_receipt: (c) => (c.payment ? { docNo: c.payment.pay_no, dateText: c.payment.paid_at.slice(0, 10) } : null),
  outbound_order: (c) => (c.outbound ? { docNo: c.outbound.order_no, dateText: c.outbound.business_date } : null),
  outbound_voucher: (c) => (c.outbound ? { docNo: c.outbound.order_no, dateText: c.outbound.business_date } : null),
  daily_report: (c) => (c.daily ? { docNo: `日报 ${c.daily.date}`, dateText: c.daily.date } : null),
  ledger: (c) => (c.ledgerRows?.length ? { docNo: `台账 ${c.ledgerRows[0].business_date}`, dateText: c.ledgerRows[0].business_date } : null),
};

/**
 * 票头用的单据号与日期。
 *
 * 传 scenario 就照模板的场景取，不传才从上下文倒推——倒推这件事本身是有坑的：
 * 付款小票的上下文里同时挂着 payment 和 settlement，先判 settlement 就会把票头印成结算单号。
 */
export function docMeta(ctx: ReceiptContext, scenario?: ReceiptScenario): { docNo: string; dateText: string } {
  if (scenario) {
    const hit = DOC_BY_SCENARIO[scenario](ctx);
    if (hit) return hit;
  }
  switch (ctx.order ? "weigh" : ctx.qc ? "qc" : ctx.settlement ? "settle" : ctx.payment ? "pay" : ctx.outbound ? "outbound" : ctx.daily ? "daily" : "ledger") {
    case "weigh":
      return { docNo: ctx.order!.order_no, dateText: ctx.order!.business_date };
    case "qc":
      return { docNo: ctx.qc!.report_no, dateText: ctx.qc!.inspected_at.slice(0, 10) };
    case "settle":
      return { docNo: ctx.settlement!.settle_no, dateText: ctx.settlement!.business_date };
    case "pay":
      return { docNo: ctx.payment!.pay_no, dateText: ctx.payment!.paid_at.slice(0, 10) };
    case "outbound":
      return { docNo: ctx.outbound!.order_no, dateText: ctx.outbound!.business_date };
    case "daily":
      return { docNo: `日报 ${ctx.daily!.date}`, dateText: ctx.daily!.date };
    default:
      return { docNo: ctx.ledgerRows?.length ? `台账 ${ctx.ledgerRows[0].business_date}` : "台账", dateText: ctx.ledgerRows?.[0]?.business_date ?? "" };
  }
}

/** 把 text 区块里的 {{key}} 占位替换成对应字段值 */
function renderText(tpl: string, ctx: ReceiptContext, scenario: ReceiptScenario): ReactNode {
  const spec = getSpec(scenario);
  const parts = tpl.split(/(\{\{[^}]+\}\})/g);
  return parts.map((p, i) => {
    const m = p.match(/\{\{(.+?)\}\}/);
    if (!m) return <span key={i}>{p}</span>;
    return (
      <span key={i} className={valueClass("text")}>
        {spec.resolveField(m[1], ctx)}
      </span>
    );
  });
}

/**
 * ReactNode → 纯文本。
 *
 * 与 `escpos.ts` 的 `asText` 同规则：字段解析器目前一律返回字符串，真出现节点时宁可给空串，
 * 也绝不把 `[object Object]` 编进二维码——那是一张扫不出来、又看不出哪儿错的废票。
 */
function asPlainText(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

/**
 * 只做 {{key}} 替换、返回字符串（二维码载荷要的是字符串，不是节点）。
 *
 * 占位符语法与「内容模板」共用同一份实现，别再留第二套正则——两处认的写法一旦分叉，
 * 票面上就会出现"预览有、纸上没有"的那类占位符。
 */
const fillPlaceholders = fillContent;

/**
 * 一处内容解析成票面节点（`content.ts::renderContent`，三个通道同一个拼法）。
 *
 * `own` = 这一处自己那个字段（kv 行是行字段、表格列是本行的列、格子是模板里第一个绑定），
 * 它取不到值时整串不印，别印成「— kg」。
 * 没写内容模板时原样交取值节点；写了模板却取不到纯文本的节点也原样留着——
 * 宁可少一段拼法，也不把节点吞成空串。
 */
function contentNode(tpl: string | undefined, own: string | undefined, raw: ReactNode, resolve: (key: string) => string): ReactNode {
  if (!hasContent(tpl)) return raw;
  // 主字段是真空值或本来就是个节点（字段解析器目前一律给字符串，真出现节点时别硬塞进字符串里拼）：
  // 交给 renderContent 也只会原样返回，不如把节点留着。
  if (own && !asPlainText(raw)) return raw;
  return renderContent(tpl, own, resolve);
}

/**
 * 分隔线。
 *
 * 小票机上是一整行 `-`；这里用 1px 虚线，物理宽度与纸同宽，视觉上就是那一行点。
 * 单据风格沿用原来的粗实线——A4 上那样更像一张表。
 */
function Rule({ layout }: { layout: ReceiptLayout }) {
  return layout === "receipt" ? (
    <div className="my-1 border-t border-dashed border-black" />
  ) : (
    <div className="my-1 border-t-2 border-black" />
  );
}

/** 字段区里按场景目录分组切出来的一段 */
export interface KvCluster {
  /** 场景目录里的分组名，票面上直接当小标题用 */
  group: string;
  rows: { key: string; label: string; kind: FieldKind; value: ReactNode }[];
}

/**
 * 把一个字段区选中的字段按场景目录的 `group` **切段**（不重排）。
 *
 * 这么做是为了让「票面有几个小标题」和「模板里有几个区块」脱钩：从前码单要印 5 段标题，
 * 就得建 5 个字段区，编辑器左侧于是重复出现 5 份完整的字段勾选面板。现在一个区块装下全部
 * 字段，标题跟着字段自己的分组走。
 *
 * 只与**紧邻的上一段**合并——同组但被别的组隔开来的字段，各自成段，顺序原样保留。
 * 从前这里是"找同名组合并"，于是把某个字段挪到「重量明细」之后，票面上它却又跳回第一段：
 * 编辑器里看到的顺序和纸上印出来的顺序不是一回事。段的顺序由字段顺序决定，
 * `escpos.ts` 调的就是本函数，热敏纸与预览一起跟着这条规则走。
 */
export function kvClusters(
  spec: ScenarioSpec,
  fields: string[],
  ctx: ReceiptContext,
  contents?: Record<string, string>,
): KvCluster[] {
  const clusters: KvCluster[] = [];
  // 内容模板里的 {{字段}} 认本场景字段，与区块正文/二维码同一套解析
  const resolve = (key: string) => asPlainText(spec.resolveField(key, ctx));
  for (const key of fields) {
    // 档案字段（`cf:<id>`，03 §9.31）的标签出票那一刻按 id 现取：站长改了字段名，
    // 票面跟着换名，与台账 / 详情 / 列表同一条口径。模板里存死的只有 id。
    const archived = readCustomFieldBinding(key, ctx);
    // 取不到档案字段就整行不印，两种情形都要挡：
    //  · deleted —— 站长了这个字段、模板还指着它。票上留一行「已删除的档案字段 —」比这行
    //    直接消失更糟，那是要交给客户的东西；站长在模板编辑器里看得到并一键摘掉。
    //  · off —— 这份上下文压根不带档案字段（其余七种票）。真出现只可能是把磅单模板绑着
    //    档案字段导给了别的场景，宁可少一行，也不能把 `cf:12` 原样印到纸上。
    if (isCustomFieldBinding(key) && archived.state !== "ok") continue;
    // 单个费用项目 / 对应工人（`fee:<id>:amount|provider`）：与档案字段同理，出票时按 id 现取
    // 名称与分组；项目被删（或模板来自另一站字典）时整行不印，绝不把 `fee:3:amount` 印上纸。
    const fee = isFeeBinding(key) ? readFeeBinding(key, ctx) : null;
    if (fee && fee.state !== "ok") continue;
    const def = spec.fields.find((f) => f.key === key);
    const label = archived.state === "ok" ? archived.field.label : fee?.state === "ok" ? fee.label : (def?.label ?? key);
    const row = {
      key,
      label,
      kind: fee?.state === "ok" ? fee.kind : (def?.kind ?? ("text" as FieldKind)),
      value: contentNode(contents?.[key], key, spec.resolveField(key, ctx), resolve),
    };
    const group = fee?.state === "ok" ? fee.group : (def?.group ?? "");
    const prev = clusters[clusters.length - 1];
    if (prev && prev.group === group) prev.rows.push(row);
    else clusters.push({ group, rows: [row] });
  }
  return clusters;
}

function KVBlock({
  section,
  ctx,
  scenario,
  layout,
}: {
  section: ReceiptSection;
  ctx: ReceiptContext;
  scenario: ReceiptScenario;
  layout: ReceiptLayout;
}) {
  const spec = getSpec(scenario);
  const fields = section.fields ?? [];
  if (fields.length === 0) return null;
  const clusters = kvClusters(spec, fields, ctx, section.fieldContents);
  // 只有一段时不必再叠一层标题：区块标题本身就是那一段的名字
  const titled = clusters.length > 1;

  // 小票风格：一行一项，标签靠左、值靠右（与热敏机 `kv` 行同一形状）
  if (layout === "receipt") {
    return (
      <div className="mt-1.5">
        {section.title && <p className="font-bold">{section.title}</p>}
        {clusters.map((c) => (
          <div key={c.group || c.rows[0].key}>
            {titled && c.group && <p className="font-bold">{c.group}</p>}
            {c.rows.map((r) => (
              <div key={r.key} className="flex items-baseline justify-between gap-2">
                <span className="shrink-0">{r.label}</span>
                <span className={`min-w-0 text-right font-medium ${valueClass(r.kind)}`}>{r.value}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="mt-2">
      {section.title && <p className="mb-0.5 text-[11px] font-bold">{section.title}</p>}
      {clusters.map((c) => (
        <div key={c.group || c.rows[0].key} className="mt-1.5 first:mt-0">
          {titled && c.group && <p className="mb-0.5 text-[11px] font-bold">{c.group}</p>}
          <div className="grid grid-cols-2 border-t border-black/60">
            {c.rows.map((r) => (
              <div key={r.key} className="flex items-baseline justify-between gap-2 border-b border-black/40 px-2 py-1">
                <span className="shrink-0 text-black/70">{r.label}</span>
                <span className={`min-w-0 truncate text-right font-medium ${valueClass(r.kind)}`}>{r.value}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function TableBlock({
  section,
  ctx,
  scenario,
  layout,
}: {
  section: ReceiptSection;
  ctx: ReceiptContext;
  scenario: ReceiptScenario;
  layout: ReceiptLayout;
}) {
  const spec = getSpec(scenario);
  const table = spec.tables?.find((t) => t.dataset === section.dataset);
  if (!table) return null;
  const cols = (section.columns ?? table.columns.map((c) => c.key))
    .map((k) => table.columns.find((c) => c.key === k))
    .filter((c): c is NonNullable<typeof c> => !!c);
  const rows = spec.tableRows?.(table.dataset, ctx) ?? [];
  if (cols.length === 0) return null;

  // 每列的内容单独拼：{{字段}} 认**本行的列**，所以质检那张表能让水分那行印 %、容重那行印 g/L
  const view = rows.map((r) =>
    cols.map((c) => {
      const cellText = (key: string) => asPlainText(r[key] ?? "—");
      return contentNode(section.columnContents?.[c.key], c.key, r[c.key] ?? "—", cellText);
    }),
  );

  // 小票风格：不要方格网（热敏纸上没有格子，画出来也只是糊成一片灰），
  // 表头一条实线 + 数值列右对齐即可，窄纸上反而更好读。
  if (layout === "receipt") {
    return (
      <div className="mt-1.5">
        {section.title && <p className="font-bold">{section.title}</p>}
        <table className="w-full border-collapse text-[11px]">
          <thead>
            <tr className="border-b border-black">
              {cols.map((c, i) => (
                <th key={c.key} className={`py-0.5 font-bold ${i > 0 && isNumericField(c.kind) ? "text-right" : "text-left"}`}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {view.map((cells, i) => (
              <tr key={i} className="break-inside-avoid">
                {cols.map((c, j) => (
                  <td
                    key={c.key}
                    className={`py-0.5 align-top ${j > 0 && isNumericField(c.kind) ? `text-right ${valueClass(c.kind)}` : "text-left"}`}
                  >
                    {cells[j]}
                  </td>                ))}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={cols.length} className="py-0.5 text-center text-black/50">
                  暂无数据
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="mt-2">
      {section.title && <p className="mb-0.5 text-[11px] font-bold">{section.title}</p>}
      <table className="w-full border-collapse text-[11px]">
        <thead>
          <tr className="bg-black/5">
            {cols.map((c) => (
              <th key={c.key} className="border border-black px-2 py-1 text-left">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {view.map((cells, i) => (
            <tr key={i} className="break-inside-avoid">
              {cols.map((c, j) => (
                <td key={c.key} className={`border border-black px-2 py-1 ${c.kind === "money" || c.kind === "weight" ? "text-right font-mono" : ""}`}>
                  {cells[j]}
                </td>
              ))}
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td colSpan={cols.length} className="border border-black px-2 py-1 text-center text-black/50">
                暂无数据
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 码区块：`text` 里的 {{字段}} 占位解析完就是码的内容，画成二维码、一维条码，或上下各一个。
 *
 * 与其他区块不同，这里取字段用的是**模板自己的 scenario**，不走上下文倒推：
 * 付款小票的上下文里同时挂着 settlement 和 payment，倒推会把场景认成结算凭证，于是码里编进去的是
 * 另一张单的单号——票面看不出任何异常，扫出来才对不上。"能扫对"是这块的唯一职责，所以宁可多传一个参数。
 *
 * 条码的几何走 `measureCode128`，与 `escpos.ts` 排给小票机的是同一个函数：
 * 纸太窄时的等比压缩因此同时作用于预览和出纸，不会出现"预览刚好、纸上被切一半"。
 */
function CodeBlock({
  section,
  ctx,
  scenario,
  layout,
  paper,
  contentMm,
}: {
  section: ReceiptSection;
  ctx: ReceiptContext;
  scenario: ReceiptScenario;
  layout: ReceiptLayout;
  paper: PaperId;
  /** 正文真正排得下的宽度：站点把可打区域内缩后，码不能仍按纸的标称宽度铺满 */
  contentMm: number;
}) {
  const spec = getSpec(scenario);
  const payload = fillPlaceholders(section.text ?? "", (key) => asPlainText(spec.resolveField(key, ctx))).trim();
  if (!payload) return null;
  const style: CodeStyle = section.codeStyle ?? "qr";
  const scale = scaleOf(section.qrScale);
  const maxDots = printableDots(paper, contentMm);
  const barcode = style === "qr" ? null : measureCode128(payload, paper, scale, maxDots);

  return (
    <div className={`flex flex-col items-center gap-1 ${layout === "receipt" ? "mt-2" : "mt-2 py-1"}`}>
      {section.title && <p className={`font-bold ${layout === "receipt" ? "" : "text-[11px]"}`}>{section.title}</p>}
      {style !== "barcode" && <QrGraphic text={payload} scale={scale} maxDots={maxDots} />}
      {style !== "qr" &&
        (barcode ? (
          <BarcodeGraphic geo={barcode} text={payload} />
        ) : (
          // 编不出来就直说：一张"这里本该有条码却没有"的票，比悄悄少打一个码更容易被发现
          <p className="border border-black px-2 py-1 text-center text-[10px]">条码无法生成（含非 ASCII 字符）：{payload}</p>
        ))}
      {section.qrCaption && <p className="text-center font-mono text-[10px] tracking-[0.06em] [overflow-wrap:anywhere]">{payload}</p>}
    </div>
  );
}

/**
 * 表格版式（grid 区块）：固定网格单据，如收购凭证、出库磅单。
 *
 * 只给单据风格（A4 / 241 针式）画格子，格子有两种画法（`GridCell`）：表头格与值格左右并排
 * （出厂那两份固定表格——收购凭证、出库磅单——都是这种），或缺省那种标签在上、取值在下挤一格
 * （用户自己排的格子）；既没绑字段又没写标签的格子只留空白，供现场手写。小票风格（热敏）没有
 * 格子可画，降级成「标签 + 值」行（与 `escpos.ts` 同一条口径，两边都走 `types.ts::gridValueLines`，
 * 不许各排一份）。
 */
function GridBlock({
  section,
  ctx,
  scenario,
  layout,
  editorSelection,
  onColWidths,
}: {
  section: ReceiptSection;
  ctx: ReceiptContext;
  scenario: ReceiptScenario;
  layout: ReceiptLayout;
  editorSelection?: EditorSelection;
  /** 编辑器预览里拖格线改列宽的落点（不传就没有拖拽柄） */
  onColWidths?: (sectionId: string, weights: number[]) => void;
}) {
  const spec = getSpec(scenario);
  const rows = section.rows ?? [];
  // 钩子一律在早退之前：删到一行不剩时，这里不能变成"上一次有 hook 这一次没有"
  const tableRef = useRef<HTMLTableElement>(null);
  const dragRef = useRef<{ x: number; base: number[]; edge: number; px: number } | null>(null);
  // 格子的内容模板里 {{字段}} 认本场景字段（与热敏降级那条同一个解析）
  const resolveCell = (key: string) => asPlainText(spec.resolveField(key, ctx));
  if (rows.length === 0) return null;

  if (layout === "receipt") {
    const lines = gridValueLines(rows);
    if (lines.length === 0) return null;
    return (
      <div className="mt-1.5">
        {section.title && <p className="font-bold">{section.title}</p>}
        {lines.map((c, i) => {
          const own = primaryBinding(c.content);
          return (
            <div key={i} className="flex items-baseline justify-between gap-2">
              <span className="shrink-0">{c.label}</span>
              <span className={`min-w-0 text-right font-medium ${valueClass(c.kind ?? "text")}`}>
                {contentNode(c.content, own, own ? spec.resolveField(own, ctx) : "", resolveCell)}
              </span>
            </div>
          );
        })}
      </div>
    );
  }

  // 列宽是模板数据：colWidths 给每一列一份相对权重，缺省每列 1 份（历史等宽格线）。
  // 用 colgroup 而不是给某个 td 写 width——后者在跨列格上会被浏览器重新分配，
  // 同一列在别行就跟着歪；colgroup 是所有行共用的列定义，站长把「入库仓号」那列调宽，
  // 上下格线仍然对齐。
  const grid = placeGridCells(rows);
  const cols = grid.width;
  const weights = Array.from({ length: cols }, (_, i) => {
    const w = section.colWidths?.[i];
    return typeof w === "number" && w > 0 ? w : 1;
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const selected = editorSelection?.sectionId === section.id ? editorSelection.cell : undefined;

  /**
   * 拖格线：按下就算开始（不等阈值、不长按），移动按**屏幕位移 / 表格屏宽**换算成占总宽的比，
   * 再交给 `dragColWidths` 只在这一对相邻列之间搬份数。用比值而不是像素减份数，是因为预览整张纸
   * 被 `zoom` 缩过——比值与缩放无关，纸上 1 份就是眼里那 1 份。
   */
  function beginDrag(e: ReactPointerEvent<HTMLSpanElement>, edge: number) {
    const table = tableRef.current;
    if (!onColWidths || !table) return;
    e.stopPropagation();
    e.preventDefault();
    // 抓在拖拽柄自己手上：指针滑出这一格、滑出纸面也继续收得到 move，松手才放
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.dataset.dragging = "";
    dragRef.current = { x: e.clientX, base: weights.slice(), edge, px: table.getBoundingClientRect().width };
  }
  function moveDrag(e: ReactPointerEvent<HTMLSpanElement>) {
    const d = dragRef.current;
    if (!d || !onColWidths || !d.px) return;
    onColWidths(section.id, dragColWidths(d.base, d.edge, (e.clientX - d.x) / d.px));
  }
  function endDrag(e: ReactPointerEvent<HTMLSpanElement>) {
    if (!dragRef.current) return;
    dragRef.current = null;
    delete e.currentTarget.dataset.dragging;
  }

  return (
    <div className="mt-2">
      {section.title && <p className="mb-0.5 text-[11px] font-bold">{section.title}</p>}
      <table ref={tableRef} className="w-full table-fixed border-collapse text-[11px]">
        <colgroup>
          {weights.map((w, i) => (
            <col key={i} style={{ width: `${((w / totalWeight) * 100).toFixed(4)}%` }} />
          ))}
        </colgroup>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} style={{ height: section.rowHeights?.[i] ? `${section.rowHeights[i]}px` : undefined }}>
              {row.cells.map((c, j) => {
                const at = grid.rows[i][j];
                // 这一格取哪个值 = 内容里第一个绑定；没写绑定就是纯固定文字（own 为空，不取值）
                const own = primaryBinding(c.content);
                // 拖拽柄挂在格子右边缘那条线上；线对应哪一列由 `colEdgeAtRight` 一处说了算
                // （表格总宽由纸宽定死，最右那条线就是纸边，不给柄）
                const edge = onColWidths && at ? colEdgeAtRight(at.col, at.width, cols) : undefined;
                // 表头格与不写标签的值格都只有一样内容，居中排；标签在上那一格照旧顶对齐
                const single = c.head || !c.label;
                // 格子里的行距只有这一处入口：写了就用它（表头格的文字直接落在 td 上、取值格的内层
                // `<p>` 也一起跟着），没写就照历史——表头格吃票面 1.6，取值格用 1.35。
                const lh = c.lineHeight != null ? String(c.lineHeight) : undefined;
                return (
                  <td
                    key={j}
                    colSpan={c.colspan ?? 1}
                    rowSpan={c.rowspan ?? 1}
                    data-receipt-cell={editorSelection ? `${i}:${j}` : undefined}
                    data-receipt-cell-selected={selected?.r === i && selected.c === j ? "" : undefined}
                    style={{
                      textAlign: c.align ?? (single ? "center" : undefined),
                      fontSize: c.fontSize ? `${c.fontSize}px` : undefined,
                      lineHeight: lh,
                      fontWeight: c.bold ? 700 : undefined,
                      fontStyle: c.italic ? "italic" : undefined,
                      verticalAlign: c.valign ?? (single ? "middle" : "top"),
                      whiteSpace: c.nowrap ? "nowrap" : undefined,
                      backgroundColor: c.bg || undefined,
                      padding: c.padding != null ? `${c.padding}px` : undefined,
                      // 关掉本格框线：相邻格仍有线时，collapse 下按同宽谁先谁算，透明色才不会冒出黑边
                      borderColor: c.border === false ? "transparent" : undefined,
                    }}
                    className={`border border-black px-1.5 py-0.5 break-inside-avoid ${edge != null ? "relative" : ""} ${single ? "text-center" : "align-top"}`}
                  >
                    {edge != null && (
                      <span
                        className="receipt-col-resizer"
                        title="拖动改这一列的宽度"
                        onPointerDown={(e) => beginDrag(e, edge)}
                        onPointerMove={moveDrag}
                        onPointerUp={endDrag}
                        onPointerCancel={endDrag}
                        // 拖完这一下不该顺手选中格子：那是"我按住了格线"，不是"我要改这一格"
                        onClick={(e) => e.stopPropagation()}
                      />
                    )}
                    {c.head ? (
                      c.label
                    ) : isValueCell(c) ? (
                      <>
                        {c.label && <p className="text-[10px] leading-[1.2] text-black/60">{c.label}</p>}
                        <p className={`${c.label ? "mt-0.5" : ""} min-h-[1.3em] ${lh ? "" : "leading-[1.35]"} ${valueClass(c.kind ?? "text")}`}>
                          {contentNode(c.content, own, own ? spec.resolveField(own, ctx) : "", resolveCell)}
                        </p>
                      </>
                    ) : (
                      <p className={`min-h-[1.3em] ${lh ? "" : "leading-[1.35]"}`}>{c.label || "\u00A0"}</p>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SignBlock({ section, layout }: { section: ReceiptSection; layout: ReceiptLayout }) {
  const signers = section.signers ?? [];
  if (signers.length === 0) return null;

  // 小票风格：一行一条虚线下划线（对应热敏机上的 `署名：＿＿＿＿＿＿`），
  // 不再画方框表格——58mm 上四个方框每个只有十几毫米宽，签不了字。
  if (layout === "receipt") {
    return (
      <div className="mt-3">
        {section.title && <p className="font-bold">{section.title}</p>}
        <div className="mt-1 space-y-2.5">
          {signers.map((s) => (
            <div key={s} className="flex items-end gap-2">
              <span className="shrink-0 whitespace-nowrap">{s}：</span>
              <span className="h-[1.5em] min-w-0 flex-1 border-b border-dashed border-black" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  const cols = signers.length <= 2 ? 2 : 4;
  return (
    <div className="mt-3">
      {section.title && <p className="mb-0.5 text-[11px] font-bold">{section.title}</p>}
      <table className="w-full border-collapse text-[11px]">
        <tbody>
          <tr>
            {signers.map((s) => (
              <td key={s} className={`w-1/${cols} border border-black px-2 py-4`}>
                {s}：＿＿＿＿＿＿
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function TextBlock({
  section,
  ctx,
  scenario,
  layout,
}: {
  section: ReceiptSection;
  ctx: ReceiptContext;
  scenario: ReceiptScenario;
  layout: ReceiptLayout;
}) {
  const node = renderText(section.text ?? "", ctx, scenario);
  return layout === "receipt" ? (
    <p className="mt-1.5">{node}</p>
  ) : (
    <p className="mt-2 border border-black px-2 py-1">{node}</p>
  );
}

/**
 * 区块 → 票面上的一样东西。返回 null = 这块这一版没有可印的内容（占位由调用方决定）。
 *
 * 空区块的判断集中在这里，是为了让"哪一块在票上占第几样"只有一个答案：
 * 从前各处各自 `return null`，预览里悄悄少一格，谁也对不上左栏的序号。
 */
function sectionBody(
  sec: ReceiptSection,
  a: {
    ctx: ReceiptContext;
    scenario: ReceiptScenario;
    layout: ReceiptLayout;
    paper: PaperId;
    /** 正文真正排得下的宽度（纸宽减内缩），码的预算按它算 */
    contentMm: number;
    editorSelection?: EditorSelection;
    onColWidths?: (sectionId: string, weights: number[]) => void;
  },
): ReactNode {
  switch (sec.kind) {
    case "kv":
      return <KVBlock section={sec} ctx={a.ctx} scenario={a.scenario} layout={a.layout} />;
    case "table":
      return <TableBlock section={sec} ctx={a.ctx} scenario={a.scenario} layout={a.layout} />;
    case "grid":
      return sec.rows?.some((row) => row.cells.length)
        ? <GridBlock section={sec} ctx={a.ctx} scenario={a.scenario} layout={a.layout} editorSelection={a.editorSelection} onColWidths={a.onColWidths} />
        : null;
    case "sign":
      return <SignBlock section={a.scenario === "settlement_voucher" && a.ctx.settlement?.agency_method_code
        ? { ...sec, signers: sec.signers?.map(s => s === "收款人签字" ? "售粮人确认代收付" : s) } : sec} layout={a.layout} />;
    case "qr":
      return <CodeBlock section={sec} ctx={a.ctx} scenario={a.scenario} layout={a.layout} paper={a.paper} contentMm={a.contentMm} />;
    case "text":
      // 只有整条文本为空才算空区块；"备注：{{remark}}" 这种模板还在、值恰好为空的，照旧要印
      if (!(sec.text ?? "").trim()) return null;
      return <TextBlock section={sec} ctx={a.ctx} scenario={a.scenario} layout={a.layout} />;
  }
}

/**
 * 场景一律由模板自己带（`template.scenario`），这里不再从上下文倒推。
 *
 * 倒推在"上下文里同时挂着两张单"的票上必然出错：付款小票要带 settlement（票面有「关联单据」栏），
 * 于是 `ctx.settlement` 先命中，字段目录取成结算凭证那一套，pay_no / amount / trade_no 全都对不上号，
 * 打出来的是一张整版「—」的空白小票。浏览器里点一次就能复现，只是从前没人打付款小票的 A4 版式。
 */
export function ReceiptDocument({
  template,
  context,
  paperOverride,
  specOverride,
  markEmptySections,
  editorSelection,
  onColWidths,
}: {
  template: ReceiptTemplate;
  context: ReceiptContext;
  /** 本次打印临时改纸型（不改模板本身）时传入 */
  paperOverride?: PaperId;
  /**
   * 这一张纸的真实几何（241 的站点等分 + 这张模板的可打区域内缩）；其它纸型不传就按纸型默认。
   * 只取它的 `heightMm` 与 `marginMm`——纸宽由 `paper` 那一档定死，不然内缩会把纸本身算窄，
   * 驱动收到的就不再是那张 241 连续纸。
   */
  specOverride?: PaperSpec;
  /** 为编辑器预览显示空区块占位。 */
  markEmptySections?: boolean;
  /** 编辑器预览里的定位与高亮。 */
  editorSelection?: EditorSelection;
  /** 编辑器预览里拖格线改列宽的落点；不传就没有拖拽柄（打印弹窗、静默出纸都不传）。 */
  onColWidths?: (sectionId: string, weights: number[]) => void;
}) {
  const station = context.station;
  const { docNo, dateText } = docMeta(context, template.scenario);
  const showReprint = template.showReprintBadge && context.reprint;
  const paper = paperOverride ?? template.paper;
  const base = paperSpecOf(paper);
  const spec = specOverride ? { ...base, heightMm: specOverride.heightMm, marginMm: specOverride.marginMm } : base;
  const m = spec.marginMm;
  /** 正文真正排得下的宽度：码的预算按它，不按纸的标称宽度（见 code-size.ts） */
  const contentMm = spec.widthMm - m.left - m.right;
  const layout = template.layout ?? defaultLayout(paper);
  const receipt = layout === "receipt";
  const previewHeader = editorSelection ? (editorSelection.sectionId ? "" : "active") : undefined;
  // 票头那一行附属信息（单号/日期/地址/电话）有没有东西可印。全关时整行不要渲染：
  // 空的一行仍然带着 4px 上边距占住票头底部，241 上就是标题与表格之间那条莫名其妙的空档。
  const hasMetaLine =
    template.showDocNo !== false ||
    template.showDocDate !== false ||
    (template.showStationAddress !== false && !!station.address) ||
    (template.showStationPhone !== false && !!station.phone);

  return (
    <div
      id="print-root"
      className={`receipt-paper relative text-black ${receipt ? "text-[12px] leading-[1.45] [overflow-wrap:anywhere]" : "text-[12px] leading-[1.6]"}`}
      style={{
        ...fontStack(template.font),
        width: `${spec.widthMm}mm`,
        minHeight: spec.heightMm == null ? undefined : `${spec.heightMm}mm`,
        padding: `${m.top}mm ${m.right}mm ${m.bottom}mm ${m.left}mm`,
      }}
      // 定长纸（A4 / 241）：页边距交给 @page，纸面自身不留白，这样第二页起也有同样的页边距；
      // 卷纸：页边距由纸面 padding 承担，打印通道按实测内容高度给一个刚好的 @page 高度。
      data-page-fixed={isRollPaper(paper) ? undefined : "1"}
    >
      {receipt ? (
        <>
          <header className="text-center" data-receipt-header={previewHeader}>
            {/* 站名倍宽倍高：与小票机 `wide:2 tall:2` 同档，热敏票的第一眼要认出是哪家的票。
                模板可关（showStationName）；缺省视为展示，老模板没这个字段照旧印 */}
            {template.showStationName !== false && <h1 className="text-[24px] font-bold leading-[1.2]">{station.name}</h1>}
            {template.showTitle !== false && <p className="mt-0.5 font-bold">{receiptTitle(template, context)}</p>}
            {showReprint && <p className="font-bold">【补打，已经站长授权】</p>}
            {template.showCopyNote !== false && template.copyNote && <p>{template.copyNote}</p>}
          </header>
          {template.showHeaderRule !== false && <Rule layout={layout} />}
          {/* 票头到"单号 / 日期"为止：热敏机打的就是这几行（`escpos.ts` 的票头），
              地址电话不往里塞——58mm 上它们要占掉三四行，而这行信息对"拿票去结算"毫无用处。
              A4 / 241 的单据风格仍然带地址电话，那边有纸宽。
              单号与日期都可被模板关掉；两个都关时不打中间那条分隔线（否则虚线叠虚线） */}
          {(template.showDocNo !== false || template.showDocDate !== false) && (
            <>
              {template.showDocNo !== false && (
                <div className="flex items-baseline justify-between gap-2">
                  <span className="shrink-0">单号</span>
                  <span className="min-w-0 text-right font-mono">{docNo}</span>
                </div>
              )}
              {template.showDocDate !== false && (
                <div className="flex items-baseline justify-between gap-2">
                  <span className="shrink-0">日期</span>
                  <span className="min-w-0 text-right font-mono">{dateText}</span>
                </div>
              )}
              {template.showHeaderRule !== false && <Rule layout={layout} />}
            </>
          )}
        </>
      ) : (
        <>
          {showReprint && (
            <span className="absolute top-2 right-3 border border-black px-1.5 py-0.5 text-[11px] font-bold">补 打</span>
          )}
          <header
            className="text-center"
            data-receipt-header={previewHeader}
            // 票头两行的行距：不写就照历史吃票面根上的 1.6（别的票一张不变），
            // 写了就把站名与标题那两行的空隙一起收住——省出来的高度是留给表格行高的。
            style={template.headerLeading != null ? { lineHeight: String(template.headerLeading) } : undefined}
          >
            {template.showStationName !== false && <h1 className="text-[19px] font-bold tracking-[0.12em]">{station.name}</h1>}
            {template.showTitle !== false && <p className="mt-0.5 text-[15px] font-bold tracking-[0.3em]">{receiptTitle(template, context)}</p>}
            {hasMetaLine && (
              <p className="mt-1 flex flex-wrap items-center justify-center gap-x-4 gap-y-0.5 text-[11px]">
                {template.showDocNo !== false && <span>单据号：{docNo}</span>}
                {template.showDocDate !== false && <span>业务日期：{dateText}</span>}
                {template.showStationAddress !== false && station.address && <span>地址：{station.address}</span>}
                {template.showStationPhone !== false && station.phone && <span>电话：{station.phone}</span>}
              </p>
            )}
          </header>
          {template.showHeaderRule !== false && <div className="mt-3 border-t-2 border-black" />}
        </>
      )}

      {template.sections.map((sec) => (
        <div
          key={sec.id}
          data-receipt-section={sec.id}
          className={sec.id === editorSelection?.sectionId ? "receipt-sec receipt-sec-active" : "receipt-sec"}
        >
          {sectionBody(sec, { ctx: context, scenario: template.scenario, layout, paper, contentMm, editorSelection, onColWidths }) ??
            (markEmptySections ? (
              // 空的这一段不打印，但必须在预览里站住一个位置：否则"左栏第 3 块"到票上成了第 2 样，
              // 站长对着预览找不到自己刚点的那格，看起来就是"排序和预览不一致"。
              <p className="receipt-sec-empty text-[10px] text-black/45">（{BLOCK_LABEL[sec.kind]}未填 · 打印时跳过）</p>
            ) : null)}
        </div>
      ))}

      {template.showFooter !== false && (
        <>
          <div className="mt-2">
            <Rule layout={layout} />
          </div>
          {receipt ? (
            <footer>
              {template.showCopyNote !== false && template.copyNote && <p className="text-center">{template.copyNote}</p>}
              <p className="text-right font-mono text-[11px]">{station.code}</p>
            </footer>
          ) : (
            <footer className="mt-1.5 flex items-center justify-between text-[10px]">
              {template.showCopyNote !== false && <span>{template.copyNote}</span>}
              <span>多联单据，涂改无效</span>
              <span>{station.code}</span>
            </footer>
          )}
        </>
      )}
    </div>
  );
}

/** 屏幕预览允许的放大上限：58 热敏只有 219px 宽，不放到这个倍数根本看不清写的什么 */
export const MAX_FIT = 2.5;

/** 标尺刻度：从纸边起每 5mm 一道，每 10mm 标一个数 */
function rulerTicks(maxMm: number): number[] {
  const out: number[] = [];
  for (let mm = 0; mm <= maxMm; mm += 5) out.push(mm);
  return out;
}

/**
 * 可打区域的参考线：纸边上的毫米标尺 + 四条能拖的线，把「让开多少」变成一次拖拽。
 *
 * 为什么是拖而不是填数：现场要判断的是"装订线压进来多少"，那是一眼看得出、却说不出毫米数的东西。
 * 拖一下看正文让开多少，比在框里试 12 / 13 / 14 快；线外那一圈涂上淡斜纹，站长同时看得见
 * **剩下的正文有多宽**——收窄不是免费的，格线与折行跟着挤，看得见才知道该不该换大一号的等分纸。
 *
 * 三条不能破的规矩：
 *  - 整层 `pointer-events: none`，只有四条拖柄吃指针。编辑器"点票面内容打开对应设置"
 *    靠的是冒泡到 `.receipt-layout-preview`（`selectFromPreview`），盖层吃掉指针它就废了。
 *  - 盖层渲染在 `#print-root` **之外**（托架里的兄弟节点），打印通道克隆的是那块纸，
 *    所以辅助线进不了纸——和纸边盖层（下面那个斜纹条）同一套落点。
 *  - 位置一律由 mm 乘 `MM_TO_PX` 算，缩放交给外层 `zoom`：拖拽位移换算用的也是同一个盒子的
 *    显示宽度，所以「适应宽度」下拖 1mm 与 100% 下拖 1mm 落到的位置相同。
 */
function MarginGuides({
  spec,
  margins,
  sheetPx,
  onMargins,
}: {
  spec: PaperSpec;
  margins: MarginMm;
  /** 这一张纸的底边（屏幕像素）；卷纸为 0 = 没有纸边，也就不画上下两条线 */
  sheetPx: number;
  onMargins: (m: MarginMm) => void;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ edge: keyof MarginMm; x: number; y: number; base: MarginMm; mmPerPx: number } | null>(null);
  const [dragging, setDragging] = useState<keyof MarginMm | null>(null);
  const hasSheet = sheetPx > 0;
  const px = (mm: number) => mmToPx(mm);

  function begin(e: ReactPointerEvent<HTMLDivElement>, edge: keyof MarginMm) {
    const layer = layerRef.current;
    if (!layer) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const shown = layer.getBoundingClientRect().width || spec.widthMm;
    dragRef.current = { edge, x: e.clientX, y: e.clientY, base: margins, mmPerPx: spec.widthMm / shown };
    setDragging(edge);
  }
  function move(e: ReactPointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d) return;
    const vertical = d.edge === "top" || d.edge === "bottom";
    onMargins(dragMarginMm(spec, d.base, d.edge, (vertical ? e.clientY - d.y : e.clientX - d.x) * d.mmPerPx));
  }
  function end() {
    dragRef.current = null;
    setDragging(null);
  }

  const handle = (edge: keyof MarginMm, cls: string, style: CSSProperties, tip: string) => (
    <div
      className={`receipt-margin-handle ${cls}${dragging === edge ? " receipt-margin-handle-dragging" : ""}`}
      style={style}
      title={tip}
      onPointerDown={(e) => begin(e, edge)}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
    >
      {dragging === edge && <span className="receipt-margin-value">{margins[edge]}</span>}
    </div>
  );

  return (
    <div className="receipt-margin-layer" ref={layerRef}>
      {/* 让开的那一圈：上下两条铺满整幅，左右两条只填上下之间，四角不叠出第二层纹 */}
      <div className="receipt-margin-band" style={{ left: 0, top: 0, bottom: 0, width: px(margins.left) }} />
      <div className="receipt-margin-band" style={{ right: 0, top: 0, bottom: 0, width: px(margins.right) }} />
      {hasSheet && (
        <>
          <div className="receipt-margin-band" style={{ top: 0, height: px(margins.top), left: px(margins.left), right: px(margins.right) }} />
          <div className="receipt-margin-band" style={{ top: sheetPx - px(margins.bottom), height: px(margins.bottom), left: px(margins.left), right: px(margins.right) }} />
        </>
      )}
      {/* 标尺贴在纸的上边与左边，也就是被让开的那两条边带里 */}
      <div className="receipt-ruler receipt-ruler-x">
        {rulerTicks(spec.widthMm).map((mm) => (
          <span key={mm} className={`receipt-tick${mm % 10 ? "" : " receipt-tick-major"}`} style={{ left: px(mm) }}>
            {mm % 10 === 0 ? <i>{mm}</i> : null}
          </span>
        ))}
      </div>
      {hasSheet && (
        <div className="receipt-ruler receipt-ruler-y">
          {rulerTicks(Math.round(sheetPx / MM_TO_PX)).map((mm) => (
            <span key={mm} className={`receipt-tick${mm % 10 ? "" : " receipt-tick-major"}`} style={{ top: px(mm) }}>
              {mm % 10 === 0 ? <i>{mm}</i> : null}
            </span>
          ))}
        </div>
      )}
      {handle("left", "receipt-margin-handle-v", { left: px(margins.left), top: 0, bottom: 0 }, "拖动改左边距（装订边）")}
      {handle("right", "receipt-margin-handle-v", { right: px(margins.right), top: 0, bottom: 0 }, "拖动改右边距")}
      {handle("top", "receipt-margin-handle-h", { top: px(margins.top), left: 0, right: 0 }, "拖动改上边距")}
      {hasSheet && handle("bottom", "receipt-margin-handle-h", { top: sheetPx - px(margins.bottom), left: 0, right: 0 }, "拖动改下边距")}
    </div>
  );
}

/**
 * 屏幕上的"纸张托架"：把按真实 mm 排版的票据缩放到容器宽度内显示。
 *
 * CSS zoom 让浏览器按显示比例布局和绘制小字，滚动区也按缩放后的尺寸计算。
 * 打印通道克隆纸面（#print-root），缩放留在外层托架上。
 *
 * `sheetMm` 还负责一件托架才管得了的事：**把纸边画出来**。纸面用 `minHeight` 撑高，
 * 内容一超出这一张纸，白纸就一路长下去（实测 241 三等分上排到 143.3mm 时，纸盒画到
 * 156mm，祖先链上没有任何一层把它裁掉），站点看到的是"排得下"，而针打实际会另起一张。
 * 所以这里在真实纸高处画一条纸边，纸边以下标成纸外——不藏：要调的正是那几行，藏起来
 * 就只剩一句"超了 50mm"，反而没法改。
 */
export function PaperFrame({
  paper,
  zoom = "fit",
  sheetMm,
  overflowTip,
  marginsMm,
  onMarginsChange,
  children,
}: {
  paper: PaperId;
  /** "fit" 适应容器宽度（允许放大到 MAX_FIT）；或给具体比例（1 = 实际大小） */
  zoom?: number | "fit";
  /** 这一张纸的真实高度（241 按当前等分）；卷纸传 null —— 没有纸边可画 */
  sheetMm?: number | null;
  /** 超出纸边之后该怎么改，由调用方补一句（只有它知道这张纸有哪些选择） */
  overflowTip?: string;
  /** 这一张票当前生效的可打区域内缩（mm）；与 `onMarginsChange` 一起给才画标尺和参考线 */
  marginsMm?: MarginMm;
  /** 拖动参考线后的四边内缩；只有模板编辑器给，打印弹窗与出纸通道不给（不给就没有拖柄） */
  onMarginsChange?: (m: MarginMm) => void;
  children: ReactNode;
}) {
  const paperPx = mmToPx(paperSpecOf(paper).widthMm);
  const hostRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<HTMLDivElement>(null);
  const [hostW, setHostW] = useState(0);
  const [contentPx, setContentPx] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => setHostW(host.clientWidth);
    let frame = 0;
    measure();
    const ro = new ResizeObserver(() => {
      // 比例变化也会改变托架高度，放到下一帧更新，避免在本轮 ResizeObserver 里再触发布局。
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    ro.observe(host);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  // 编辑时改一行、调一次行高，纸面长度当场就变，所以量的是持续观察而不是挂载时一次
  useEffect(() => {
    const box = fitRef.current;
    if (!box) return;
    const measure = () => setContentPx(box.offsetHeight);
    let frame = 0;
    measure();
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    ro.observe(box);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  const fitScale = hostW > 0 ? Math.min(MAX_FIT, hostW / paperPx) : 1;
  const scale = zoom === "fit" ? fitScale : zoom;
  // 比栏还宽就别居中：居多的那一半会溢出到滚动区左侧，滚不回来
  const overflowX = paperPx * scale > hostW;
  // 卷纸传 null，没有纸边可画；纸边以下那一截，打印时是被推到下一张的内容
  const sheetPx = sheetMm == null ? 0 : mmToPx(sheetMm);
  const overMm = (contentPx - sheetPx) / MM_TO_PX;
  const offSheet = sheetPx > 0 && overMm > 0.5;

  return (
    <div ref={hostRef} className={`receipt-fit-host flex w-full flex-col ${overflowX ? "items-start" : "items-center"}`}>
      <div ref={fitRef} className="receipt-fit relative" style={{ width: paperPx, zoom: scale === 1 ? undefined : scale }}>
        {children}
        {/* 绝对定位，不参与排版，所以量到的仍是纸面本身的高度；不吃指针，编辑器点格子照旧 */}
        {offSheet && <div className="receipt-sheet-edge" style={{ top: `${sheetPx}px` }} />}
        {/* 可打区域的标尺与四条参考线：只有模板编辑器给 onMarginsChange，打印弹窗与出纸通道拿不到拖柄 */}
        {marginsMm && onMarginsChange && (
          <MarginGuides
            spec={{ ...paperSpecOf(paper), heightMm: sheetMm ?? null }}
            margins={marginsMm}
            sheetPx={sheetPx}
            onMargins={onMarginsChange}
          />
        )}
      </div>
      {/* 放大过就报一句真实尺寸：预览是为了看清，不是为了让人误以为票有这么宽 */}
      {scale > 1.02 && (
        <p className="mt-1.5 text-[10px] text-muted-foreground">
          按 {Math.round(scale * 100)}% 显示，实际纸宽 {paperSpecOf(paper).widthMm} mm
        </p>
      )}
      {offSheet && (
        <p className="mt-1.5 text-[11px] text-destructive">
          版式排到 {(contentPx / MM_TO_PX).toFixed(1)} mm，比这一张纸（{sheetMm} mm）长出约 {overMm.toFixed(1)} mm：
          虚线以下打印时会另起一张。{overflowTip}
        </p>
      )}
    </div>
  );
}
