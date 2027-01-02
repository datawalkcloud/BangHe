/**
 * 打印模板引擎的类型定义（自定义打印的统一抽象）。
 *
 * 设计目标：把「打印什么场景 / 该场景有哪些上下文数据 / 模板长什么样」三者解耦，
 * 这样新增一种票据只需在 scenarios.tsx 里登记一份目录，渲染器（render.tsx）与
 * 编辑器（TemplateEditor.tsx）无需改动即可支持。
 *
 * 与 05 文档 §9 的对应关系：三张核心票据（过磅单 / 质检单 / 结算凭证）原本写死在
 * sheets.tsx 里，现在改为「场景目录 + 用户模板」驱动；台账与日报表原本走系统打印，
 * 也纳入同一套模板体系，从而「每种场景都能自定义、且动态挑选字段」。
 */
import type { ReactNode } from "react";
import type { PaperId } from "@/lib/constants";
import { hasContent } from "./content";
import type { CodeScale } from "./code-size";
import type { MarginMm, ReceiptLayout } from "./paper";
import type { FeeItem } from "@/lib/fee-types";
import type {
  DailyReport,
  LedgerRow,
  OutboundDetail,
  Party,
  CustomField,
  PaymentRecord,
  QcReport,
  Settlement,
  Station,
  WeighOrder,
} from "@/mock/types";

/**
 * 系统中所有可打印小票的场景。与 `PrintLog.doc_type`、业务触发点一一对应。
 *
 * **这里的每一个 id 都会原样写进 `print_log.doc_type`**（`silent.ts` 里 `doc_type: scenario`，
 * 中间没有第二份映射），所以每个 id 都必须是库那一列 CHECK 允许的值——
 * 少一个值，票打得出来但留痕撞 CHECK（付款小票就这么活了很久，见迁移 0030）。
 * 判据钉在 `scripts/receipt-code/check.ts` 的 N 段。
 */
export type ReceiptScenario =
  | "weigh_order"
  | "quality_report"
  | "settlement_voucher"
  | "payment_receipt"
  | "outbound_order"
  | "outbound_voucher"
  | "ledger"
  | "daily_report";

/** 字段的语义类型，渲染器据此决定样式（金额/重量用等宽字体） */
export type FieldKind = "text" | "money" | "weight" | "ton" | "percent" | "datetime" | "enum";

/** 一个可被选入模板的上下文数据项（目录里的"一条数据"） */
export interface FieldDef {
  key: string;
  /** 中文名，编辑器的复选项与票面上的标签都用它 */
  label: string;
  /** 分组，编辑器按组折叠展示，便于在几十个字段里找到想要的 */
  group: string;
  kind: FieldKind;
}

/** 表格型区块里的一列定义 */
export interface ColumnDef {
  key: string;
  label: string;
  kind: FieldKind;
}

/** 一个可被表格区块引用的数据集（如结算单下的磅单明细、质检单下的指标） */
export interface TableDef {
  dataset: string;
  label: string;
  columns: ColumnDef[];
}

/**
 * 模板由若干有序区块组成；区块类型决定渲染方式。
 *
 * `qr` 与其他四种的区别只在落点：内容是同一条 `{{字段}}` 占位文本（与 text 区块同一套
 * 解析规则），但渲染出来是码而不是字。之所以仍让用户模板携带它而不写死在票面里——
 * 热敏机的码由 Rust（escpos 指令）画、A4 的码由前端 SVG 画，两边都必须读到同一份载荷，
 * 否则「预览里有什么、纸上就有什么」这条承诺就破了。
 *
 * 这个 kind 叫 `qr`、装的却可能是条码（`codeStyle`）：**kind 是存进用户本机模板里的字符串**，
 * 改名等于让所有存过码区块的站点一觉醒来发现票上没码了。所以加字段不改名，界面上叫「条码 / 二维码」。
 */
export type BlockKind = "kv" | "table" | "sign" | "text" | "qr" | "grid";

