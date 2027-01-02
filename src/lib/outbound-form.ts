/**
 * 出库单表单的**模型**（02 §M11 F11.1）：草稿态的字段集、单位换算、必填判据。
 *
 * 为什么单独一份：出库有两个填写入口——「库存与出库」列表/详情的弹窗表单
 * （`OutboundFormDialog`）与磅房工作台出库模式那格的就地编辑
 * （`OutboundFormPanel`）。两边各写一套 ÷1000 与「还差哪几项」，迟早一边改成元/公斤、
 * 另一边还按元/吨判，而这两个入口写的必须是同一行账。
 *
 * 界面纪律不变：**校验以后端为准**（`outbound.rs::validate_save` 的中文短句原样透传），
 * 这里只做「一眼能看出没填」的即时提示与超库存参考数，不另立一套判据。
 */
import { amountFen } from "@/lib/calc";
import type { OutboundKind, OutboundPiecePriceMode, OutboundSaleMode } from "@/lib/constants";
import { saleModeOf } from "@/lib/constants";
import { fromKg, fromYuanPerKg, toYuanPerKg, todayISO } from "@/lib/format";
import type { OutboundOrder, OutboundSaveInput } from "@/mock/types";

/** 表单态一律用「人看的单位」（kg / 元每公斤 / 元每件），提交时才换算成定点整数，避免两处 ÷1000 各算各的 */
export interface OutboundDraft {
  kind: OutboundKind;
  /** 销售计价方式（0066）：weight 称重（净重×元/公斤）| piece 按件（件数×元/件）。登记出库不参与，恒 weight */
  sale_mode: OutboundSaleMode;
  business_date: string;
  party_id: string;
  counterparty_label: string;
  variety_id: string;
  grade: string;
  warehouse_id: string;
  slot_id: string;
  vehicle_no: string;
  driver_name: string;
  net_kg: string;
  price_yuan_kg: string;
  /** 按件/按袋三件套：件数（袋数）/ 每件（袋）折算重量（kg）/ 单价（元/件、元/袋）。称重档不读不写这三格 */
  piece_count: string;
  piece_weight_kg: string;
  price_yuan_piece: string;
  /** 按袋计量（0067）：选中的袋型 id，空＝不选袋型（按件手填单件重量） */
  bag_type_id: string;
  /** 按件/按袋档的销售计价口径（仅销售单用）：按件[袋]价 或 按公斤价，二选一 */
  piece_price_mode: OutboundPiecePriceMode;
  remark: string;
}

export const EMPTY_OUTBOUND_DRAFT: OutboundDraft = {
  kind: "sale",
  sale_mode: "weight",
  business_date: todayISO(),
  party_id: "",
  counterparty_label: "",
  variety_id: "",
  grade: "",
  warehouse_id: "",
  slot_id: "",
  vehicle_no: "",
  driver_name: "",
  net_kg: "",
  price_yuan_kg: "",
  piece_count: "",
  piece_weight_kg: "",
  price_yuan_piece: "",
  bag_type_id: "",
  piece_price_mode: "piece",
  remark: "",
};

