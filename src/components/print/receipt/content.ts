/**
 * 票面「内容模板」：一格 / 一行 / 一列印什么，由这一串文字自己说。
 *
 * 单位从前写死在数据层（`weight()` 补 " kg"、`money()` 补 "¥"），关不掉也改不动；1.3.0 挪成
 * 「值前 / 值后」两个框，可两个框只能把固定文字挡在取值两侧，拼不出「约 4,269.0 公斤」这种把
 * 数字夹在中间的写法，而且一格要连开两个框、还要另一颗「绑定字段」下拉，三处口径各长一点。
 * 现在每处只剩一个输入框，里面随便写：
 *
 *   编辑器里 `@毛重 kg`   →   底层存 `{{gross_weight}} kg`
 *
 * `@字段名` 只是输入框里的写法，落盘一律换成 `{{字段key}}` 占位符——与文本行、二维码载荷同一套
 * 语法，所以三条渲染路（预览 DOM / 静默 PDF / 热敏 ESC/POS）本来就认它，不必再添第二套机制。
 * 数据层始终只给裸数字（见 `scenarios.tsx`），要不要单位、单位写在哪、跟哪个字段拼，全在这串里。
 */
import { EMPTY } from "@/lib/format";
import type { GridCell, ReceiptSection, ReceiptTemplate } from "./types";

/**
 * 未结算磅单的取值末尾那枚状态标记（见 `scenarios.tsx::settledOrPreview`）。
 *
 * 它由数据层给，但拼接顺序由这里定：单位贴着数字、标记留在最外层，否则出厂小票会印成
 * 「181.6（预估） kg」——同一张票换个读法，磅房对着票念给客户的就是两句话。
 */
export const EST_SUFFIX = "（预估）";