/**
 * 码区块要画哪一种码。
 *
 * 现场两种枪都有：激光枪（几十块钱那种键盘口）解不动二维码，影像枪两种都吃。
 * 票上只印二维码，遇到前一种枪就是一张扫不出来的纸。字段缺省仍是 `"qr"`——
 * 老模板里没有这个字段，缺什么就照历史行为来，不擅自改任何人已经打顺了的版式。
 * 出厂默认模板里现在只剩一枚码：过磅单那枚「凭票结算码」，在窗口给影像枪扫的，只出二维码。
 * 结算凭证从前出厂带一枚**仅一维条码**的「凭单码」（伺候键盘口激光枪），随"扫凭证核销挂账"
 * 那条入口一起退役了（02 §F1.4 本版：磅房只认磅单码）——码制这个字段留给站长自己加的码。
 */
export type CodeStyle = "qr" | "barcode" | "both";

/** 区块类型的中文名。编辑器的添加按钮与预览里"空区块"的提示共用这一份，不抄第二遍 */
export const BLOCK_LABEL: Record<BlockKind, string> = {
  kv: "字段区",
  table: "表格区",
  sign: "署名区",
  text: "文本行",
  qr: "条码 / 二维码",
  grid: "表格版式",
};

/** 码制选项的中文名（`ReceiptSection.codeStyle`） */
export const CODE_STYLE_LABEL: Record<CodeStyle, string> = {
  qr: "仅二维码",
  barcode: "仅一维条码（CODE128）",
  both: "二维码 + 条码都打",
};

/**
 * 票面字体（`ReceiptTemplate.font`）。存**代号**而不是直接把 CSS 字体串存进模板：
 * 一串自由文本会让人填进本机没装的字，屏上看着正常、换台机器就整张退回宋体，
 * 而这一份表同时给编辑器（选项）、渲染器（字体栈）和分享 JSON（取值范围）用，改一处就三处一起改。
 *
 * 缺省仍是宋体：针式与激光驱动的位图字库只保证宋体字距稳定，微软雅黑这类无衬线在 241 联单上
 * 容易糊成一团——所以这是「可以换」，不是「该换」。
 * 只管预览与窗口打印那两条 DOM 通道；热敏小票机打的是机头自带字库，`escpos.ts` 与
 * `queue_print.rs` 都不读这一项，编辑器里那条说明必须一起留着。
 */
export type ReceiptFont = "song" | "yahei" | "hei" | "fangsong" | "kai";

/** 票面字体的中文名（编辑器选项与分享 JSON 的取值范围都由这一份表推出） */
export const FONT_LABEL: Record<ReceiptFont, string> = {
  song: "宋体（出厂默认）",
  yahei: "微软雅黑",
  hei: "黑体",
  fangsong: "仿宋",
  kai: "楷体",
};

/** 字体代号 → CSS 字体栈。每个都带英文族名在前：中文 Windows 认英文名，简繁体中文名兜底 */
const FONT_STACK: Record<ReceiptFont, string> = {
  song: '"SimSun", "宋体", "NSimSun", serif',
  yahei: '"Microsoft YaHei", "微软雅黑", "PingFang SC", sans-serif',
  hei: '"SimHei", "黑体", "Microsoft YaHei", sans-serif',
  fangsong: '"FangSong", "仿宋", "FangSong_GB2312", serif',
  kai: '"KaiTi", "楷体", "KaiTi_GB2312", serif',
};

/** 老模板没有这一项 = 宋体（`!== false` 那批字段的同一口径：缺省不许改变已发出去的票面） */
export const fontStack = (font?: ReceiptFont): { fontFamily: string } => ({
  fontFamily: FONT_STACK[font ?? "song"] ?? FONT_STACK.song,
});