export function outboundDraftOf(o: OutboundOrder | null): OutboundDraft {
  if (!o) return { ...EMPTY_OUTBOUND_DRAFT, business_date: todayISO() };
  const mode = saleModeOf(o.sale_mode);
  return {
    kind: o.kind,
    sale_mode: mode,
    business_date: o.business_date,
    party_id: o.party_id == null ? "" : String(o.party_id),
    counterparty_label: o.counterparty_label ?? "",
    variety_id: o.variety_id == null ? "" : String(o.variety_id),
    grade: o.grade ?? "",
    warehouse_id: String(o.warehouse_id),
    slot_id: o.slot_id == null ? "" : String(o.slot_id),
    vehicle_no: o.vehicle_no ?? "",
    driver_name: o.driver_name ?? "",
    net_kg: o.net_weight_01kg == null ? "" : String(o.net_weight_01kg / 10),
    price_yuan_kg: o.price_fen_per_ton == null ? "" : String(toYuanPerKg(o.price_fen_per_ton)),
    piece_count: o.piece_count == null ? "" : String(o.piece_count),
    piece_weight_kg: o.piece_weight_01kg == null ? "" : String(o.piece_weight_01kg / 10),
    price_yuan_piece: o.price_fen_per_piece == null ? "" : String(o.price_fen_per_piece / 100),
    // 出库新流程不再维护袋型：编辑旧草稿时把历史袋型转成已存的每件重量，保存后不再回写袋型。
    bag_type_id: "",
    // 按件/按袋老单只有件价；按公斤价的（price_fen_per_piece 为空）回显为按公斤
    piece_price_mode: mode === "piece" && o.price_fen_per_piece == null && o.price_fen_per_ton != null ? "weight" : "piece",
    remark: o.remark ?? "",
  };
}

/**
 * 还差哪几项 = 后端 `validate_save` 的必填集（仓房、商品，销售出库再加领出方档案；
 * 按件档再加件数三件套）。灰按钮不解释自己只会让人反复点，所以两边都把缺的项念出来。
 */
export function missingOutboundFields(d: OutboundDraft): string[] {
  const pieceMode = d.sale_mode === "piece";
  const isBag = d.bag_type_id !== "";
  const unit = isBag ? "袋" : "件";
  const pieceMissing = pieceMode
    ? [
        d.piece_count.trim() === "" && (isBag ? "袋数" : "件数"),
        d.piece_weight_kg.trim() === "" && (isBag ? "每袋重量" : "每件折算重量"),
        d.kind === "sale" && d.piece_price_mode === "weight" && d.price_yuan_kg.trim() === "" && "单价（元/公斤）",
        d.kind === "sale" && d.piece_price_mode === "piece" && d.price_yuan_piece.trim() === "" && `单价（元/${unit}）`,
      ]
    : [];
  return [
    d.warehouse_id === "" && "出仓仓房",
    d.variety_id === "" && "商品",
    d.kind === "sale" && d.party_id === "" && "客户档案",
    ...pieceMissing,
  ].filter(Boolean) as string[];
}

/** 数字格换算：空 → null；填了但不是个数 → `bad` 里说清是哪一格（别把 "2.6x" 悄悄存成 0） */
export function outboundNumbers(d: OutboundDraft): {
  net01: number | null;
  priceFen: number | null;
  pieceCount: number | null;
  pieceWeight01: number | null;
  priceFenPiece: number | null;
  bad: string | null;
} {
  const num = (raw: string, label: string): { v: number | null; bad: string | null } => {
    const t = raw.trim();
    if (t === "") return { v: null, bad: null };
    const n = Number(t.replace(/[,，\s]/g, ""));
    return Number.isFinite(n) ? { v: n, bad: null } : { v: null, bad: `${label}「${t}」不是个数` };
  };
  const net = num(d.net_kg, "出库净重");
  const price = num(d.price_yuan_kg, "单价");
  const pieceCount = num(d.piece_count, d.bag_type_id !== "" ? "袋数" : "件数");
  const pieceWeight = num(d.piece_weight_kg, d.bag_type_id !== "" ? "每袋重量" : "每件折算重量");
  const pricePiece = num(d.price_yuan_piece, d.bag_type_id !== "" ? "袋价" : "件价");
  const pieceWeight01 = pieceWeight.v == null ? null : Math.round(fromKg(pieceWeight.v));
  // 按件/按袋档的净重不是手填的：件数（袋数） × 每件（袋）折算重量（后端 save 按同一口径整体复算落库）
  const net01 =
    d.sale_mode === "piece"
      ? pieceCount.v != null && pieceWeight01 != null
        ? Math.round(pieceCount.v * pieceWeight01)
        : null
      : net.v == null
        ? null
        : Math.round(fromKg(net.v));
  return {
    net01,
    priceFen: price.v == null ? null : Math.round(fromYuanPerKg(price.v)),
    pieceCount: pieceCount.v == null ? null : Math.round(pieceCount.v),
    pieceWeight01,
    priceFenPiece: pricePiece.v == null ? null : Math.round(pricePiece.v * 100),
    bad: net.bad ?? price.bad ?? pieceCount.bad ?? pieceWeight.bad ?? pricePiece.bad,
  };
}