/** `{{字段}}` 占位符；与 `render.tsx::fillPlaceholders` 认的是同一个写法 */
const BINDING = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** 这串里绑了哪些字段（按出现顺序，重复只留一次） */
export function bindingsOf(tpl: string | undefined): string[] {
  const out: string[] = [];
  if (!tpl) return out;
  for (const m of tpl.matchAll(BINDING)) {
    const key = m[1].trim();
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * 这一处内容自己说"取哪个值"的那个字段 = 第一个 `{{字段}}`。
 *
 * 取不到它（空串或「—」）就整串不印：「— kg」是把没称过的东西说成称过。固定表格的格子没有
 * 别的途径表明主字段，所以主字段就是它，`gridValueLines` 降级打行、等宽字体选档都认这一个。
 */
export function primaryBinding(tpl: string | undefined): string | undefined {
  return bindingsOf(tpl)[0];
}

/** 写了内容（有字或有绑定）才算一格有东西；整串空白当作没写 */
export function hasContent(tpl: string | undefined): boolean {
  return !!tpl && !!tpl.trim();
}

/** 把 `{{字段}}` 换成取值；`resolve` 决定这套字段是哪一套（场景目录 / 本行的列） */
export function fillContent(tpl: string, resolve: (key: string) => string): string {
  return tpl.replace(BINDING, (_, key: string) => resolve(key.trim()));
}

/**
 * 渲染一处内容。
 *
 * `own` = 这一处的主字段（kv 行是它自己那个字段、表格列是本行那一列；格子不写，默认取串里
 * 第一个绑定）。三条规矩与「值前/值后」那一版逐字对齐，出厂票面才不会因为换了机制而多个字、少个字：
 *  1. 没写内容 = 只印主字段裸值（老版式里"没补单位"的那一格 / 行 / 列）；
 *  2. 整串没有绑定（「签字：」这类纯固定文字）= 直接印这串，不受主字段有没有值影响；
 *  3. 主字段取不到值 → 整串不算，原样给空串或「—」；「（预估）」留在最外层，单位紧跟数字。
 */
export function renderContent(tpl: string | undefined, own: string | undefined, resolve: (key: string) => string): string {
  const primary = own ?? primaryBinding(tpl);
  const value = primary ? resolve(primary) : "";
  if (!hasContent(tpl)) return value;
  if (!bindingsOf(tpl).length) return fillContent(tpl!, resolve);
  if (!value || value === EMPTY) return value;
  const marked = value.endsWith(EST_SUFFIX) ? EST_SUFFIX : "";
  const core = marked ? value.slice(0, value.length - marked.length) : value;
  const filled = fillContent(tpl!, (key) => (primary && key === primary ? core : resolve(key)));
  return `${filled}${marked}`;
}

/** 编辑器里那一串：`{{key}}` 显示成 `@中文名`；目录里查不到的旧 key 原样留着，别把绑定吞成文字 */
export function toDisplay(tpl: string | undefined, labelOf: (key: string) => string | undefined): string {
  if (!tpl) return "";
  return tpl.replace(BINDING, (_, key: string) => {
    const label = labelOf(key.trim());
    return label ? `@${label}` : `{{${key.trim()}}}`;
  });
}

/**
 * 输入框那串存回底层：`@中文名`（或直接写 `@key`）换成 `{{key}}`。
 *
 * 按 token 长度从长到短试，所以「@净重率」不会被「@净重」抢走前半截；目录里没有的 `@xxx`
 * 当普通文字留着（邮箱、@符号本身都不该被悄悄改写），已经写成的 `{{key}}` 原样通过。
 */
export function fromDisplay(text: string, dict: Iterable<readonly [string, string]>): string {
  const entries = [...dict].sort((a, b) => b[0].length - a[0].length);
  let out = "";
  for (let i = 0; i < text.length; ) {
    const hit = matchToken(entries, text, i);
    if (hit) {
      out += `{{${hit[1]}}}`;
      i += 1 + hit[0].length;
      continue;
    }
    out += text[i++];
  }
  return out;
}

/** 一个字段的目录（场景字段或表格列）给的 `@` 词表：中文名与 key 都认 */
export function bindDict(items: readonly { key: string; label: string }[]): [string, string][] {
  return items.flatMap((f) => [[f.label, f.key] as [string, string], ...(f.key === f.label ? [] : [[f.key, f.key] as [string, string]])]);
}

/**
 * 光标往前正在写的那截 `@xxx`（`@` 前不能贴着字母数字，否则那是邮箱不是选字段）。
 * 返回的 `start` 是 `@` 本身的下标，`q` 是 `@` 后面已经打出来的那几个字。
 */
export function mentionAt(text: string, caret: number): { start: number; q: string } | null {
  const m = /(?:^|[^A-Za-z0-9_@])@([^\s@]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[1].length - 1, q: m[1] };
}

/**
 * 从清单里选中一项：把正在写的那截 `@xxx` 整个换成 `@中文名`，光标停在插入的内容之后。
 *
 * 后面已经写好的字（`@毛 kg` 里的「 kg」）原样留着，前面那截也只换掉 `@` 起头的这一段——
 * 两处都以 `mentionAt` 给的 `@` 下标为界，写歪一格就会印出「@@毛重」这种多一个 @ 的票面。
 */
export function insertMention(text: string, caret: number, label: string): { text: string; caret: number } {
  const at = mentionAt(text, caret);
  if (!at) return { text, caret };
  return { text: `${text.slice(0, at.start)}@${label}${text.slice(caret)}`, caret: at.start + 1 + label.length };
}

/**
 * 框里的一段：固定文字，或一个当整体来编辑的字段块。
 *
 * `known:false` = 词表里没有这个 key（老数据留下的、手写占位符打错的）。它照样是一块，只是标成
 * 警示色：票面会把 `{{key}}` 原样印出去，藏着不看见就没处找。
 */
export type ContentSegment =
  | { kind: "text"; text: string }
  | { kind: "bind"; key: string; label: string; known: boolean };

/** 底层那一串拆成框里的片段（与 `toDisplay` 同一份口径，只是把绑定单列出来好渲染成整块） */
export function displaySegments(tpl: string | undefined, items: readonly { key: string; label: string }[]): ContentSegment[] {
  const out: ContentSegment[] = [];
  const src = tpl ?? "";
  let last = 0;
  for (const m of src.matchAll(BINDING)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ kind: "text", text: src.slice(last, at) });
    const key = m[1].trim();
    const hit = items.find((f) => f.key === key);
    out.push(hit ? { kind: "bind", key, label: hit.label, known: true } : { kind: "bind", key, label: key, known: false });
    last = at + m[0].length;
  }
  if (last < src.length) out.push({ kind: "text", text: src.slice(last) });
  return out;
}