/**
 * 表格版式（grid 区块）里的一格。两种画法，对应两种纸质单据：
 *  - 缺省「标签在上、取值在下」挤在同一格，给要在一格里同时印名字与数值的栏用（出厂的两张
 *    固定表格都不再用这种，但用户自己排的格子还是这个默认形状）；
 *  - `head` = 表头格，只印标签、不印取值，与右侧的值格左右并排，与收购凭证 / 出库磅单这类
 *    「商品 ｜ ＿ ｜ 车号 ｜ ＿」的表单同形。值格不写标签（`label` 留空）就只印取值。
 * 既没写 `content` 也没写标签的格子 = 空白格，票面上留空供手写。
 */
export interface GridCell {
  /**
   * 这一格印什么，一整串说清（`content.ts`）：`{{字段}}` 是绑定，其余是固定文字。
   *
   * 取代从前的 `key` + `prefix`/`suffix` 三样——那三样既要把绑定的字段单独选一遍，又只能把
   * 固定文字挡在取值两侧，「约 4,269.0 公斤」这种写不出来。现在一格只有一个入口：
   * `{{net_weight}} kg` 就是「净重 + 单位」，`@净重 kg` 是它在编辑器里的写法。
   * 主字段 = 串里第一个绑定（`content.ts::primaryBinding`），它取不到值时整串不印。
   */
  content?: string;
  label: string;
  /** 跨列数（表单里「实付大写」那种通栏大格），缺省 1 */
  colspan?: number;
  /** 跨行数，缺省 1 */
  rowspan?: number;
  /**
   * 数值类用等宽，便于一列对齐。
   *
   * 排版属性不是取值口径：绑的是哪个字段由 `content` 说，这里只决定这格用不用等宽字体，
   * 编辑器选中字段时顺手按字段目录填一次，站长也能自己改（比如把单号那格也排成等宽）。
   */
  kind?: FieldKind;
  /** 表头格：只印标签、垂直居中，取值在它右边那一格（见上面的说明） */
  head?: boolean;
  /** 站长在编辑器里调的对齐；缺省按表头格居中、值格左对齐的历史行为 */
  align?: "left" | "center" | "right";
  /** 站长在编辑器里调的字号（px），缺省沿用票面 12px */
  fontSize?: number;
  /**
   * 这一格的行距（倍数，如 1.3）。缺省：表头格继承票面的 1.6，取值格用 1.35。
   *
   * 为什么要能调：表头格（`head`）的文字直接落在 `<td>` 里、吃票面根上的 `leading-[1.6]`，
   * 取值格的内层 `<p>` 却是写死的 1.35——同一行两套行距，行高地板由表头格抬起来。
   * 241 那种一行排四栏（标签｜值｜标签｜值）的表格，站长把字号从 13 调到 15，行高跟着
   * 1.6 一起长，整张单子就顶出纸去；只能反过来把字号调小。有了这一项才能「字号加大、行距收住」。
   */
  lineHeight?: number;
  /** 加粗 / 斜体，缺省关闭 */
  bold?: boolean;
  italic?: boolean;
  /** 这一格画不画线；缺省画。关掉的是这一格的框，相邻格的线不受影响 */
  border?: boolean;
  /** 垂直对齐，缺省表头格居中、其余顶对齐 */
  valign?: "top" | "middle" | "bottom";
  /** 不换行：像是「3 号平 A 区」这种短值，宁可撑宽列也别折成两行 */
  nowrap?: boolean;
  /** 背景色（CSS 颜色值），缺省透明 */
  bg?: string;
  /** 格内边距（px），缺省沿用票面的 6px 横 / 2px 竖 */
  padding?: number;
}

export interface GridRow {
  cells: GridCell[];
}

/**
 * 这一格是不是「取值格」：不是表头格，且内容里写了东西（绑定或固定文字都算）。
 *
 * 预览画格子（`render.tsx::GridBlock`）与热敏降级打行（下面的 `gridValueLines`）共用这一个判据，
 * 两边一分叉就会出现「预览里写着、纸上没有」的那类格子。
 */
export function isValueCell(c: GridCell): boolean {
  return !c.head && hasContent(c.content);
}

