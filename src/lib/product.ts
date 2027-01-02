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
 * 首期「每袋多重」只认袋型档案，不再读取商品画像里的重复重量字段；没有默认袋型时，
 * 由出库单现场选择袋型或录入件重。
 */
export function saleProfilePatch(
  v: GrainVariety | null | undefined,
  bagTypes: { id: number; weight_01kg: number }[],
): { sale_mode?: "weight" | "piece"; bag_type_id?: string; piece_weight_kg?: string } {
  if (!v || v.sale_enabled === 0 || v.sale_mode !== "piece") return {};
  const bag = v.default_bag_type_id != null ? bagTypes.find((b) => b.id === v.default_bag_type_id) : undefined;
  return {
    sale_mode: "piece",
    bag_type_id: bag ? String(bag.id) : "",
    ...(bag ? { piece_weight_kg: String(bag.weight_01kg / 10) } : {}),
  };
}