/** 一段在框里显示成什么：字段块是 `@中文名`，认不出的原样露 `{{key}}` */
export function segmentDisplay(seg: ContentSegment): string {
  if (seg.kind === "text") return seg.text;
  return seg.known ? `@${seg.label}` : `{{${seg.key}}}`;
}

/** 片段拼回框里那一串显示文字（与 `toDisplay` 逐字相同，两处共用这一份） */
export function segmentsToDisplay(segs: readonly ContentSegment[]): string {
  return segs.map(segmentDisplay).join("");
}

/**
 * 框里这几处不像绑定、会原样印出去：没闭合的 `{{` `}}`、没选完的 `@xxx`。
 *
 * 判据与 `mentionAt` 同一条（`@` 前贴着字母数字的是邮箱，不算没选完），所以「抄送 a@b.com」不会被
 * 误报；空一串 `@` 也算——清单弹出来又走神，落盘就是一个孤零零的 @ 印在票面上。
 */
export function suspiciousParts(stored: string): string[] {
  const stripped = stored.replace(BINDING, "\u0000");
  const out: string[] = [];
  for (const m of stripped.matchAll(/\{\{|\}\}/g)) out.push(m[0]);
  for (const m of stripped.matchAll(/(?:^|[^A-Za-z0-9_@])@(\S*)/g)) out.push(`@${m[1]}`);
  return [...new Set(out)];
}

/**
 * `@` 后面那一截里最长对得上的写法（长 token 先试，`@净重率` 不会被 `@净重` 抢走前半截）。
 */
function matchToken(tokens: readonly (readonly [string, string])[], text: string, i: number): readonly [string, string] | undefined {
  if (text[i] !== "@") return undefined;
  return tokens.find(([token]) => token && text.startsWith(token, i + 1));
}

/**
 * 框里那一串拆成片段，同时给出落盘那一串。
 *
 * 三条来源在这里合成同一种东西：清单里选出来的块、手打的 `@中文名`、手写的 `{{key}}`。认得出的
 * 是一个整体块（进不到中间、一删就是一整块），认不出的当普通文字——票面就照普通文字印，所以
 * `suspiciousParts` 要把它挑出来给站长看，而不是悄悄吞成空。
 */
export function parseDisplay(display: string, items: readonly { key: string; label: string }[]): { segs: ContentSegment[]; stored: string } {
  const tokens = bindDict(items).sort((a, b) => b[0].length - a[0].length);
  const segs: ContentSegment[] = [];
  let text = "";
  let stored = "";
  const flush = () => {
    if (text) {
      segs.push({ kind: "text", text });
      stored += text;
      text = "";
    }
  };
  for (let i = 0; i < display.length; ) {
    if (display.startsWith("{{", i)) {
      const end = display.indexOf("}}", i + 2);
      if (end > i) {
        const key = display.slice(i + 2, end).trim();
        const hit = items.find((f) => f.key === key);
        flush();
        segs.push(hit ? { kind: "bind", key, label: hit.label, known: true } : { kind: "bind", key, label: key, known: false });
        stored += `{{${key}}}`;
        i = end + 2;
        continue;
      }
    }
    const hit = matchToken(tokens, display, i);
    if (hit) {
      const f = items.find((x) => x.key === hit[1]);
      flush();
      segs.push(f ? { kind: "bind", key: f.key, label: f.label, known: true } : { kind: "bind", key: hit[1], label: hit[1], known: true });
      stored += `{{${hit[1]}}}`;
      i += 1 + hit[0].length;
      continue;
    }
    text += display[i++];
  }
  flush();
  return { segs, stored };
}