/**
 * 表格版式降级成「标签 + 值」行时的行序（`render.tsx` 的小票风格分支与 `escpos.ts` 共用）。
 *
 * 值格不写标签，标签从哪儿补：先认同一行左边最近的表头格（「商品 ｜ ＿」左右两格），
 * 整行只有值格时（「毛重 / 皮重 …」表头行 + 下面一整行空格）认上一行同一列的标签。
 * 画格子那一侧由浏览器排版，降级这一侧没有格子可画、只能靠这份行序——两处必须同一个解析，
 * 否则纸上少掉的正是预览里看到的那几格。表头格与没写内容的空白格不打行，它们只给值格补标签。
 */
export function gridValueLines(rows: GridRow[]): GridCell[] {
  const out: GridCell[] = [];
  let prev: { label: string; start: number; span: number }[] = [];
  for (const row of rows) {
    const cur: { label: string; start: number; span: number }[] = [];
    let col = 0;
    let pending = "";
    for (const c of row.cells) {
      const span = c.colspan ?? 1;
      if (isValueCell(c)) {
        const above = prev.find((p) => col >= p.start && col < p.start + p.span)?.label ?? "";
        out.push({ ...c, label: c.label || pending || above });
      } else if (c.label) {
        pending = c.label;
      }
      cur.push({ label: c.label, start: col, span });
      col += span;
    }
    prev = cur;
  }
  return out;
}

export interface ReceiptSection {
  id: string;
  kind: BlockKind;
  /** kv / table / sign 区块的标题（可空） */
  title?: string;
  /** kv：被选入的字段 key（顺序即票面顺序） */
  fields?: string[];
  /**
   * kv：每个字段那一行的内容（`{{字段}}` 认本场景字段目录）。
   *
   * 字段区没有格子可挂设置，所以这份映射挂在区块上：`{ gross_weight: "{{gross_weight}} kg" }`
   * 就是出厂小票上那行「毛重 6,123.4 kg」。没列进来的字段印裸值——键只在该行要说点别的
   * 时才出现（`content.ts::sanitizeContents` 把「就等于本字段自己」那种写法也归成没写）。
   */
  fieldContents?: Record<string, string>;
  /** table：引用的数据集 + 选中列 */
  dataset?: string;
  columns?: string[];
  /**
   * table：每一列的内容。`{{字段}}` 在这里认**本行的列**，所以一列之内每行能印自己的单位
   * （质检指标的「实测」一列里水分是 %、容重是 g/L，写死一个后缀必然有一行说错话）。
   */
  columnContents?: Record<string, string>;
  /** sign：署名栏标签，如 ["磅员","化验员","售粮人签字"] */
  signers?: string[];
  /** grid：固定表格的行列定义（按行列出格子，跨列/跨行由格子上声明） */
  rows?: GridRow[];
  /**
   * grid 各列的相对宽度权重（下标 = 第几列，与第一行各格 colspans 拆出来的列对齐）。
   * 缺省每列 1 份均分；站长在编辑器里把「入库仓号」那列从 1 份调到 3 份，只改这一列，
   * 别处格线不动。`render.tsx` 与编辑器共用这一份，打印和预览不会走样。
   */
  colWidths?: number[];
  /** grid 各行高度（px，下标 = 第几行）；缺省由内容撑开 */
  rowHeights?: number[];
  /** text / qr：自由文本行（如备注、提示语），qr 区块里这条就是码的载荷，支持 {{字段}} 占位 */
  text?: string;
  /** qr：画哪种码。缺省 `"qr"`（这个字段出现之前存下来的模板全都只有二维码） */
  codeStyle?: CodeStyle;
  /**
   * qr：码的尺寸档位（见 `code-size.ts` 的档位表，一模块占几个点）。
   *
   * 从前只有 A4 与预览认它、热敏机恒用固件默认的 4 点，于是站长把「大」调到最大，
   * 小票机打出来分毫未变——现在三条路都读它。二维码与一维码共用这一档：
   * 对条码而言它是窄条的宽度，同一档出来的物理大小与二维码一致。
   */
  qrScale?: CodeScale;
  /**
   * qr：码下方是否附一行可读的内容——**就是码的载荷原文**。本版的载荷就是单号本体
   * （02 §F1.4），所以这一行与票面那行「单号」同值：它的用处不再是"码里还有位前缀、
   * 票头没写"，而是磨花、缺针时人眼能直接读出码里究竟装了什么、与票头对不对得上。
   *
   * 码被晒白、磨花、缺针断线之后，这行字是票上唯一还认得出是哪张单的东西，所以它是现场
   * 兜底而不是版式偏好：**缺省即印**。没写过这个字段的老模板由 `defaults.ts` 的
   * `normalizeTemplate` 在取用那一刻补成 `true`；只有用户明确关过（`false`）的不印。
   * 热敏那一路（`escpos.ts`）与 A4 / 预览这一路都认它，两处不能再分叉。
   */
  qrCaption?: boolean;
  /**
   * 业务流程必备件：编辑器不给删、取用模板时缺了会被补回（`defaults.ts::normalizeTemplate`）。
   *
   * 现在只有**出库码单**的凭单码带这个标记，而那张票自 2026-11-25 起既不出票、也不在编辑器标签排里
   * （出库合一到出库磅单一张纸上）——留着它是因为存过这版自定义模板的站点，取用侧仍按同一套规矩
   * 补齐，不因为一次版式合并就改人家存过的东西。磅单的凭票码不再属于必备件（2026-11-19
   * 起可选）——没有扫码枪、或 58 纸嫌它占版的站点可以在编辑器里直接删掉，结算窗口仍能按单号
   * 手敲或刷流转卡找到这张单。出厂默认照样带着它，只是删除入口不再锁死。
   */
  required?: boolean;
}