/** 货款试算（与销售出库才计价同一条判据，仅用于界面回显）：按件档 件数 × 元/件，称重档 净重 × 元/公斤 */
export function outboundGoodsFen(d: OutboundDraft): number | null {
  const { net01, priceFen, pieceCount, priceFenPiece } = outboundNumbers(d);
  if (d.kind !== "sale") return null;
  if (d.sale_mode === "piece") {
    if (d.piece_price_mode === "weight") return net01 != null && priceFen != null ? amountFen(net01, priceFen) : null;
    return pieceCount != null && priceFenPiece != null ? pieceCount * priceFenPiece : null;
  }
  return net01 != null && priceFen != null ? amountFen(net01, priceFen) : null;
}

/** 本单是否已过地磅（0029）：判据是毛/皮任一非空，不是 `weight_source === 'scale'` */
export function outboundWeighed(o: OutboundOrder | null | undefined): boolean {
  return o?.gross_weight_01kg != null || o?.tare_weight_01kg != null;
}

/**
 * 表单态 → `api.saveOutbound` 入参。`orderNo` 传 null 即新建（后端取 CK 号）。
 * 登记出库那一支单价一律留空：填了会被后端打回，与其让人填完再拒，不如不送。
 * 按件档净重不手填（后端按 件数 × 每件折算重量 复算），公斤单价必须留空，反之亦然——
 * 哪一格该空就送 null，别把另一档的残留值送上去。
 */
export function outboundSaveInput(
  d: OutboundDraft,
  orderNo: string | null,
  operatorId: number,
  feeChoices: Record<string, string> = {},
): OutboundSaveInput {
  const isSale = d.kind === "sale";
  const pieceMode = d.sale_mode === "piece";
  const pieceByWeight = pieceMode && isSale && d.piece_price_mode === "weight";
  const pieceByPiece = pieceMode && isSale && d.piece_price_mode === "piece";
  const { net01, priceFen, pieceCount, pieceWeight01, priceFenPiece } = outboundNumbers(d);
  return {
    order_no: orderNo,
    kind: d.kind,
    business_date: d.business_date,
    party_id: d.party_id === "" ? null : Number(d.party_id),
    counterparty_label: d.counterparty_label.trim() || null,
    variety_id: d.variety_id === "" ? null : Number(d.variety_id),
    grade: d.grade || null,
    warehouse_id: Number(d.warehouse_id),
    slot_id: d.slot_id === "" ? null : Number(d.slot_id),
    vehicle_no: d.vehicle_no.trim() || null,
    driver_name: d.driver_name.trim() || null,
    net_weight_01kg: pieceMode ? null : net01,
    price_fen_per_ton: isSale && (!pieceMode || pieceByWeight) ? priceFen : null,
    sale_mode: pieceMode ? "piece" : "weight",
    piece_count: pieceMode ? pieceCount : null,
    price_fen_per_piece: pieceByPiece ? priceFenPiece : null,
    piece_weight_01kg: pieceMode ? pieceWeight01 : null,
    bag_type_id: pieceMode && d.bag_type_id !== "" ? Number(d.bag_type_id) : null,
    remark: d.remark.trim() || null,
    fees: Object.entries(feeChoices)
      .filter(([, v]) => v)
      .map(([id, v]) => ({
        fee_item_id: Number(id),
        exempt: v === "__exempt__",
        provider_id: v && v !== "__exempt__" ? Number(v) : null,
      })),
    operator_id: operatorId,
  };
}