/**
 * 同一个光标位置在「框里那一串」与「落盘那一串」两边各指哪儿。
 *
 * 框里 `@毛重` 三个字，底下 `{{gross_weight}}` 十六个字：不做这层映射，选完字段光标会跳到错误的
 * 字上，接着打的单位就落进占位符中间。块是整体的，光标只能贴在它左或右，映射不出「块中间」。
 */
export function mapCaret(
  segs: readonly ContentSegment[],
  from: "display" | "stored",
  to: "display" | "stored",
  offset: number,
): number {
  let disp = 0;
  let stor = 0;
  for (const s of segs) {
    const dl = segmentDisplay(s).length;
    const sl = s.kind === "text" ? s.text.length : `{{${s.key}}}`.length;
    const cur = from === "display" ? disp : stor;
    const end = cur + (from === "display" ? dl : sl);
    if (offset <= end) {
      if (from === to) return offset;
      const other = from === "display" ? stor : disp;
      if (s.kind === "text") return other + (offset - cur);
      return offset === end ? other + (from === "display" ? sl : dl) : other;
    }
    disp += dl;
    stor += sl;
  }
  return from === "display" ? stor : disp;
}

/** 落盘前清一遍：整串空白的当作没写（里面的空格留着，「6,123.4 kg」靠它才分得开数字与单位） */
function cleanContent(tpl: string | undefined): string | undefined {
  return tpl && tpl.trim() ? tpl : undefined;
}

/**
 * 把「值前 / 值后」两个框那一代的数据拼成内容模板（存量覆盖、老分享 JSON 都走这里）。
 *
 * 拼完与当年逐字相同：`{prefix: "约 ", suffix: " 公斤"}` + 主字段 `net` → `约 {{net}} 公斤`。
 * 没写过前后缀时返回 undefined，让这一处继续走"只印裸值"那条最短的路，别给每张票塞满模板。
 */
export function affixToContent(prefix: string | undefined, suffix: string | undefined, own: string): string | undefined {
  const p = cleanContent(prefix);
  const s = cleanContent(suffix);
  if (!p && !s) return undefined;
  return `${p ?? ""}{{${own}}}${s ?? ""}`;
}

/**
 * 把一份版式抹回**单位还在数据层里那一版**（1.2.9）的形状：格子只留 `key`，单位一概没有。
 *
 * 两处拿它当"上一版原样"的对照物（都用 `preset-match.ts` 的指纹，内容不参与判定）：
 *  - `preset-refresh.ts`：存量覆盖里那些「存过但一格没改」的，按这个形状认出对应哪一份出厂票，
 *    整份换成当前版式；改过的则按字段名把当年数据层自动带的单位补回版式，票面照旧。
 *  - 登记在 `docs/templates/历史版式/` 的那些旧出厂 JSON 本来就是 `key` 形状，不抹一层就永远撞不上，
 *    「出厂版式已更新」那条提示会把一格没动过的人判成自己调过。
 *
 * 顺带抹掉 `prefix`/`suffix`/`showUnit`：那是 1.3.0 开发版与 1.2.9 的旧键，本地存储里可能还留着，
 * 类型上已经不存在，留在对象里只会让指纹对不上。
 */
export function stripContents(template: ReceiptTemplate): ReceiptTemplate {
  const sections = template.sections.map((sec) => {
    const next: ReceiptSection = { ...sec };
    delete next.fieldContents;
    delete next.columnContents;
    if (sec.rows) {
      next.rows = sec.rows.map((row) => ({
        cells: row.cells.map((cell) => {
          const { prefix, suffix, showUnit, content, ...rest } = cell as GridCell & {
            prefix?: string;
            suffix?: string;
            showUnit?: boolean;
            key?: string;
          };
          const own = primaryBinding(content) ?? rest.key;
          return (own ? { ...rest, key: own } : rest) as GridCell;
        }),
      }));
    }
    return next;
  });
  return { ...template, sections };
}