/** 一张完整的打印模板 */
export interface ReceiptTemplate {
  scenario: ReceiptScenario;
  name: string;
  /**
   * 这张版式属于哪张纸——**存储键的第二维**（`store.ts` 的 `custom[scenario][paper]`），
   * 不是模板里一个可以随手改的字段：编辑器顶部切的就是它，打印时取的是台账那台打印机登记的纸。
   * 内置五值之外还可能是自定义纸 `custom:宽x高`（队列机登记的尺寸纸）。
   */
  paper: PaperId;
  /**
   * 票面版式，缺省按纸型推（热敏 → 小票风格，A4 / 针式 → 单据风格）。
   *
   * 2026-11-26 起编辑器不再给这一项下拉：纸型既然成了存储键，版式跟着纸型定才不会把
   * 80 热敏的票存成 A4 版式。字段保留是因为**存过的取值仍然生效**——从前把 241 联单排成
   * 小票风格的站点，不该因为一次改版把人家调好的东西悄悄换回去。见 paper.ts 的说明。
   */
  layout?: ReceiptLayout;
  /**
   * 票面字体，缺省宋体。整张票一个字体（不是每格一个）：换字体是为了「A4 上想看得现代点」，
   * 一格一个只会让一张票上出现四种字。取值范围与字体栈都在 `FONT_LABEL` / `fontStack`，见那里的说明。
   */
  font?: ReceiptFont;
  /** 票据大标题，如「收购码单（过磅单）」 */
  title: string;
  /**
   * 这张模板的可打区域内缩（mm），只写站点要在纸型默认边距之上**再让开**的那几边。
   *
   * 为什么要有它：241 联单出厂排的是 10/10 边距，正文恰好铺满针式机能打的那一条（221mm）。
   * 现场装订时存根要打孔裁边，装订线一旦压进纸面一点，最左那一栏（单号、商品）就被吃掉半个字。
   * 纸的标称宽度改不得（驱动按 241 送纸），能改的只有"内容允许站在哪一块"——所以这里是内缩，
   * 不是页宽：`@page size` 仍是整张纸，只是 `margin` 变大、正文跟着收窄（`printPage.ts` 的视口宽同理）。
   *
   * 存在模板而不是站点设置里：同一台针式机上，收购凭证要留装订边、客户那一联不留，
   * 这是那张票的版式属性。缺项与脏值一律退回纸型默认（`paper.ts::resolveMarginMm`），
   * 存过旧版模板的站点票面分毫不动。只管走 DOM 的那两条路（窗口预览、编辑器打印测试）；
   * 静默直打与热敏机按驱动/机头上报的可打区排（`queue_print.rs` 头注释：程序不选纸），不读这一项。
   */
  marginMm?: Partial<MarginMm>;
  /** 联次说明，如「第一联 存根（粮站留存）」 */
  copyNote: string;
  /** 是否允许在票面上显示「补打」角标（补打场景由打印入口传入，这里只是开关） */
  showReprintBadge: boolean;
  /**
   * 票头站点名是否展示。缺省视为展示（取用侧判 `!== false`）：这个字段出现之前存下来的
   * 模板里没有它，而"热敏票第一眼认出是哪家的票"从来是票头的本职，老站点不能一升级就没了抬头。
   * 预览（`render.tsx` 两种版式）与热敏直打（`escpos.ts` 票头）认同一个开关，不许分叉。
   */
  showStationName?: boolean;
  /**
   * 单据风格（A4 / 241）票头的地址是否展示。缺省视为展示（`!== false`，理由同站点名）。
   * 小票风格（热敏）票头本来就不印地址电话——58mm 上要占三四行，对"拿票去结算"毫无用处
   * （见 `render.tsx` 票头注释），这个开关不负责把它们新加到热敏票上。
   */
  showStationAddress?: boolean;
  /** 单据风格票头的电话是否展示。缺省视为展示，其余同 `showStationAddress`。 */
  showStationPhone?: boolean;
  /** 票头票据标题（如「收购码单（过磅单）」）是否展示。缺省视为展示（`!== false`）。 */
  showTitle?: boolean;
  /**
   * 单据风格（A4 / 241）票头两行（站点名、票据标题）的行距倍数。缺省：继承票面根上的 1.6。
   * 为什么要能调：这两行字本身只有 19px + 15px，但 1.6 的行距把它们撑成 30.4 + 24 = 54.4px，
   * 241 三等分上光票头就吃掉 14.9mm——单子越排越挤，中间表格的行高反而不够。
   * 调成 1.2 只压掉那两行多余的空隙，字号、字重、字距都不动，抬头照样显眼。
   * 只管单据风格那两行；热敏票头的第一行本来就写死 `leading-[1.2]`（机头打的是点阵，不是这套 CSS），
   * 和地址电话一样，这个开关不在小票上生效。
   */
  headerLeading?: number;
  /**
   * 联次说明是否展示。小票风格票头与票尾各印一次、单据风格在票尾——那是同一句话的两处落点，
   * 算同一个东西，开关一起关。缺省视为展示。
   */
  showCopyNote?: boolean;
  /** 票头单号是否展示。缺省视为展示；预览与热敏直打认同一个开关。 */
  showDocNo?: boolean;
  /** 票头日期是否展示。缺省视为展示；预览与热敏直打认同一个开关。 */
  showDocDate?: boolean;
  /** 是否印默认票头分隔线。表格自带边框时可关闭。 */
  showHeaderRule?: boolean;
  /** 是否印系统票尾。需要自定义票尾时可用区块排版。 */
  showFooter?: boolean;
  sections: ReceiptSection[];
  updatedAt: string;
}

