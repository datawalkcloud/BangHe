/**
 * 打印模板里的「单个费用项目 / 对应工人」绑定（0064 费用引擎的票面出口）。
 *
 * 票面原先只能印两项聚合：`fee_total`（合计）/ `fee_detail`（明细长句）。
 * 站在自建了多个费用项目（卸车费、装车费、拉货费……）时想只印其中一个、连它的收款对象
 * （现场口语里的「工人」）一起印，聚合字段做不到——明细是一整串中文句，反解它会把项目名里
 * 带空格的、改过名的全弄错。
 *
 * 绑定键与档案字段（`cf:<id>`）同一条设计：认**费用项目 id**，不认名字。名字是字典数据，
 * 站长随时能改；票面标签在编辑器和出票那一刻按 id 现取名称（记录里还留着当时的名称快照兜底）。
 *
 *   `fee:<id>:amount`   → 该项目本单金额（已结算落定的数字、未结算「待结算」、免收「免收」、无记录「—」）
 *   `fee:<id>:provider` → 该项目本单的收款对象（工人 / 班组 / 车队 / 公司）
 *
 * 取值读单据详情上的 `fee_lines`（后端 `fees::doc_lines` / 演示层 `docFeeSummary().lines`），
 * 只在 `weigh_order` / `outbound_voucher`（及停用的 `outbound_order`）这三个带费用上下文的场景可用。
 */
import { money } from "@/lib/format";
import type { FeeDocLine, FeeItem } from "@/lib/fee-types";

/** 字段面板里的组名：与 `fee_total` 等三项聚合字段同组 */
export const FEE_FIELD_GROUP = "人工费用";

export type FeeBindingPart = "amount" | "provider";

export interface FeeBinding {
  itemId: number;
  part: FeeBindingPart;
}

const FEE_BINDING = /^fee:(\d+):(amount|provider)$/;

/** 给一个费用项目出绑定串：`feeBinding(3, "amount")` → `"fee:3:amount"` */
export const feeBinding = (itemId: number, part: FeeBindingPart): string => `fee:${itemId}:${part}`;

/** 解析绑定串；不是费用项目绑定就回 null（`cf:` 与场景固定字段都不走这里） */
export function parseFeeBinding(key: string | undefined): FeeBinding | null {
  if (!key) return null;
  const m = FEE_BINDING.exec(key.trim());
  return m ? { itemId: Number(m[1]), part: m[2] as FeeBindingPart } : null;
}

export const isFeeBinding = (key: string | undefined): boolean => parseFeeBinding(key) !== null;

/** 字段标签：编辑器的 `@` 词表与票面字段区的行名共用这一份，两处不许各写一版 */
export function feeFieldLabel(itemName: string, part: FeeBindingPart): string {
  return part === "amount" ? `人工费用·${itemName}` : `人工费用·${itemName}·工人`;
}

/** 读一次绑定的结果，三态与档案字段（`custom-fields.ts::CustomFieldRead`）对齐 */
export type FeeBindingRead =
  /** 不是 `fee:` 绑定 */
  | { state: "off" }
  /** 字典与本单记录里都找不到这个项目：项目被删了，或模板来自另一站的字典 */
  | { state: "deleted" }
  | {
      state: "ok";
      itemId: number;
      part: FeeBindingPart;
      label: string;
      group: string;
      kind: "money" | "text";
      text: string;
    };

export interface FeeBindingContext {
  /** 本机费用项目字典；`undefined` = 这个打印入口没提供字典（非费用场景或忘了带） */
  feeItems?: readonly FeeItem[];
  order?: { fee_lines?: FeeDocLine[] } | null;
  outbound?: { fee_lines?: FeeDocLine[] } | null;
}

/** 单个费用项目在本单上的取值：金额按记录状态给出人话，收款对象只给名字裸值。
 * 0072 加工按价格档可能产生同一项目的多条记录：金额汇总，收款对象去重拼接。 */
function lineText(lines: FeeDocLine[], part: FeeBindingPart): string {
  const active = lines.filter((l) => l.status !== "voided");
  if (active.length === 0) return "—";
  if (part === "amount") {
    if (active.every((l) => l.status === "exempt")) return "免收";
    const recorded = active.filter((l) => l.status === "recorded");
    if (recorded.length === 0) return "—";
    const sum = recorded.reduce((s, l) => s + l.amount_fen, 0);
    // 登记即生效：金额已随结算落定印数字，未结算（单还开着）印「待结算」
    return sum > 0 ? money(sum, false) : "待结算";
  }
  const names = [...new Set(active.filter((l) => l.status === "recorded").map((l) => (l.provider_name ?? "").trim()).filter(Boolean))];
  return names.length ? names.join("、") : "—";
}

/**
 * 按费用项目 id 取「这一项本单的金额 / 收款对象」。
 *
 * 与档案字段一样，**项目名出票时按 id 现取**（`ctx.feeItems`），取不到就退回费用记录上存的项目名快照，
 * 再没有才原样露出绑定串；所以本站改名后旧票面跟着新名走，历史记录也能自己证明当时叫什么。
 * 本单没有这一项的记录时不算「被删」：那只是本单没收这项费用，取值为「—」，整串由内容模板的
 * 「主字段取不到就整段不印」自然吃掉。
 */
export function readFeeBinding(key: string, ctx: FeeBindingContext): FeeBindingRead {
  const b = parseFeeBinding(key);
  if (!b) return { state: "off" };
  const lines = ctx.order?.fee_lines ?? ctx.outbound?.fee_lines;
  const matched = (lines ?? []).filter((l) => l.fee_item_id === b.itemId);
  const item = ctx.feeItems?.find((i) => i.id === b.itemId);
  if (!item && matched.length === 0) return { state: "deleted" };
  const name = item?.name ?? matched[0]?.fee_item_name ?? String(b.itemId);
  return {
    state: "ok",
    itemId: b.itemId,
    part: b.part,
    label: feeFieldLabel(name, b.part),
    group: FEE_FIELD_GROUP,
    kind: b.part === "amount" ? "money" : "text",
    text: lineText(matched, b.part),
  };
}
