import type { GrainVariety } from "@/mock/types";

/**
 * 商品进销角色过滤（0068）。
 *
 * 主档仍是 `grain_variety` / `variety_id`，这里只做业务场景的候选过滤：
 * - 进货侧（制单、质检、收购价目）只列 `purchase_enabled=1` 的商品；
 * - 销售/出库侧只列 `sale_enabled=1` 的商品；
 * - 老数据/旧接口若缺字段按 `1`（开启）处理，老站点的下拉不会因为升级突然变空。
 */
export function purchaseProducts(varieties: GrainVariety[], keepId?: number | string | null): GrainVariety[] {
  return varieties.filter(
    (v) => v.is_active !== 0 && (v.purchase_enabled !== 0 || keepId != null && String(v.id) === String(keepId)),
  );
}

export function saleProducts(varieties: GrainVariety[], keepId?: number | string | null): GrainVariety[] {
  return varieties.filter(
    (v) => v.is_active !== 0 && (v.sale_enabled !== 0 || keepId != null && String(v.id) === String(keepId)),
  );
}

/**
 * 出库选择商品时带出的销售画像默认值。
 * 商品档案只维护「每袋/每件重量」，不再要求维护袋型字典；没有默认重量时由出库单现场填写。
 */
/**
 * 选择商品后给出库草稿打的补丁。
 *
 * 商品销售画像同时决定两件事：
 * - 计量方式：按重量商品走地磅，按件/按袋商品走数量录入；
 * - 计价单位：按件/按袋商品默认按件/袋单价，按重量商品默认按公斤单价。
 * 表单不再让用户重复选择这两项。
 */
export function saleProfilePatch(v: GrainVariety | null | undefined): {
  sale_mode?: "weight" | "piece";
  piece_weight_kg?: string;
  piece_count?: string;
  price_yuan_piece?: string;
  price_yuan_kg?: string;
  piece_price_mode?: "piece" | "weight";
} {
  if (!v || v.sale_enabled === 0) return {};
  if (v.sale_mode === "piece") {
    return {
      sale_mode: "piece",
      piece_price_mode: "piece",
      price_yuan_kg: "",
      ...(v.default_piece_weight_01kg != null ? { piece_weight_kg: String(v.default_piece_weight_01kg / 10) } : {}),
    };
  }
  // 从按件商品切回按重量商品：清掉数量档残值，计量区随即回到地磅称重界面。
  return {
    sale_mode: "weight",
    piece_count: "",
    piece_weight_kg: "",
    price_yuan_piece: "",
    piece_price_mode: "piece",
  };
}