/** 把人员 id 翻译成姓名；署名栏与经手人列都用它 */
export type NameResolver = (id: number | null | undefined) => string;

/**
 * 渲染某张小票时需要的全部上下文。
 * 一个对象装下所有场景的载荷，缺哪个由对应场景的解析器自行判空——
 * 这样 ReceiptContext 类型稳定，新增场景不必改到处传参。
 */
export interface ReceiptContext {
  station: Station;
  names: NameResolver;
  reprint?: boolean;
  /** 当前单据本次是第几次打印（此前成功次数 + 1）。 */
  printNumber?: number;
  order?: WeighOrder;
  qc?: QcReport | null;
  /** 售粮人档案（收购凭证的卖方电话 / 银行 / 地址几格印真值，磅单本身没存这些） */
  party?: Party | null;
  /**
   * 站长自建的档案字段字典（03 §9.31），只在带档案上下文的场景里给（见
   * `scenarios.tsx::CUSTOM_FIELD_SCENARIOS`）。磅单场景给的是**农户 + 磅单两份合并字典**
   * （本轮 `weigh_order` 已接通），id 全局唯一不撞。
   *
   * 为什么值已经在 `party.custom_fields` / `order.custom_fields` 里、还要额外带这份字典：模板里存的是
   * `cf:<id>` 绑定，出票时要按 id 现取**字段名**当那一行的标签。标签若跟着模板存死，站长把「种植面积」改名之后
   * 台账、详情、列表都换成新名、票面却还印旧名——正是一处静默分叉。
   *
   * 取值按字段 `entity` 分路（见 `lib/custom-fields.ts::readCustomFieldBinding`）：`party` 字段读
   * `ctx.party.custom_fields`，`weigh_order` 字段读 `ctx.order.custom_fields`。老模板绑的农户字段一字不变。
   *
   * `undefined` 与空数组是两件事：`undefined`＝这个入口压根不提供档案字段（其余七种票），
   * 空数组＝提供了、但站长还没建过字段。渲染侧据此把「字段被删了」与「这场合不该有档案字段」
   * 分开处理（见 `lib/custom-fields.ts::readCustomFieldBinding`）。
   */
  customFields?: CustomField[];
  /**
   * 本机人工费用项目字典（0064）。`fee:<id>:amount|provider` 绑定在出票时按 id 现取项目名
   * （编辑器的 `@` 词表也用同一份名称），项目改名后旧模板跟着新名走；记录里还留着当时的
   * 项目名快照，字典没带时退回它。`undefined` = 这个打印入口没提供字典（不带人工费用的票）。
   */
  feeItems?: FeeItem[];
  settlement?: Settlement;
  payment?: PaymentRecord;
  /** 出库码单（F11.7）。带 0029 的毛/皮与称重轨迹，票面才印得出「这重量怎么来的」 */
  outbound?: OutboundDetail;
  ledgerRows?: LedgerRow[];
  daily?: DailyReport;
}