/**
 * 旧存储折进内容模板：`GridCell.key` + 「值前/值后」→ 一格一串，`fieldAffixes`/`columnAffixes` 同理。
 *
 * 只用于 `store.ts` 的迁移那一步（本地存储里可能躺着 1.2.9 的 `key`、也可能躺着这版开发期间存的
 * `prefix`/`suffix`）。已经写了 `content` 的一律原样——那是这一代自己的口径，别拿旧键覆盖它。
 */
export function liftLegacyContents(template: ReceiptTemplate): ReceiptTemplate {
  const mergeAffixMap = (contents: Record<string, string> | undefined, affixes: Record<string, unknown> | undefined): Record<string, string> | undefined => {
    if (!affixes) return contents;
    const out = { ...contents };
    for (const [k, a] of Object.entries(affixes)) {
      if (out[k]) continue;
      const { prefix, suffix } = (a ?? {}) as { prefix?: string; suffix?: string };
      const tpl = affixToContent(prefix, suffix, k);
      if (tpl) out[k] = tpl;
    }
    return Object.keys(out).length ? out : contents;
  };
  const sections = template.sections.map((sec) => {
    const next: ReceiptSection = { ...sec };
    const bag = next as unknown as Record<string, unknown>;
    const fieldAffixes = bag.fieldAffixes as Record<string, unknown> | undefined;
    const columnAffixes = bag.columnAffixes as Record<string, unknown> | undefined;
    delete bag.fieldAffixes;
    delete bag.columnAffixes;
    if (fieldAffixes) next.fieldContents = mergeAffixMap(next.fieldContents, fieldAffixes);
    if (columnAffixes) next.columnContents = mergeAffixMap(next.columnContents, columnAffixes);
    if (sec.rows) {
      next.rows = sec.rows.map((row) => ({
        cells: row.cells.map((cell) => {
          const { prefix, suffix, showUnit, content, key, ...rest } = cell as GridCell & {
            prefix?: string;
            suffix?: string;
            showUnit?: boolean;
            key?: string;
          };
          const nextCell = { ...rest } as GridCell & { key?: string };
          if (hasContent(content)) return { ...nextCell, content };
          if (!key) return nextCell;
          return { ...nextCell, content: affixToContent(prefix, suffix, key) ?? `{{${key}}}` };
        }),
      }));
    }
    return next;
  });
  return { ...template, sections };
}

/** 落盘前清一遍全部内容：只写了空白的当作没写，整张空表不留键 */
export function sanitizeContents(template: ReceiptTemplate): ReceiptTemplate {
  const kept = (map?: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(map ?? {})) {
      const c = cleanContent(v);
      // 与"什么都不写"等价的模板（就只有本字段自己）不留键，导出与指纹都少一层噪音
      if (c && c !== `{{${k}}}`) out[k] = c;
    }
    return out;
  };
  const sections = template.sections.map((sec) => {
    const next: typeof sec = { ...sec };
    const fieldContents = kept(sec.fieldContents);
    const columnContents = kept(sec.columnContents);
    if (Object.keys(fieldContents).length > 0) next.fieldContents = fieldContents;
    else delete next.fieldContents;
    if (Object.keys(columnContents).length > 0) next.columnContents = columnContents;
    else delete next.columnContents;
    if (sec.rows) {
      next.rows = sec.rows.map((row) => ({
        cells: row.cells.map((cell) => {
          const c = cleanContent(cell.content);
          if (c === cell.content) return cell;
          const { content, ...rest } = cell;
          return c ? { ...rest, content: c } : rest;
        }),
      }));
    }
    return next;
  });
  return { ...template, sections };
}
