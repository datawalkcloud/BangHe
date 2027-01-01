/**
 * 出库单表单弹窗（02 §M11 F11.1）：「库存与出库」列表与出库详情页的建单 / 改草稿用这一张。
 * 磅房工作台的出库模式**不走弹窗**，用的是同一份模型下的就地编辑格子 `OutboundFormPanel`；
 * 两边的字段集、单位换算与必填判据都在 `lib/outbound-form.ts`，只有版式各自一份。
 *
 * 三条界面纪律跟着收购侧的老规矩走：
 *  1. **校验以后端为准**：这里只做「一眼能看出没填」的即时提示，真正拦下请求的是
 *     `outbound.rs::validate_save` 的中文短句，`onError` 原样透传（面板一律显示服务端原因，
 *     不自己编一句"保存失败"——现场要知道到底哪儿不对）。
 *  2. **超库存不在这里拦**：表单顶上一行账面结存只是给值仓看的参考数，
 *     不够也允许提交（完成出库时服务端记一句 `stock_warning`，绝不挡车）。
 *  3. 登记出库选中后单价格子直接禁用并清空——填了也会被后端拒绝，
 *     与其让人填完再被打回，不如那格子就不给填。
 *  4. **上过磅的单，净重那一格换成只读展示**（0029）：这一格从此有了第二个写入口
 *     （捕获路径按 毛 − 皮 算），两边都能写就是两份真相。提交时照原值回传，
 *     改不了也就盖不掉；后端 `outbound.rs::save` 那句拒绝是同一件事的硬的那一道。
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { OUTBOUND_KIND, OUTBOUND_SALE_MODE, PARTY_TYPE, type OutboundKind, type OutboundSaleMode } from "@/lib/constants";
import { money, ton, weight } from "@/lib/format";
import {
  EMPTY_OUTBOUND_DRAFT,
  missingOutboundFields,
  outboundDraftOf,
  outboundGoodsFen,
  outboundNumbers,
  outboundSaveInput,
  outboundWeighed,
  type OutboundDraft,
} from "@/lib/outbound-form";
import { useBagTypes, useGradesForVariety, useSlots, useVarieties, useWarehouses } from "@/hooks/useLookups";
import { saleProfilePatch, saleProducts } from "@/lib/product";
import { actorId } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { NewPartyButton } from "@/components/outbound/NewPartyButton";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { OutboundOrder } from "@/mock/types";

export function OutboundFormDialog({
  open,
  onOpenChange,
  editing,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  /** null＝新建 */
  editing: OutboundOrder | null;
}) {
  const qc = useQueryClient();
  const { data: varieties = [] } = useVarieties();
  const { data: warehouses = [] } = useWarehouses();
  const { data: slots = [] } = useSlots();
  const { data: bagTypes = [] } = useBagTypes();
  const activeWh = useMemo(() => warehouses.filter((w) => w.is_active === 1), [warehouses]);
  /**
   * 领出方候选：不限类型，第二参数一律不传。
   * 别写 `listParties("", "all")`——"all" 是界面筛选项的兜底值，真库侧 `list_parties`
   * 会拿它去比对 `party_type`，库里没有叫 all 的类型，查出来就是一张空表（建档页
   * `PartiesPage` 传的是 undefined，正是这个原因）。
   */
  const partiesQ = useQuery({ queryKey: ["parties", "outbound"], queryFn: () => api.listParties("") });
  const parties = useMemo(() => (partiesQ.data ?? []).filter((p) => p.status === "active"), [partiesQ.data]);

  const [d, setD] = useState<OutboundDraft>(EMPTY_OUTBOUND_DRAFT);
  // 出库等级下拉按所选商品的等级字典取数（§9.29）
  const { options: gradeOptions } = useGradesForVariety(Number(d.variety_id) || null);
  const patch = (p: Partial<OutboundDraft>) => setD((v) => ({ ...v, ...p }));
  // 每次打开都按当前编辑对象重置：改单和新建复用同一份表单，留着上一次的残值是串单的头号来源
  useEffect(() => {
    if (open) setD(outboundDraftOf(editing));
  }, [open, editing]);

  // 人工费用「建单必填」：适用出库且勾了建单必填的费用项目，制单时必须选定收款对象或免收
  const feeItemsQ = useQuery({ queryKey: ["fees", "items", "outbound"], queryFn: () => api.feeItemList({ doc_kind: "outbound", enabled: 1 }), enabled: open });
  const requiredFeeItems = useMemo(() => (feeItemsQ.data ?? []).filter((i) => i.required_on_create === 1), [feeItemsQ.data]);
  const feeProvidersQ = useQuery({ queryKey: ["fees", "providers", "active"], queryFn: () => api.feeProviderList({ enabled: 1 }), enabled: open && requiredFeeItems.length > 0 });
  const feeProviders = feeProvidersQ.data ?? [];
  const [feeChoices, setFeeChoices] = useState<Record<string, string>>({});
  const editFeeDocQ = useQuery({
    queryKey: ["fees", "doc", "outbound", editing?.id],
    queryFn: () => api.feeDocGet({ doc_kind: "outbound", doc_id: editing!.id }),
    enabled: open && editing != null && requiredFeeItems.length > 0,
  });
  useEffect(() => {
    if (!open) { setFeeChoices({}); return; }
    setFeeChoices({});
  }, [open, editing]);
  useEffect(() => {
    if (!open || !editFeeDocQ.data) return;
    const m: Record<string, string> = {};
    for (const iv of editFeeDocQ.data.items) {
      if (!requiredFeeItems.some((it) => it.id === iv.item.id)) continue;
      const r = iv.record;
      if (!r) continue;
      m[String(iv.item.id)] = r.is_exempt === 1 ? "__exempt__" : r.provider_id != null ? String(r.provider_id) : "";
    }
    setFeeChoices(m);
  }, [open, editFeeDocQ.data, requiredFeeItems]);

  const isSale = d.kind === "sale";
  const pieceMode = d.sale_mode === "piece";
  const bag = bagTypes.find((b) => String(b.id) === d.bag_type_id) ?? null;
  const unit = bag ? "袋" : "件";
  const bagOptions = useMemo(
    () =>
      bagTypes
        .filter((b) => b.is_active === 1 || String(b.id) === d.bag_type_id)
        .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
    [bagTypes, d.bag_type_id],
  );
  const whId = Number(d.warehouse_id) || null;
  const varId = Number(d.variety_id) || null;
  const nums = outboundNumbers(d);
  const { net01 } = nums;
  const goods = outboundGoodsFen(d);

  /**
   * 本单是否已过地磅（0029）。判据是**毛/皮任一非空**，不是 `weight_source === 'scale'`：
   * 手录那一捕也会留下毛/皮（来源标 manual），那时候这一格同样不该再让人手改——
   * 轨迹里已经有一行秤/人的读数了对着它，手改就等于凭空多出第三份数字。
   */
  const weighed = outboundWeighed(editing);
  const scaleGross = editing?.gross_weight_01kg == null ? "—" : weight(editing.gross_weight_01kg);
  const scaleTare = editing?.tare_weight_01kg == null ? "—" : weight(editing.tare_weight_01kg);

  /** 参考数：该仓房该商品的账面结存。查不到就整行不显示，不拿 0 唬人。 */
  const balanceQ = useQuery({
    queryKey: ["stock-balance"],
    queryFn: () => api.stockBalance(),
    enabled: open && whId != null && varId != null,
  });
  const cell = useMemo(() => {
    if (whId == null || varId == null) return null;
    const rows = balanceQ.data ?? [];
    return rows.find((b) => b.warehouse_id === whId && b.variety_id === varId) ?? null;
  }, [balanceQ.data, whId, varId]);

  const save = useMutation({
    mutationFn: () => api.saveOutbound(outboundSaveInput(d, editing?.order_no ?? null, actorId(), feeChoices)),
    onSuccess: (row) => {
      toast.success(`${editing ? "已修改" : "已制单"} ${row.order_no}`);
      qc.invalidateQueries({ queryKey: ["outbound"] });
      onOpenChange(false);
    },
    // 服务端原因原样透传：Rust 回的都是"登记出库不计价，单价请留空"这种人话
    onError: (e: Error) => toast.error(e.message),
  });

  /**
   * 还差哪几项 = 后端 `validate_save` 的必填集（仓房、商品，销售出库再加领出方档案）。
   * 制单那颗按钮从前只是灰着不说明原因，现场只能一颗颗格子点过去试——把缺的项念出来，
   * 顺带在标签上标「必填」，与「货位（选填）」那两格同一套写法。
   */
  const missing = missingOutboundFields(d);
  const missingFee = requiredFeeItems.filter((it) => !feeChoices[String(it.id)]);
  const allMissing = [...missing, ...missingFee.map((it) => `${it.name}收款对象`)];
  const canSubmit = allMissing.length === 0 && !save.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{editing ? "修改" : "新建"}{OUTBOUND_KIND[d.kind].label}{editing && ` ${editing.order_no}`}</DialogTitle>
          <DialogDescription>
            {pieceMode
              ? bag
                ? `按袋出库（${bag.name}）：净重 = 袋数 × ${weight(bag.weight_01kg)}，不走地磅，库存照折算净重扣账${isSale ? "；可按袋或按公斤计价" : ""}。`
                : `按件出库：净重 = 件数 × 每件折算重量，不走地磅，库存照折算净重扣账${isSale ? "；可按件或按公斤计价" : ""}。`
              : weighed
                ? "本单重量已过地磅，这一格改不了。"
                : "净重可手填或到详情页过磅。完成单据时才扣库存，销售单同时计算应收货款。"}
            {/* §7.2：旧「登记出库」曾被人拿来补记作业损耗——把损耗引导到库存台账，防同笔重复扣减 */}
            {d.kind === "record"
              ? "烘干、筛选等作业损耗请走「库存台账 → 损耗管理」统一登记，不要用出库单重复扣库存。"
              : null}
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-3">
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            单据类型
            <Choose
              aria-label="单据类型"
              value={d.kind}
              onChange={(v) => {
                const kind = v as OutboundKind;
                // 切到登记出库就清掉单价（含按件/按袋价）：登记出库不计价，留价会被后端打回；袋数/单重照留（登记出库也能按袋）
                patch(kind === "record" ? { kind, price_yuan_kg: "", price_yuan_piece: "", piece_price_mode: "piece" } : { kind });
              }}
              options={(Object.keys(OUTBOUND_KIND) as OutboundKind[]).map((k) => ({
                value: k,
                label: OUTBOUND_KIND[k].label,
              }))}
            />
          </Label>
          {/* 计量方式（0066 按件，0067 按袋与登记出库）：称重，或 按件/按袋（数量 × 单重折净重） */}
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            计量方式
            <Choose
              aria-label="计量方式"
              value={d.sale_mode}
              onChange={(v) => {
                const mode = v as OutboundSaleMode;
                // 换档清掉另一档的格子：提交前 saveInput 会各自置空，这里只管屏幕别留残值
                patch(
                  mode === "piece"
                    ? { sale_mode: mode, price_yuan_kg: "", piece_price_mode: "piece" }
                    : { sale_mode: mode, bag_type_id: "", piece_count: "", piece_weight_kg: "", price_yuan_piece: "", piece_price_mode: "piece" },
                );
              }}
              options={(Object.keys(OUTBOUND_SALE_MODE) as OutboundSaleMode[]).map((m) => ({ value: m, label: OUTBOUND_SALE_MODE[m].label }))}
            />
          </Label>
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            业务日期
            <DatePicker value={d.business_date} onChange={(v) => patch({ business_date: v })} aria-label="业务日期" />
          </Label>

          {/* 领出方这格刻意不用 <Label> 包：框里要放「建档」那颗按钮，而 Label 会把落在自己
              身上的点击转给表单控件，按钮就成了第二颗"打开下拉"。写法与 QuickPartyDialog 的字段同形。 */}
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>{isSale ? "客户（必填）" : "领出方（可只填下方文字）"}</span>
            <div className="flex items-center gap-1.5">
              <Choose
                aria-label={d.kind === "sale" ? "客户" : "领出方"}
                className="w-auto min-w-0 flex-1"
                value={d.party_id}
                onChange={(v) => patch({ party_id: v })}
                options={[
                  {
                    value: "",
                    // 空表要说清是"还没加载"还是"真没有"，不然现场只当是卡住了
                    label: partiesQ.isPending
                      ? "档案加载中…"
                      : parties.length === 0
                        ? "暂无档案（点旁边「建档」现建一张）"
                        : isSale
                          ? "请选择"
                          : "不挂档案",
                  },
                  ...parties.map((p) => ({
                    value: String(p.id),
                    label: `${p.name}（${p.party_type === "farmer" || p.party_type === "large_grower" ? "个人" : PARTY_TYPE[p.party_type]}）`,
                  })),
                ]}
              />
              {/* 就地建档：新领出方不必先跑「农户单位」页建一张再回来搜（02 §F1.1 同一口径） */}
              <NewPartyButton subject={d.kind === "sale" ? "客户" : "领出方"} parties={parties} onPicked={(p) => patch({ party_id: String(p.id) })} />
            </div>
          </div>
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            {isSale ? "收货方" : "领用方 / 用途对象"}
            <Input
              value={d.counterparty_label}
              onChange={(e) => patch({ counterparty_label: e.target.value })}
              placeholder={isSale ? "选填，货款记在客户名下" : "如：饲养组、职工食堂"}
            />
          </Label>

          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            商品（必填）
            <Choose
              aria-label="商品"
              value={d.variety_id}
              onChange={(v) => {
                const picked = varieties.find((x) => String(x.id) === v);
                patch({ variety_id: v, ...saleProfilePatch(picked, bagTypes) });
              }}
              options={[
                { value: "", label: "请选择" },
                ...saleProducts(varieties, d.variety_id).map((v) => ({ value: String(v.id), label: v.name })),
              ]}
            />
          </Label>
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            等级
            <Choose
              aria-label="等级"
              value={d.grade}
              onChange={(v) => patch({ grade: v })}
              options={[{ value: "", label: "未定级" }, ...gradeOptions]}
            />
          </Label>

          {requiredFeeItems.map((item) => (
            <Label key={item.id} className="flex flex-col gap-1 text-xs text-muted-foreground">
              {item.name}·收款对象（必填）
              <Choose
                aria-label={`${item.name}收款对象`}
                value={feeChoices[String(item.id)] ?? ""}
                onChange={(v) => setFeeChoices((prev) => ({ ...prev, [String(item.id)]: v }))}
                options={[
                  { value: "", label: "请选择" },
                  ...feeProviders.map((p) => ({ value: String(p.id), label: `${p.code} ${p.name}` })),
                  ...(item.allow_exempt === 1 ? [{ value: "__exempt__", label: "免收（无费用）" }] : []),
                ]}
              />
            </Label>
          ))}

          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            出仓仓房（必填）
            <Choose
              aria-label="出仓仓房"
              value={d.warehouse_id}
              onChange={(v) => patch({ warehouse_id: v, slot_id: "" })}
              options={[
                { value: "", label: "请选择" },
                ...activeWh.map((w) => ({ value: String(w.id), label: `${w.code} ${w.name}` })),
              ]}
            />
          </Label>
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            货位（选填）
            <Choose
              aria-label="货位"
              value={d.slot_id}
              onChange={(v) => patch({ slot_id: v })}
              disabled={whId == null}
              options={[
                { value: "", label: whId == null ? "先选仓房" : "不指定" },
                ...slots.filter((s) => s.warehouse_id === whId && s.is_active === 1).map((s) => ({ value: String(s.id), label: s.label })),
              ]}
            />
          </Label>

          {pieceMode ? (
            <>
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                袋型（选填）
                <Choose
                  aria-label="袋型"
                  value={d.bag_type_id}
                  onChange={(v) => {
                    const picked = bagTypes.find((b) => String(b.id) === v);
                    patch({ bag_type_id: v, ...(picked ? { piece_weight_kg: String(picked.weight_01kg / 10) } : {}) });
                  }}
                  options={[
                    { value: "", label: "不选（自定义按件）" },
                    ...bagOptions.map((b) => ({ value: String(b.id), label: `${b.name}（${weight(b.weight_01kg)}/袋）` })),
                  ]}
                />
              </Label>
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                折算净重（kg）
                {/* 按件/按袋档不称重：净重 = 数量 × 单重，只读回显，改数去右边两格 */}
                <div className="flex h-8 items-center justify-between gap-2 border bg-muted/30 px-2" title={`按${unit}出库不走地磅：净重由 ${unit}数 × 每${unit}折算重量 折算，库存照此扣账`}>
                  <span className="tnum font-medium">{nums.net01 == null ? "—" : weight(nums.net01)}</span>
                  <span className="text-[11px] text-muted-foreground">{unit}数 × 每{unit}折算</span>
                </div>
              </Label>
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                {unit}数（必填）
                <Input inputMode="numeric" className="tnum" value={d.piece_count} onChange={(e) => patch({ piece_count: e.target.value })} placeholder={bag ? "如 20" : "如 120"} />
              </Label>
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                每{unit}重量（kg，必填）
                <Input
                  inputMode="decimal"
                  className="tnum"
                  disabled={!!bag}
                  value={d.piece_weight_kg}
                  onChange={(e) => patch({ piece_weight_kg: e.target.value })}
                  placeholder={bag ? weight(bag.weight_01kg) : "照包装标注或抽样称量，如 10"}
                />
                {bag ? <span className="text-[11px] text-muted-foreground">按袋型「{bag.name}」固定重量，要改请到「基础档案 › 袋型」</span> : null}
              </Label>
              {isSale ? (
                <>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    计价方式
                    <Choose
                      aria-label="按件按袋计价方式"
                      value={d.piece_price_mode}
                      onChange={(v) => {
                        const pm = v as "piece" | "weight";
                        patch(pm === "weight" ? { piece_price_mode: pm, price_yuan_piece: "" } : { piece_price_mode: pm, price_yuan_kg: "" });
                      }}
                      options={[
                        { value: "piece", label: `按${unit}计价（元/${unit}）` },
                        { value: "weight", label: "按公斤计价" },
                      ]}
                    />
                  </Label>
                  {d.piece_price_mode === "weight" ? (
                    <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                      单价（元/公斤，必填）
                      <Input inputMode="decimal" className="tnum" value={d.price_yuan_kg} onChange={(e) => patch({ price_yuan_kg: e.target.value })} placeholder="如 2.60" />
                    </Label>
                  ) : (
                    <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                      单价（元/{unit}，必填）
                      <Input inputMode="decimal" className="tnum" value={d.price_yuan_piece} onChange={(e) => patch({ price_yuan_piece: e.target.value })} placeholder={bag ? "如 125.00" : "如 30.00"} />
                    </Label>
                  )}
                </>
              ) : null}
            </>
          ) : (
            <>
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                出库净重（kg）
                {/*
                  **上过磅的单这一格不给手改**（0029，与 `outbound.rs::save` 那句拒绝同一条规矩）：
                  净重从此有了第二个写入口——捕获路径按 毛 − 皮 算它。两边都能写就是两份真相，
                  而且秤取那份会被静默洗成手填、来源还留着"地磅"，那是迎检查出来最难看的不一致。
                  这里不给输入框，只把这一单现在记着的数摊开（毛/皮/净 + 来源），并指回称重那块；
                  表单提交时照原值回传，改不了也就盖不掉。
                */}
                {weighed ? (
                  <div className="flex h-8 items-center justify-between gap-2 border bg-muted/30 px-2">
                    <span className="tnum font-medium">{net01 == null ? "—" : weight(net01)}</span>
                    <span className="tnum text-[11px] text-muted-foreground">
                      毛 {scaleGross} − 皮 {scaleTare}
                    </span>
                  </div>
                ) : (
                  <Input
                    inputMode="decimal"
                    className="tnum"
                    value={d.net_kg}
                    onChange={(e) => patch({ net_kg: e.target.value })}
                    placeholder={net01 == null ? "如 12500" : weight(net01)}
                  />
                )}
                {weighed && (
                  <span className="text-[11px] text-warning">
                    要改重量请保存后到详情页「地磅称重」重新捕获；仪表离线可手录。
                  </span>
                )}
              </Label>
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                单价（元/公斤）
                <Input
                  inputMode="decimal"
                  className="tnum"
                  disabled={!isSale}
                  value={d.price_yuan_kg}
                  onChange={(e) => patch({ price_yuan_kg: e.target.value })}
                  placeholder={isSale ? "如 2.60" : "登记出库不计价"}
                />
              </Label>
            </>
          )}

          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            车牌（选填）
            <Input value={d.vehicle_no} onChange={(e) => patch({ vehicle_no: e.target.value })} className="tnum" placeholder="如 豫PA1234" />
          </Label>
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            司机名（选填）
            <Input value={d.driver_name} onChange={(e) => patch({ driver_name: e.target.value })} placeholder="如 张师傅" />
          </Label>
          <div className="flex flex-col justify-end gap-1 text-xs">
            <span className="text-muted-foreground">货款试算</span>
            <span className="tnum text-base font-medium">{goods == null ? "—" : money(goods)}</span>
            <span className="text-muted-foreground">
              {cell ? (
                <>
                  账面结存 {ton(cell.balance_01kg)}
                  {cell.balance_01kg < (net01 ?? 0) ? <span className="ml-1 text-amber-600">（不够出，仍可提交）</span> : null}
                </>
              ) : (
                "选定仓房与商品后可看账面结存"
              )}
            </span>
          </div>

          <Label className="col-span-2 flex flex-col gap-1 text-xs text-muted-foreground">
            备注
            <Input value={d.remark} onChange={(e) => patch({ remark: e.target.value })} placeholder="合同、交货要求或用途说明等" />
          </Label>
        </div>

        <DialogFooter>
          {/* 灰按钮不解释自己，现场就只会反复点它：把还差哪几项直接写在按钮旁边 */}
          {allMissing.length > 0 && (
            <span className="mr-auto text-xs text-muted-foreground">还差：{allMissing.join("、")}</span>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={save.isPending}>
            取消
          </Button>
          <Button onClick={() => save.mutate()} disabled={!canSubmit}>
            {save.isPending ? "保存中…" : editing ? "保存修改" : "制单"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