/** 场景规格：目录 + 解析器 + 样例，渲染器与编辑器都只认这个接口 */
export interface ScenarioSpec {
  id: ReceiptScenario;
  label: string;
  /** 业务里在哪里触发打印（用于规划说明） */
  entry: string;
  /** 字段目录，编辑器据此渲染可选数据面板 */
  fields: FieldDef[];
  /** 字段分组顺序（决定面板折叠顺序） */
  groups: string[];
  /** 表格型数据集（质检指标 / 结算磅单明细 / 台账行 / 日报表商品行） */
  tables?: TableDef[];
  /**
   * 按 key 把一条上下文数据解析成票面文本。
   *
   * **一律裸值**：这里出现的每一个数字都不带单位、不带货币符（`content.ts`），
   * 单位与拼法归版式（`GridCell.content`、`ReceiptSection.fieldContents/columnContents`）。
   */
  resolveField: (key: string, ctx: ReceiptContext) => ReactNode;
  /** 取某数据集的行（已解析为「列 key → 文本」），无该数据集返回空 */
  tableRows?: (dataset: string, ctx: ReceiptContext) => Array<Record<string, ReactNode>>;
  /** 编辑器实时预览用的样例上下文（不依赖接口） */
  sampleContext: () => ReceiptContext;
}
