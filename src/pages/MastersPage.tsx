/**
 * 基础档案（05 §3 `/masters/$section`）。
 *
 * 四个分区共用一个页面壳，切片的导航在标题下方，链接可直接贴给同事。
 * 之所以不做成四个路由文件：它们的骨架（列表 + 抽屉表单 + 权限闸门）完全同构，
 * 分开四份只会让"改一处交互要改四个文件"。
 *
 * 「员工与岗位」「常用语/快捷选项」「站点参数」都不在这里：前者是账号与权限的档案，改动会直接
 * 影响谁能登录、谁可见什么；后两者是全站配置（一份话术字典、一批作业口径），一改就影响正在进行的
 * 过磅作业。三件都与操作审计、登录与权限属同一件事，因此挪到 `/system/*` 与它们并列。
 * 本页只剩下与业务作业直接相关的商品、仓房、价目——这些改的是数据内容，只影响磅单怎么打。
 *
 * 权限：档案写入一律要 `setting.write` 或 `price.edit`，
 * 页面上的表现是按钮 disabled + 旁边一句话说明当前岗位为什么不能改，
 * 而不是点了才报错——磅房没时间读弹窗（05 §6.1）。
 */
import { useMemo, useState, type ReactNode } from "react";
import { Link, Navigate } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LockIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { BagType, Bank, GrainVariety, PriceList, VarietyCategory, VarietyGrade, Warehouse } from "@/mock/types";
import type { Grade } from "@/lib/constants";
import { INDICATORS } from "@/lib/constants";
import { density, fromPercent, fromYuanPerKg, percent, price as fmtPrice, priceNumber, toYuanPerKg, todayISO, weight } from "@/lib/format";
import { useBagTypes, useBanks, useCategoryOptions, useGradesForVariety, useStaff, useVarieties, useVarietyCategories, useVarietyGrades, useVisibleFields, useWarehouses, usePrices } from "@/hooks/useLookups";
import { purchaseProducts } from "@/lib/product";
import { ALL, Choose } from "@/components/business/Choose";
import { actorId, useActor, useSession } from "@/store/session";
import { CreatableChoose } from "@/components/business/CreatableChoose";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { DecimalField, WeightField, PercentField } from "@/components/business/NumField";
import {
  CustomFieldBlock,
  fieldValuesOf,
  missingRequiredFields,
  submitFieldValues,
  type CustomFieldValues,
} from "@/components/business/CustomFieldControl";
import { PAGE_CARD, CallOut, EmptyState, InfoGrid, PageHeader, SectionBar } from "@/components/business/layout";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

/**
 * 分区清单与 key 的权威定义在 `@/components/layout/app-features`（全局检索「按功能找」共用），
 * 这里只重导出，让页面 tab 与检索命中永远是同一批。`options`/`settings` 是旧链接兼容段，
 * 不在可检索分区里，所以路由入口类型用并集 MastersSectionInput。
 */
import { MASTERS_TABS as SECTIONS, type MastersSectionInput as MastersSection } from "@/components/layout/app-features";
export type { MastersSection };

export function MastersPage({ section }: { section: MastersSection }) {
  if (section === "options") return <Navigate to="/system/$section" params={{ section: "options" }} replace />;
  if (section === "settings") return <Navigate to="/system/$section" params={{ section: "settings" }} replace />;
  // 卸货工人维护已迁到「卸货管理」页（和计费开关、单价同一工作流）；旧链接整跳，不停留在档案页
  if (section === "unloadWorkers" || section === "unloadRates") return <Navigate to="/unload" replace />;
  // 卸货单价属于启用后的计费基础资料：功能关闭时隐藏入口（设计稿 §2.1）
  const visibleSections = SECTIONS.filter((sec) => sec.key !== "unloadRates");
  const current = visibleSections.find((s) => s.key === section);
  // 分区名打错（比如 /masters/price 少了个 s）不能白屏，也不能页头说 A、正文演 B：
  // 直接重定向到真实分区，让地址栏、页头、正文三者一致
  if (!current) return <Navigate to="/masters/$section" params={{ section: SECTIONS[0].key }} replace />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="基础档案"
        description={`当前分区：${current.label}`}
        tabs={
          <Tabs value={section} className="gap-0">
            <TabsList className="mb-1 h-auto max-w-full flex-wrap justify-start">
              {visibleSections.map((s) => (
                <TabsTrigger
                  key={s.key}
                  value={s.key}
                  className="flex-none text-sm"
                  nativeButton={false}
                  render={<Link to="/masters/$section" params={{ section: s.key }} />}
                >
                  {s.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
      />
      <div className={PAGE_CARD}>
        {section === "varieties" && <VarietiesSection />}
        {section === "categories" && <VarietyCategoriesSection />}
        {section === "grades" && <VarietyGradesSection />}
        {section === "bagTypes" && <BagTypesSection />}
        {section === "banks" && <BanksSection />}
        {section === "warehouses" && <WarehousesSection />}
        {section === "prices" && <PricesSection />}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- 商品（兼容旧「商品」表） */

const PRODUCT_KIND_LABEL: Record<GrainVariety["kind"], string> = {
  raw: "原料",
  finished: "成品",
  byproduct: "副产品",
  goods: "一般商品",
};
const BASE_UNIT_LABEL: Record<GrainVariety["base_unit"], string> = {
  kg: "公斤（kg）",
  piece: "件",
  bag: "袋",
};

/** 商品的国标基准以 0.01% 存，表单里一律用「%」文本，提交时才换算 */
interface VarietyForm {
  id: number | null;
  code: string;
  name: string;
  category: string;
  kind: GrainVariety["kind"];
  baseUnit: GrainVariety["base_unit"];
  purchaseEnabled: boolean;
  saleEnabled: boolean;
  qcRequired: boolean;
  saleMode: GrainVariety["sale_mode"];
  defaultBagTypeId: string;
  pieceWeight01kg: number | null;
  moisture: string;
  impurity: string;
  unsound: string;
  bulkDensity: string;
  rejectMoisture: string;
  /** 默认扣包按哪种记法（issue #3）：固定公斤 or 净重比例。两列互斥，切档即清另一档 */
  packageMode: "kg" | "pct";
  package01kg: number | null;
  packagePct001: number | null;
  indicators: string[];
  sortOrder: string;
  active: boolean;
  /** 商品自定义字段（03 §9.31，`entity="grain_variety"`）的值：`field_id → 那格文本` */
  custom: CustomFieldValues;
}

function varietyForm(v?: GrainVariety): VarietyForm {
  // 空表单不再预填基准值：以前只是演示数据无所谓，现在点保存是真落库的，
  // 一套编出来的"国标限量"进了档案就会出现在化验提示和定级参考里。
  if (!v)
    return {
      id: null,
      code: "",
      name: "",
      category: "主粮",
      kind: "raw",
      baseUnit: "kg",
      purchaseEnabled: true,
      saleEnabled: true,
      qcRequired: true,
      saleMode: "weight",
      defaultBagTypeId: "",
      pieceWeight01kg: null,
      moisture: "",
      impurity: "",
      unsound: "",
      bulkDensity: "",
      rejectMoisture: "",
      packageMode: "kg",
      package01kg: 0,
      packagePct001: null,
      indicators: ["moisture", "impurity"],
      sortOrder: "",
      active: true,
      custom: {},
    };
  return {
    id: v.id,
    code: v.code,
    name: v.name,
    category: v.category,
    kind: v.kind ?? "raw",
    baseUnit: v.base_unit ?? "kg",
    purchaseEnabled: (v.purchase_enabled ?? 1) === 1,
    saleEnabled: (v.sale_enabled ?? 1) === 1,
    qcRequired: (v.qc_required ?? 1) === 1,
    saleMode: v.sale_mode ?? "weight",
    defaultBagTypeId: v.default_bag_type_id != null ? String(v.default_bag_type_id) : "",
    pieceWeight01kg: v.default_piece_weight_01kg ?? null,
    // NULL 回填成空串而不是 0：打开编辑框就该看得出"这项还没定"
    moisture: pctText(v.std_moisture_001pct),
    impurity: pctText(v.std_impurity_001pct),
    unsound: pctText(v.std_unsound_001pct),
    bulkDensity: v.std_bulk_density == null ? "" : String(v.std_bulk_density),
    rejectMoisture: pctText(v.reject_moisture_001pct),
    // 比例非空且 >0 就按比例档回填，判据与 `varietyPackageDeduct01kg` 折算时那一条同一句
    packageMode: (v.default_package_deduct_001pct ?? 0) > 0 ? "pct" : "kg",
    package01kg: v.default_package_deduct_01kg,
    packagePct001: v.default_package_deduct_001pct,
    indicators: v.enabled_indicators.slice(),
    sortOrder: String(v.sort_order),
    active: v.is_active === 1,
    // 已停用字段的旧值也铺进来：编辑别的项不该顺手抹掉看不见的格
    custom: fieldValuesOf(v.custom_fields ?? []),
  };
}

/** 0.01% 存、% 录：NULL ↔ 空串，两边都只在这一处换算 */
function pctText(v001pct: number | null): string {
  return v001pct == null ? "" : String(v001pct / 100);
}

/** 空串和 0 一律按"没填"落 NULL——0.00% 的水分基准不是国标，是占位符 */
function pctOrNull(text: string): number | null {
  return fromPercent(text) || null;
}

function VarietiesSection() {
  const { data: rows = [] } = useVarieties();
  const { data: bagTypes = [] } = useBagTypes();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [open, setOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<GrainVariety | null>(null);
  const [form, setForm] = useState<VarietyForm>(() => varietyForm());
  const patch = (p: Partial<VarietyForm>) => setForm((f) => ({ ...f, ...p }));

  // 类别候选 = 预置四项 + 现场商品里已经用过的写法（去重）。新写法不在这里造，由
  // `CreatableChoose` 把输入框里那串临时插到第一条，选中才落进 form.category。
  // 「类别」候选（§9.30）：分类字典里启用的名字 + 现场商品已用过的写法（去重）。
  // 字典在「商品分类」分区维护；这里仍可 CreatableChoose 现场造值（造出的新类别可再去字典补排序）。
  const { names: categoryNames } = useCategoryOptions();
  const categories = useMemo(
    () => [...new Set([...categoryNames, ...rows.map((r) => r.category.trim()).filter((c) => c !== "")])],
    [categoryNames, rows],
  );

  /**
   * 商品的自定义字段（03 §9.31，`entity="grain_variety"`）。范围取当前编辑那一行的**商品分类**：
   * 与农户那边「身份」同一维，只是这一维的界面暂时不暴露、新建一律落空数组 = 不限。
   */
  const { fields: varietyFields } = useVisibleFields("grain_variety", form.category.trim() || null);
  const missingVariety = missingRequiredFields(varietyFields, form.custom);

  const save = useMutation({
    mutationFn: () =>
      api.saveVariety({
        id: form.id ?? undefined,
        operator_id: actorId(),
        code: form.code.trim().toUpperCase(),
        name: form.name.trim(),
        category: form.category.trim(),
        std_moisture_001pct: pctOrNull(form.moisture),
        std_impurity_001pct: pctOrNull(form.impurity),
        std_unsound_001pct: pctOrNull(form.unsound),
        std_bulk_density: Number(form.bulkDensity) || null,
        reject_moisture_001pct: pctOrNull(form.rejectMoisture),
        // 两档互斥：切到哪一档，另一档就落回"没用"（0 / NULL）。留着旧值等于在库里埋一笔暗账——
        // 界面按公斤那一档显示，折算却按还非空的比例那一档走（`varietyPackageDeduct01kg` 比例优先）。
        default_package_deduct_01kg: form.packageMode === "kg" ? (form.package01kg ?? 0) : 0,
        default_package_deduct_001pct: form.packageMode === "pct" ? (form.packagePct001 ?? null) : null,
        enabled_indicators: form.indicators,
        sort_order: Number(form.sortOrder) || rows.length + 1,
        is_active: form.active ? 1 : 0,
        kind: form.kind,
        base_unit: form.baseUnit,
        purchase_enabled: form.purchaseEnabled ? 1 : 0,
        sale_enabled: form.saleEnabled ? 1 : 0,
        qc_required: form.qcRequired ? 1 : 0,
        sale_mode: form.saleMode,
        default_bag_type_id: form.defaultBagTypeId ? Number(form.defaultBagTypeId) : null,
        default_piece_weight_01kg: form.pieceWeight01kg,
        custom_values: submitFieldValues(varietyFields, form.custom),
      }),
    onSuccess: (v) => {
      toast.success(`商品「${v.name}」已保存`);
      setOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["varieties"] });
      void queryClient.invalidateQueries({ queryKey: ["audits"] });
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deleteVariety({ id, operator_id: actorId() }),
    onSuccess: (v) => {
      toast.success(`已删除商品「${v.name}」`);
      setPendingDelete(null);
      void queryClient.invalidateQueries({ queryKey: ["varieties"] });
      void queryClient.invalidateQueries({ queryKey: ["audits"] });
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const columns: Column<GrainVariety>[] = [
    { key: "code", header: "编码", cell: (v) => <span className="tnum font-medium">{v.code}</span>, sortValue: (v) => v.code },
    {
      key: "name",
      header: "名称",
      cell: (v) => (
        <span className="flex items-center gap-1.5">
          <span>{v.name}</span>
          {v.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
      ),
      sortValue: (v) => v.name,
    },
    { key: "category", header: "类别", cell: (v) => v.category },
    { key: "kind", header: "类型", cell: (v) => PRODUCT_KIND_LABEL[v.kind ?? "goods"] ?? v.kind },
    {
      key: "roles",
      header: "进销",
      cell: (v) => (
        <span className="text-xs">
          {[v.purchase_enabled !== 0 ? "进货" : null, v.sale_enabled !== 0 ? "销售" : null].filter(Boolean).join(" / ") || "—"}
        </span>
      ),
    },
    { key: "unit", header: "单位", cell: (v) => BASE_UNIT_LABEL[v.base_unit ?? "kg"] ?? v.base_unit },
    { key: "m", header: "水分基准", align: "right", cell: (v) => <span className="tnum">{percent(v.std_moisture_001pct)}</span> },
    { key: "i", header: "杂质基准", align: "right", cell: (v) => <span className="tnum">{percent(v.std_impurity_001pct)}</span> },
    { key: "u", header: "不完善粒", align: "right", cell: (v) => <span className="tnum">{percent(v.std_unsound_001pct)}</span> },
    { key: "d", header: "容重基准", align: "right", cell: (v) => <span className="tnum">{density(v.std_bulk_density)}</span> },
    { key: "r", header: "拒收水分", align: "right", cell: (v) => <span className="tnum text-destructive">{percent(v.reject_moisture_001pct)}</span> },
    {
      key: "pk",
      header: "默认扣包",
      align: "right",
      // 档案里配的是哪一档就显示哪一档：显示成折算前的公斤数会让人以为这车只扣这么多
      cell: (v) => (
        <span className="tnum">
          {(v.default_package_deduct_001pct ?? 0) > 0 ? percent(v.default_package_deduct_001pct) : weight(v.default_package_deduct_01kg)}
        </span>
      ),
    },
    {
      key: "ind",
      header: "检测项目",
      cell: (v) => <span className="text-xs text-muted-foreground">{v.enabled_indicators.map((c) => INDICATORS[c]?.name ?? c).join("、")}</span>,
    },
    { key: "sort", header: "排序", align: "right", cell: (v) => <span className="tnum">{v.sort_order}</span>, sortValue: (v) => v.sort_order },
    {
      key: "op",
      header: "操作",
      cell: (v) => (
        <span className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setForm(varietyForm(v));
              setOpen(true);
            }}
          >
            编辑
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setPendingDelete(v);
            }}
          >
            <Trash2Icon /> 删除
          </Button>
        </span>
      ),
    },
  ];

  // 校验错误按字段归位：红框+红字直接标在出错的表单项上（不再在弹窗底部聚合成清单）
  const nameErr = !form.name.trim() ? "名称必填" : "";
  const roleErr = !form.purchaseEnabled && !form.saleEnabled ? "至少选择参与进货或参与销售之一" : "";
  const indicatorsErr = form.purchaseEnabled && form.qcRequired && form.indicators.length === 0 ? "至少勾选一个检测项" : "";
  // 必填自定义字段就地拦（与农户表单同一条）：后端 `apply_custom_field_values` 同样会拒，
  // 但让站长点了保存才吃一条红字错误，等于把校验做成了往返。
  const customErr = missingVariety.length > 0 ? `必填：${missingVariety.map((f) => f.label).join("、")}` : "";
  const hasErr = !!(nameErr || roleErr || indicatorsErr || customErr);
  const bagOptions = bagTypes
    .filter((b) => b.is_active === 1 || String(b.id) === form.defaultBagTypeId)
    .map((b) => ({ value: String(b.id), label: b.name }));

  return (
    <div className="flex flex-col gap-3">
      <SectionBar
        note="基准值只用于化验超标提示与定级参考，不参与自动扣量。"
        action={
          <Button
            size="sm"
            disabled={!editable}
            onClick={() => {
              setForm(varietyForm());
              setOpen(true);
            }}
          >
            {editable ? <PlusIcon /> : <LockIcon />}
            新增商品
          </Button>
        }
      />
      <DataTable columns={columns} rows={rows} rowKey={(v) => v.id} empty={<EmptyState title="还没有商品" description="先建商品才能制单。" />} />

      <Dialog open={open} onOpenChange={setOpen}>
        {/* 商品表单同样挂站长自定义字段，字段多时会被顶出屏幕（与 PartyFormDialog 同一修复口径） */}
        <DialogContent className="max-h-[90vh] max-w-[640px] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-sm">{form.id == null ? "新增商品" : `编辑商品 ${form.name}`}</DialogTitle>
            <DialogDescription className="text-xs">
              停用只挡住新单，不影响历史磅单。基准留空表示尚未核定。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="商品名称 *" error={nameErr || undefined}>
              <Input value={form.name} onChange={(e) => patch({ name: e.target.value })} aria-invalid={nameErr ? true : undefined} className="text-sm" />
            </Field>
            <Field label="商品编码（选填）">
              <Input value={form.code} onChange={(e) => patch({ code: e.target.value })} placeholder="留空自动生成" className="tnum text-sm" />
            </Field>
            <Field label="类别">
              <CreatableChoose
                value={form.category}
                onChange={(c) => patch({ category: c })}
                options={categories}
                placeholder="主粮／杂粮／油料"
                aria-label="商品类别"
              />
            </Field>
            <Field label="商品类型">
              <Choose
                aria-label="商品类型"
                value={form.kind}
                onChange={(v) => patch({ kind: v as GrainVariety["kind"] })}
                options={(Object.keys(PRODUCT_KIND_LABEL) as GrainVariety["kind"][]).map((k) => ({ value: k, label: PRODUCT_KIND_LABEL[k] }))}
              />
            </Field>
            <Field label="基本单位">
              <Choose
                aria-label="基本单位"
                value={form.baseUnit}
                onChange={(v) => patch({ baseUnit: v as GrainVariety["base_unit"] })}
                options={(Object.keys(BASE_UNIT_LABEL) as GrainVariety["base_unit"][]).map((k) => ({ value: k, label: BASE_UNIT_LABEL[k] }))}
              />
            </Field>
            <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} />
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-md border bg-muted/20 px-3 py-2 sm:col-span-2">
              <Label className="flex items-center gap-1.5 text-xs">
                <Switch checked={form.purchaseEnabled} onCheckedChange={(v) => patch({ purchaseEnabled: v === true })} aria-label="参与进货" />
                参与进货（收购/采购）
              </Label>
              <Label className="flex items-center gap-1.5 text-xs">
                <Switch checked={form.saleEnabled} onCheckedChange={(v) => patch({ saleEnabled: v === true })} aria-label="参与销售" />
                参与销售（出库）
              </Label>
              <span className="text-xs text-muted-foreground">按商品实际业务开启：只进货、只销售或两者都参与</span>
            </div>
            {roleErr && <span className="text-xs text-destructive sm:col-span-2">{roleErr}</span>}
            {form.purchaseEnabled && (
              <>
                <div className="border-t pt-2 text-xs font-medium text-muted-foreground sm:col-span-2">进货属性（质检 / 扣量 / 默认扣包）</div>
                <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                  <Switch checked={form.qcRequired} onCheckedChange={(v) => patch({ qcRequired: v === true })} aria-label="要求质检" />
                  要求质检（非粮商品可关闭；关闭后检测项目可为空）
                </Label>
            <DecimalField label="水分基准（%）" decimal value={form.moisture} onChange={(v) => patch({ moisture: v })} />
            <DecimalField label="拒收水分（%）" decimal value={form.rejectMoisture} onChange={(v) => patch({ rejectMoisture: v })} />
            <DecimalField label="杂质基准（%）" decimal value={form.impurity} onChange={(v) => patch({ impurity: v })} />
            <DecimalField label="不完善粒（%）" decimal value={form.unsound} onChange={(v) => patch({ unsound: v })} />
            <DecimalField label="容重基准（g/L）" value={form.bulkDensity} onChange={(v) => patch({ bulkDensity: v })} />
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">默认扣包</span>
                <Choose
                  size="sm"
                  aria-label="默认扣包记法"
                  className="w-24"
                  value={form.packageMode}
                  onChange={(m) => patch({ packageMode: m })}
                  options={[
                    { value: "kg", label: "按公斤" },
                    { value: "pct", label: "按比例" },
                  ]}
                />
              </div>
              {form.packageMode === "kg" ? (
                <WeightField label="" value01kg={form.package01kg} onChange={(v) => patch({ package01kg: v })} hint="每车固定皮扣" />
              ) : (
                <PercentField label="" value001pct={form.packagePct001} onChange={(v) => patch({ packagePct001: v })} hint="净重 × 比例" />
              )}
            </div>
            <div className="flex flex-col gap-1.5 sm:col-span-2">
              <span className="text-xs text-muted-foreground">检测项目（决定化验面板显示哪些指标）</span>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                {Object.values(INDICATORS).map((m) => (
                  <Label key={m.code} className="flex items-center gap-1.5 text-xs">
                    <Checkbox
                      checked={form.indicators.includes(m.code)}
                      aria-label={m.name}
                      aria-invalid={indicatorsErr ? true : undefined}
                      onCheckedChange={(c) =>
                        patch({
                          indicators:
                            c === true ? [...form.indicators, m.code] : form.indicators.filter((x) => x !== m.code),
                        })
                      }
                    />
                    {m.name}
                  </Label>
                ))}
              </div>
              {indicatorsErr && <span className="text-xs text-destructive">{indicatorsErr}</span>}
            </div>
              </>
            )}
            {form.saleEnabled && (
              <>
                <div className="border-t pt-2 text-xs font-medium text-muted-foreground sm:col-span-2">销售属性（计量方式 / 默认包装）</div>
                <Field label="销售计量方式">
                  <Choose
                    aria-label="销售计量方式"
                    value={form.saleMode}
                    onChange={(v) => patch({ saleMode: v as GrainVariety["sale_mode"] })}
                    options={[{ value: "weight", label: "按重量" }, { value: "piece", label: "按件 / 按袋" }]}
                  />
                </Field>
                {form.saleMode === "piece" && (
                  <>
                    <Field label="默认袋型（选填）">
                      <Choose
                        aria-label="默认袋型"
                        value={form.defaultBagTypeId || "none"}
                        onChange={(v) => patch({ defaultBagTypeId: v === "none" ? "" : v })}
                        options={[{ value: "none", label: "不指定" }, ...bagOptions]}
                      />
                    </Field>
                    <div className="flex flex-col gap-1">
                      <span className="text-xs text-muted-foreground">默认单件 / 单袋重量（选填）</span>
                      <WeightField label="" value01kg={form.pieceWeight01kg} onChange={(v) => patch({ pieceWeight01kg: v })} hint="出库选择该商品时带出" />
                    </div>
                  </>
                )}
              </>
            )}
          {/* 站长自建的商品字段，控件与农户表单共用一份（03 §9.31） */}
          <CustomFieldBlock fields={varietyFields} values={form.custom} onChange={(custom) => patch({ custom })} />
          {customErr && <span className="text-xs text-destructive sm:col-span-2">{customErr}</span>}
          <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
              <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用商品" />
              启用（停用后不可再用此商品制单）
            </Label>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button disabled={hasErr || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={pendingDelete !== null}
        onOpenChange={(v) => {
          if (!v) setPendingDelete(null);
        }}
      >
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除商品</DialogTitle>
            <DialogDescription className="text-xs">
              将彻底移除
              {pendingDelete ? <span className="font-medium"> {pendingDelete.name} · {pendingDelete.code}</span> : null}
              。已被价目表或历史磅单引用过的商品不可删除，只能「停用」。此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={del.isPending}
              onClick={() => pendingDelete && del.mutate(pendingDelete.id)}
            >
              {del.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ---------------------------------------------------------------- 仓房 */

/** 与 Rust 侧 `WarehouseKind::VALUES`（domain/enums.rs §9.9）逐字一致 */
const WAREHOUSE_KINDS = [
  { value: "house", label: "库房" },
  { value: "barn", label: "仓棚" },
  { value: "shed", label: "简易罩棚" },
  { value: "silo", label: "立筒仓" },
];

/** 读回来的类型可能为空（建仓房时没填）或不在值域内（将来扩了枚举），都不能崩 */
function kindLabel(kind: string | null): string {
  if (kind == null) return "—";
  return WAREHOUSE_KINDS.find((k) => k.value === kind)?.label ?? kind;
}

interface WarehouseForm {
  id: number | null;
  code: string;
  name: string;
  kind: string;
  capacity: string;
  active: boolean;
}

interface SlotForm {
  id: number | null;
  warehouse_id: number;
  warehouseName: string;
  code: string;
  label: string;
  active: boolean;
}

function WarehousesSection() {
  const { data: rows = [] } = useWarehouses();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<WarehouseForm | null>(null);
  const [slotOpen, setSlotOpen] = useState(false);
  const [slotForm, setSlotForm] = useState<SlotForm | null>(null);
  // 删除确认待办：仓房整行、货位从编辑弹窗里发起，各带一个确认框
  const [pendingDeleteW, setPendingDeleteW] = useState<Warehouse | null>(null);
  const [pendingDeleteSlot, setPendingDeleteSlot] = useState<{
    id: number;
    label: string;
    code: string;
    warehouseName: string;
  } | null>(null);

  /** 仓房/货位两张表被工作台的去向下拉、库存占用一起读，保存后要一并失效 */
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["warehouses"] });
    void queryClient.invalidateQueries({ queryKey: ["slots"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  const saveWarehouse = useMutation({
    mutationFn: () =>
      api.saveWarehouse({
        id: form?.id ?? undefined,
        operator_id: actorId(),
        code: (form?.code ?? "").trim().toUpperCase(),
        name: (form?.name ?? "").trim(),
        kind: form?.kind ?? "house",
        // 空着是"容量尚未核定"（NULL），填 0 是一句"这处不许存粮"，两者不能混
        capacity_ton: Number(form?.capacity) || null,
        is_active: form?.active ? 1 : 0,
      }),
    onSuccess: (w) => {
      toast.success(`仓房「${w.name}」已保存`);
      setOpen(false);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const saveSlot = useMutation({
    mutationFn: () =>
      api.saveSlot({
        id: slotForm?.id ?? undefined,
        operator_id: actorId(),
        warehouse_id: slotForm?.warehouse_id ?? 0,
        code: (slotForm?.code ?? "").trim().toUpperCase(),
        label: (slotForm?.label ?? "").trim(),
        is_active: slotForm?.active ? 1 : 0,
      }),
    onSuccess: (s) => {
      toast.success(`货位「${s.label || s.code}」已保存`);
      setSlotOpen(false);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const delW = useMutation({
    mutationFn: (id: number) => api.deleteWarehouse({ id, operator_id: actorId() }),
    onSuccess: (w) => {
      toast.success(`已删除仓房「${w.name}」`);
      setPendingDeleteW(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const delSlot = useMutation({
    mutationFn: (id: number) => api.deleteSlot({ id, operator_id: actorId() }),
    onSuccess: (s) => {
      toast.success(`已删除货位「${s.label || s.code}」`);
      setPendingDeleteSlot(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const columns: Column<Warehouse>[] = [
    { key: "code", header: "编码", cell: (w) => <span className="tnum font-medium">{w.code}</span>, sortValue: (w) => w.code },
    {
      key: "name",
      header: "名称",
      cell: (w) => (
        <span className="flex items-center gap-1.5">
          {w.name}
          {w.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
      ),
      sortValue: (w) => w.name,
    },
    { key: "kind", header: "类型", cell: (w) => kindLabel(w.kind) },
    {
      key: "cap",
      header: "容量",
      align: "right",
      cell: (w) => <span className="tnum">{w.capacity_ton == null ? "—" : `${w.capacity_ton} 吨`}</span>,
      sortValue: (w) => w.capacity_ton ?? 0,
    },
    { key: "slots", header: "货位数", align: "right", cell: (w) => <span className="tnum">{w.slots.length}</span> },
    {
      key: "slotList",
      header: "货位",
      cell: (w) =>
        w.slots.length === 0 ? (
          <span className="text-xs text-muted-foreground">尚无货位</span>
        ) : (
          <span className="flex flex-wrap items-center gap-1">
            {w.slots.map((s) => (
              <Button
                key={s.id}
                type="button"
                variant="outline"
                size="xs"
                disabled={!editable}
                title={editable ? "点击改名、停用或删除" : undefined}
                className={
                  s.is_active === 1
                    ? "h-auto rounded-none bg-muted/40 px-1.5 py-0.5 text-xs hover:bg-muted"
                    : "h-auto rounded-none border-dashed px-1.5 py-0.5 text-xs text-muted-foreground line-through"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  setSlotForm({
                    id: s.id,
                    warehouse_id: w.id,
                    warehouseName: w.name,
                    code: s.code,
                    label: s.label,
                    active: s.is_active === 1,
                  });
                  setSlotOpen(true);
                }}
              >
                {s.label || s.code}
              </Button>
            ))}
          </span>
        ),
    },
    {
      key: "op",
      header: "操作",
      cell: (w) => (
        <span className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setForm({
                id: w.id,
                code: w.code,
                name: w.name,
                kind: w.kind ?? "house",
                capacity: w.capacity_ton == null ? "" : String(w.capacity_ton),
                active: w.is_active === 1,
              });
              setOpen(true);
            }}
          >
            编辑
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setSlotForm({ id: null, warehouse_id: w.id, warehouseName: w.name, code: "", label: "", active: true });
              setSlotOpen(true);
            }}
          >
            加货位
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setPendingDeleteW(w);
            }}
          >
            <Trash2Icon /> 删除
          </Button>
        </span>
      ),
    },
  ];

  // 校验错误直接标在出错字段上，不在弹窗底部聚合
  const whNameErr = form && !form.name.trim() ? "名称必填" : "";

  return (
    <div className="flex flex-col gap-3">
      <SectionBar
        note="磅单「入仓去向」从这里取候选，不登记照样能制单。停用只挡住新单。"
        action={
          <Button
            size="sm"
            disabled={!editable}
            onClick={() => {
              setForm({ id: null, code: "", name: "", kind: "house", capacity: "", active: true });
              setOpen(true);
            }}
          >
            {editable ? <PlusIcon /> : <LockIcon />}
            新增仓房
          </Button>
        }
      />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能新增或修改仓房与货位。
        </CallOut>
      )}
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(w) => w.id}
        empty={
          <EmptyState
            title="还没有仓房档案"
            description={editable ? "点右上「新增仓房」建第一处，再给它加货位。" : "请以站长身份登录后维护仓房与货位。"}
          />
        }
      />
      <InfoGrid
        cols={4}
        items={[
          { label: "仓房总数", value: String(rows.length) },
          { label: "启用", value: String(rows.filter((w) => w.is_active === 1).length) },
          { label: "货位总数", value: String(rows.reduce((n, w) => n + w.slots.length, 0)) },
          { label: "核定总容量", value: `${rows.reduce((n, w) => n + (w.capacity_ton ?? 0), 0)} 吨` },
        ]}
      />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-[480px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form?.id == null ? "新增仓房" : `编辑仓房 ${form?.name}`}</DialogTitle>
            <DialogDescription className="text-xs">容量留空表示尚未核定；容量 0 表示该处不允许存粮。</DialogDescription>
          </DialogHeader>
          {form && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="仓房名称 *" error={whNameErr || undefined}>
                <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-invalid={whNameErr ? true : undefined} className="text-sm" />
              </Field>
              <Field label="仓房编码（选填）">
                <Input
                  value={form.code}
                  onChange={(e) => setForm({ ...form, code: e.target.value })}
                  placeholder="留空自动生成"
                  className="tnum text-sm"
                />
              </Field>
              <Field label="类型">
                <Choose
                  aria-label="仓房类型"
                  value={form.kind}
                  onChange={(v) => setForm({ ...form, kind: v })}
                  options={WAREHOUSE_KINDS}
                />
              </Field>
              <DecimalField label="核定容量（吨）" decimal maxLength={10} value={form.capacity} onChange={(v) => setForm({ ...form, capacity: v })} placeholder="留空＝尚未核定" />
              <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                <Switch checked={form.active} onCheckedChange={(v) => setForm({ ...form, active: v === true })} aria-label="启用仓房" />
                启用（停用后不可再作为新单去向）
              </Label>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button disabled={!!whNameErr || saveWarehouse.isPending} onClick={() => saveWarehouse.mutate()}>
              {saveWarehouse.isPending ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={slotOpen} onOpenChange={setSlotOpen}>
        <DialogContent className="max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="text-sm">
              {slotForm?.id == null ? `新增货位 · ${slotForm?.warehouseName}` : `编辑货位 ${slotForm?.code}`}
            </DialogTitle>
            <DialogDescription className="text-xs">
              货位编码在同一仓房内唯一，留空自动生成；简称用于磅单显示，留空则用编码。
            </DialogDescription>
          </DialogHeader>
          {slotForm && (
            <div className="grid gap-3">
              <Field label="所属仓房">
                <Input value={slotForm.warehouseName} readOnly className="text-sm" />
              </Field>
              <Field label="货位简称">
                <Input
                  value={slotForm.label}
                  onChange={(e) => setSlotForm({ ...slotForm, label: e.target.value })}
                  placeholder="如 1号仓东列"
                  className="text-sm"
                />
              </Field>
              <Field label="货位编码（选填）">
                <Input
                  value={slotForm.code}
                  onChange={(e) => setSlotForm({ ...slotForm, code: e.target.value })}
                  placeholder="留空自动生成"
                  className="tnum text-sm"
                />
              </Field>
              <Label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={slotForm.active}
                  onCheckedChange={(v) => setSlotForm({ ...slotForm, active: v === true })}
                  aria-label="启用货位"
                />
                启用
              </Label>
            </div>
          )}
          <DialogFooter>
            {slotForm?.id != null && (
              <Button
                variant="destructive"
                className="mr-auto"
                disabled={!editable}
                onClick={() => {
                  setPendingDeleteSlot({
                    id: slotForm.id as number,
                    label: slotForm.label,
                    code: slotForm.code,
                    warehouseName: slotForm.warehouseName,
                  });
                  setSlotOpen(false);
                }}
              >
                <Trash2Icon /> 删除货位
              </Button>
            )}
            <Button variant="ghost" onClick={() => setSlotOpen(false)}>
              取消
            </Button>
            <Button disabled={saveSlot.isPending} onClick={() => saveSlot.mutate()}>
              {saveSlot.isPending ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={pendingDeleteW !== null}
        onOpenChange={(v) => {
          if (!v) setPendingDeleteW(null);
        }}
      >
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除仓房</DialogTitle>
            <DialogDescription className="text-xs">
              将移除
              {pendingDeleteW ? <span className="font-medium"> {pendingDeleteW.name} · {pendingDeleteW.code}</span> : null}
              及其名下货位。已被磅单、出入库流水或「常用去向」引用过的仓房不可删除，只能「停用」。此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDeleteW(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={delW.isPending}
              onClick={() => pendingDeleteW && delW.mutate(pendingDeleteW.id)}
            >
              {delW.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={pendingDeleteSlot !== null}
        onOpenChange={(v) => {
          if (!v) setPendingDeleteSlot(null);
        }}
      >
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除货位</DialogTitle>
            <DialogDescription className="text-xs">
              将移除货位
              {pendingDeleteSlot ? (
                <span className="font-medium">
                  {" "}
                  {pendingDeleteSlot.label || pendingDeleteSlot.code} · {pendingDeleteSlot.warehouseName}
                </span>
              ) : null}
              。已被磅单或出入库流水引用过的货位不可删除，只能「停用」。此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDeleteSlot(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={delSlot.isPending}
              onClick={() => pendingDeleteSlot && delSlot.mutate(pendingDeleteSlot.id)}
            >
              {delSlot.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ---------------------------------------------------------------- 价目 */

interface PriceForm {
  id: number | null;
  varietyId: string;
  grade: Grade;
  yuanPerKg: string;
  from: string;
  to: string;
  remark: string;
}

function PricesSection() {
  const { data: rows = [] } = usePrices();
  const { data: varieties = [] } = useVarieties();
  const { data: staff = [] } = useStaff();
  const queryClient = useQueryClient();
  const actor = useActor();
  const can = useSession((s) => s.can);
  const editable = can("price.edit");
  // 用 todayISO 而不是 toISOString().slice(0,10)：后者在 UTC+8 的早上八点前会返回昨天，“当前生效”就判错了
  const today = todayISO();

  /** 价目只存 user_account.id（§9.10）。查不到名字说明账号已删，退回显示 id */
  const staffName = (id: number | null) => (id == null ? "—" : staff.find((u) => u.id === id)?.display_name ?? `#${id}`);

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<PriceForm>(() => emptyPrice());
  const patch = (p: Partial<PriceForm>) => setForm((f) => ({ ...f, ...p }));
  // 价目等级下拉按所选商品的等级字典取数（§9.29）
  const { options: gradeOptions } = useGradesForVariety(Number(form.varietyId) || null);

  function emptyPrice(): PriceForm {
    return {
      id: null,
      varietyId: "",
      grade: "",
      yuanPerKg: "",
      from: today,
      to: `${today.slice(0, 4)}-12-31`,
      remark: "",
    };
  }

  const save = useMutation({
    mutationFn: () =>
      api.savePrice({
        id: form.id ?? undefined,
        operator_id: actorId(),
        variety_id: Number(form.varietyId),
        grade: form.grade,
        price_fen_per_ton: fromYuanPerKg(form.yuanPerKg),
        effective_from: form.from,
        effective_to: form.to,
        basis: "",
        remark: form.remark.trim() || null,
      }),
    onSuccess: (p) => {
      const v = varieties.find((x) => x.id === p.variety_id);
      toast.success(`已发布新价目：${v?.name ?? `#${p.variety_id}`} ${p.grade} ${fmtPrice(p.price_fen_per_ton)}`);
      setOpen(false);
      setForm(emptyPrice());
      void queryClient.invalidateQueries({ queryKey: ["prices"] });
      void queryClient.invalidateQueries({ queryKey: ["audits"] });
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  // 校验错误按字段归位，红框+红字直接标在商品/单价/有效期上
  const varietyErr = !form.varietyId ? "请选择商品" : "";
  const priceErr = !(Number(form.yuanPerKg) > 0) ? "单价必须是大于 0 的元/公斤" : "";
  const dateErr = form.from > form.to ? "生效起始日不能晚于截止日" : "";
  const hasErr = !!(varietyErr || priceErr || dateErr);

  const columns: Column<PriceList>[] = [
    {
      key: "variety",
      header: "商品",
      cell: (p) => varieties.find((v) => v.id === p.variety_id)?.name ?? `#${p.variety_id}`,
      sortValue: (p) => String(p.variety_id),
    },
    { key: "grade", header: "等级", cell: (p) => p.grade, sortValue: (p) => p.grade },
    {
      key: "price",
      header: "单价（元/公斤）",
      align: "right",
      cell: (p) => <span className="tnum">{priceNumber(p.price_fen_per_ton)}</span>,
      sortValue: (p) => p.price_fen_per_ton,
    },
    {
      key: "period",
      header: "生效期间",
      cell: (p) => (
        <span className="tnum text-xs">
          {p.effective_from} ~ {p.effective_to}
        </span>
      ),
    },
    {
      key: "live",
      header: "当前生效",
      cell: (p) => (today >= p.effective_from && today <= p.effective_to ? <ToneBadge tone="success">生效中</ToneBadge> : <span className="text-xs text-muted-foreground">—</span>),
    },
    { key: "made", header: "制单", cell: (p) => <span className="text-xs">{staffName(p.made_by)}</span> },
    { key: "approved", header: "审批", cell: (p) => <span className="text-xs">{staffName(p.approved_by)}</span> },
    {
      key: "op",
      header: "操作",
      cell: (p) => (
        <Button
          size="xs"
          variant="ghost"
          disabled={!editable}
          onClick={(e) => {
            e.stopPropagation();
            setForm({
              id: p.id,
              varietyId: String(p.variety_id),
              grade: p.grade,
              yuanPerKg: String(toYuanPerKg(p.price_fen_per_ton)),
              from: p.effective_from,
              to: p.effective_to,
              remark: p.remark ?? "",
            });
            setOpen(true);
          }}
        >
          修改
        </Button>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-3">
      <SectionBar
        note="调价请发布新价目，已生效过的历史价不可改。"
        action={
          <Button size="sm" disabled={!editable} onClick={() => { setForm(emptyPrice()); setOpen(true); }}>
            {editable ? <PlusIcon /> : <LockIcon />}
            发布新价目
          </Button>
        }
      />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位不能调价">
          调价需要站长岗位。你当前是 {actor ? actor.role : "—"}，只能查看。
        </CallOut>
      )}
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(p) => p.id}
        defaultPageSize={100}
        rowClassName={(p) => (today >= p.effective_from && today <= p.effective_to ? undefined : "text-muted-foreground")}
        empty={<EmptyState title="还没有价目" description="没有价目时，工作台制单只能手工填单价。" />}
      />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-[560px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form.id == null ? "发布新价目" : "修改价目"}</DialogTitle>
            <DialogDescription className="text-xs">
              单价按「元/公斤」录入，最多三位小数。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="商品 *" error={varietyErr || undefined}>
              <Choose
                aria-label="商品"
                invalid={!!varietyErr}
                value={form.varietyId}
                onChange={(v) => patch({ varietyId: v, grade: "" })}
                options={[{ value: "", label: "请选择…" }, ...purchaseProducts(varieties, form.varietyId).map((v) => ({ value: String(v.id), label: `${v.name}（${v.code}）` }))]}
              />
            </Field>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              等级
              <Choose
                aria-label="等级"
                value={form.grade}
                onChange={(v) => patch({ grade: v })}
                options={
                  form.grade && !gradeOptions.some((o) => o.value === form.grade)
                    ? [{ value: form.grade, label: `${form.grade}（该商品已无此等级）` }, ...gradeOptions]
                    : gradeOptions
                }
              />
            </Label>
            <DecimalField label="单价（元/公斤）*" decimal maxLength={10} value={form.yuanPerKg} onChange={(v) => patch({ yuanPerKg: v })} placeholder="如 2.680" error={priceErr || undefined} />
            <Field label="有效期" error={dateErr || undefined} className="sm:col-span-2">
              <DateRangePicker
                value={{ from: form.from, to: form.to }}
                onChange={(f, t) => patch({ from: f, to: t })}
                presets={false}
                invalid={!!dateErr}
                className="w-full tnum"
              />
            </Field>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
              备注
              <Input value={form.remark} onChange={(e) => patch({ remark: e.target.value })} className="text-sm" />
            </Label>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button disabled={hasErr || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "保存中…" : "发布"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ---------------------------------------------------------------- 商品分类 */

/** 一条商品分类的编辑态。排序号留空＝排到末尾（后端算 MAX+1，前端不抢号）。 */
interface VarietyCategoryForm {
  id: number | null;
  name: string;
  sortOrder: string;
  active: boolean;
}

/**
 * 商品分类维护（03 §9.30）。这是「类别」这一级的可维护候选清单：站长在这里增删改停用类别，
 * 商品在「商品与指标」的「类别」下拉里选到这里维护的名字。两级即「类别（上级）→ 商品（叶子）」，
 * 报表按类别文本 roll-up。与等级字典同构：商品存的是类别文本本身，删字典行不动历史、票面照旧。
 */
function VarietyCategoriesSection() {
  const { data: rows = [] } = useVarietyCategories();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [form, setForm] = useState<VarietyCategoryForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<VarietyCategory | null>(null);
  const patch = (p: Partial<VarietyCategoryForm>) => setForm((f) => (f ? { ...f, ...p } : f));

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["variety-categories"] });
    void queryClient.invalidateQueries({ queryKey: ["varieties"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  const save = useMutation({
    mutationFn: () =>
      api.saveVarietyCategory({
        id: form?.id ?? undefined,
        operator_id: actorId(),
        name: (form?.name ?? "").trim(),
        sort_order: Number(form?.sortOrder) || 0,
        is_active: form?.active ? 1 : 0,
      }),
    onSuccess: (c) => {
      toast.success(`分类「${c.name}」已保存`);
      setForm(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deleteVarietyCategory({ id, operator_id: actorId() }),
    onSuccess: (c) => {
      toast.success(`已删除分类「${c.name}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const group = rows.slice().sort((a, b) => a.sort_order - b.sort_order);

  const columns: Column<VarietyCategory>[] = [
    {
      key: "name",
      header: "类别名称",
      cell: (c) => (
        <span className="flex items-center gap-1.5">
          <span>{c.name}</span>
          {c.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
      ),
      sortValue: (c) => c.name,
    },
    { key: "sort", header: "排序", align: "right", cell: (c) => <span className="tnum">{c.sort_order}</span>, sortValue: (c) => c.sort_order },
    {
      key: "op",
      header: "操作",
      cell: (c) => (
        <span className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={() => setForm({ id: c.id, name: c.name, sortOrder: String(c.sort_order), active: c.is_active === 1 })}
          >
            编辑
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={!editable}
            onClick={() => setPendingDelete(c)}
          >
            <Trash2Icon /> 删除
          </Button>
        </span>
      ),
    },
  ];

  const nameErr = form && !form.name.trim() ? "分类名称必填" : "";

  return (
    <div className="flex flex-col gap-3">
      <SectionBar note="这是「类别」这一级的候选清单（如 苹果 / 主粮）。商品在「商品与指标」的「类别」里选到这里维护的名字，多商品时报表按类别汇总。停用或删除都不影响历史单据与票面（商品存的是类别文本本身）。" />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能维护商品分类。
        </CallOut>
      )}
      <div className="flex items-center justify-end gap-2">
        <span className="tnum text-xs text-muted-foreground">
          {group.filter((c) => c.is_active === 1).length}/{group.length} 条启用
        </span>
        <Button size="sm" disabled={!editable} onClick={() => setForm({ id: null, name: "", sortOrder: "", active: true })}>
          {editable ? <PlusIcon /> : <LockIcon />}
          新增分类
        </Button>
      </div>
      <DataTable
        columns={columns}
        rows={group}
        rowKey={(c) => c.id}
        rowClassName={(c) => (c.is_active === 1 ? undefined : "text-muted-foreground")}
        empty={<EmptyState title="还没有分类" description="建一个上级分类（如 苹果），再到商品里把子商品归进去。" />}
      />

      <Dialog open={form !== null} onOpenChange={(v) => !v && setForm(null)}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form?.id == null ? "新增分类" : `编辑分类「${form?.name}」`}</DialogTitle>
            <DialogDescription className="text-xs">类别名就是商品「类别」下拉里能选到的那一项，落库是文本本身。排序号决定下拉与报表汇总行的先后。</DialogDescription>
          </DialogHeader>
          {form && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="类别名称 *" error={nameErr || undefined}>
                <Input
                  value={form.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  aria-invalid={nameErr ? true : undefined}
                  placeholder="如 苹果 / 主粮"
                  className="text-sm"
                />
              </Field>
              <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} placeholder="留空排到末尾" />
              <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用分类" />
                启用（停用后不再出现在商品「类别」下拉候选里）
              </Label>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setForm(null)}>
              取消
            </Button>
            <Button disabled={!!nameErr || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingDelete !== null} onOpenChange={(v) => !v && setPendingDelete(null)}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除分类</DialogTitle>
            <DialogDescription className="text-xs">
              将移除{pendingDelete ? <span className="font-medium"> {pendingDelete.name}</span> : null}。
              历史单据与票面存的是商品原来那串类别文本，删除字典行不动它们；只是以后商品「类别」下拉里不再出现这个候选。需要留档请改用「停用」。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={del.isPending} onClick={() => pendingDelete && del.mutate(pendingDelete.id)}>
              {del.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ---------------------------------------------------------------- 袋型 */

/** 一条袋型的编辑态。重量表单里按 kg 填，提交时折成 0.1kg 定点整数。排序号留空＝排到末尾。 */
interface BagTypeForm {
  id: number | null;
  name: string;
  weightKg: string;
  remark: string;
  sortOrder: string;
  active: boolean;
}

/**
 * 袋型维护（03 §9.52，迁移 0067）：出库按袋计量的固定规格袋子（吨袋 1000kg、25kg小袋 25kg…）。
 * 出库表单选袋型 + 填袋数即按 袋数 × 单袋重量 折净重；单袋重量以本表为准，前端改不了。
 * 被出库单引用过的袋型不允许删除（服务端拦下并提示改停用）。
 */
function BagTypesSection() {
  const { data: rows = [] } = useBagTypes();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [form, setForm] = useState<BagTypeForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<BagType | null>(null);
  const patch = (p: Partial<BagTypeForm>) => setForm((f) => (f ? { ...f, ...p } : f));

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["bag-types"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  const save = useMutation({
    mutationFn: () =>
      api.saveBagType({
        id: form?.id ?? undefined,
        operator_id: actorId(),
        name: (form?.name ?? "").trim(),
        weight_01kg: Math.round(Number(form?.weightKg ?? "") * 10),
        remark: (form?.remark ?? "").trim() || null,
        sort_order: Number(form?.sortOrder) || 0,
        is_active: form?.active ? 1 : 0,
      }),
    onSuccess: (b) => {
      toast.success(`袋型「${b.name}」已保存`);
      setForm(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deleteBagType({ id, operator_id: actorId() }),
    onSuccess: (b) => {
      toast.success(`已删除袋型「${b.name}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const list = rows.slice().sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

  const columns: Column<BagType>[] = [
    {
      key: "name",
      header: "袋型名称",
      cell: (b) => (
        <span className="flex items-center gap-1.5">
          <span className="font-medium">{b.name}</span>
          {b.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
      ),
      sortValue: (b) => b.name,
    },
    {
      key: "weight",
      header: "单袋重量",
      align: "right",
      cell: (b) => <span className="tnum">{weight(b.weight_01kg)}</span>,
      sortValue: (b) => b.weight_01kg,
    },
    { key: "remark", header: "备注", cell: (b) => b.remark || "—" },
    { key: "sort", header: "排序", align: "right", cell: (b) => <span className="tnum">{b.sort_order}</span>, sortValue: (b) => b.sort_order },
    {
      key: "op",
      header: "操作",
      cell: (b) => (
        <span className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={() =>
              setForm({
                id: b.id,
                name: b.name,
                weightKg: String(b.weight_01kg / 10),
                remark: b.remark ?? "",
                sortOrder: String(b.sort_order),
                active: b.is_active === 1,
              })
            }
          >
            编辑
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={!editable}
            onClick={() => setPendingDelete(b)}
          >
            <Trash2Icon /> 删除
          </Button>
        </span>
      ),
    },
  ];

  const nameErr = form && !form.name.trim() ? "袋型名称必填" : "";
  const weightNum = form ? Number(form.weightKg.trim()) : NaN;
  const weightErr = form && (!Number.isFinite(weightNum) || weightNum <= 0) ? "单袋重量必须填一个大于 0 的公斤数" : "";

  return (
    <div className="flex flex-col gap-3">
      <SectionBar note="出库除了过磅称重，还可以按固定重量的袋子发：在这里维护袋型（如 吨袋、25kg小袋）与单袋重量，出库单选袋型填袋数即自动折算净重。被出库单引用过的袋型不能删除，不需要请改为停用。" />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能维护袋型。
        </CallOut>
      )}
      <div className="flex items-center justify-end gap-2">
        <span className="tnum text-xs text-muted-foreground">
          {list.filter((b) => b.is_active === 1).length}/{list.length} 条启用
        </span>
        <Button
          size="sm"
          disabled={!editable}
          onClick={() => setForm({ id: null, name: "", weightKg: "", remark: "", sortOrder: "", active: true })}
        >
          {editable ? <PlusIcon /> : <LockIcon />}
          新增袋型
        </Button>
      </div>
      <DataTable
        columns={columns}
        rows={list}
        rowKey={(b) => b.id}
        rowClassName={(b) => (b.is_active === 1 ? undefined : "text-muted-foreground")}
        empty={<EmptyState title="还没有袋型" description="新增一个固定重量的袋子（如 吨袋 1000kg、25kg小袋 25kg），出库时就能按袋计量。" />}
      />

      <Dialog open={form !== null} onOpenChange={(v) => !v && setForm(null)}>
        <DialogContent className="max-w-[480px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form?.id == null ? "新增袋型" : `编辑袋型「${form?.name}」`}</DialogTitle>
            <DialogDescription className="text-xs">
              袋型名与单袋固定重量都可在现场调整；出库单选中袋型后按这里的重量折算净重，并保留保存当时的袋型名快照。
            </DialogDescription>
          </DialogHeader>
          {form && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="袋型名称 *" error={nameErr || undefined}>
                <Input
                  value={form.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  aria-invalid={nameErr ? true : undefined}
                  placeholder="如 吨袋 / 25kg小袋"
                  className="text-sm"
                />
              </Field>
              <Field label="单袋重量（kg）*" error={weightErr || undefined}>
                <Input
                  inputMode="decimal"
                  className="tnum text-sm"
                  value={form.weightKg}
                  onChange={(e) => patch({ weightKg: e.target.value })}
                  aria-invalid={weightErr ? true : undefined}
                  placeholder="如 25 或 1000"
                />
              </Field>
              <Field label="备注（选填）" className="sm:col-span-2">
                <Input value={form.remark} onChange={(e) => patch({ remark: e.target.value })} placeholder="如：装 80 斤的编织袋" className="text-sm" />
              </Field>
              <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} placeholder="留空排到末尾" />
              <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用袋型" />
                启用（停用后不再出现在出库表单的袋型下拉里，不影响历史单据）
              </Label>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setForm(null)}>
              取消
            </Button>
            <Button disabled={!!nameErr || !!weightErr || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingDelete !== null} onOpenChange={(v) => !v && setPendingDelete(null)}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除袋型</DialogTitle>
            <DialogDescription className="text-xs">
              将移除{pendingDelete ? <span className="font-medium"> {pendingDelete.name}</span> : null}。
              已被出库单引用过的袋型不能删除（历史单据要认得出这袋是什么），请改用「停用」；未引用过的删除不影响任何单据。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={del.isPending} onClick={() => pendingDelete && del.mutate(pendingDelete.id)}>
              {del.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ---------------------------------------------------------------- 开户银行 */

/** 一条银行的编辑态。上级留「总行」＝不挂上级；排序号留空＝排到本层末尾。 */
interface BankForm {
  id: number | null;
  /** ALL＝总行（无上级）；否则是所选总行的 id */
  parent: string;
  name: string;
  sortOrder: string;
  active: boolean;
}

/**
 * 开户银行维护（03 §9.33，迁移 0046）。两级级联字典：`上级` 为空是总行（如 中国农业银行），
 * 挂上总行的是网点（如 中国农业银行西华县支行）——只此两级。农户档案的「开户行」下拉、
 * 付款导出读的都是这里维护的名字。与分类字典同构：档案存文本、不引用本表行，
 * 删字典行不动历史、票面照旧；老档案手录的行外值也照常显示与保存。
 */
function BanksSection() {
  const { data: rows = [] } = useBanks();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [form, setForm] = useState<BankForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Bank | null>(null);
  const patch = (p: Partial<BankForm>) => setForm((f) => (f ? { ...f, ...p } : f));

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["banks"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  const save = useMutation({
    mutationFn: () =>
      api.saveBank({
        id: form?.id ?? undefined,
        operator_id: actorId(),
        parent_id: form?.parent === ALL ? null : Number(form?.parent),
        name: (form?.name ?? "").trim(),
        sort_order: Number(form?.sortOrder) || 0,
        is_active: form?.active ? 1 : 0,
      }),
    onSuccess: (b) => {
      toast.success(`银行「${b.name}」已保存`);
      setForm(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deleteBank({ id, operator_id: actorId() }),
    onSuccess: (b) => {
      toast.success(`已删除银行「${b.name}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const heads = rows.filter((b) => b.parent_id == null).sort((a, b) => a.sort_order - b.sort_order);
  const nameOf = (id: number | null) => rows.find((b) => b.id === id)?.name ?? "";
  const childCount = (id: number) => rows.filter((b) => b.parent_id === id).length;
  // 展示顺序与后端 list_banks 同口径：总行在前、网点跟在各自总行后面
  const ordered: Bank[] = heads.flatMap((h) => [
    h,
    ...rows.filter((b) => b.parent_id === h.id).sort((a, b) => a.sort_order - b.sort_order),
  ]);
  // 编辑总行时上级不能选自己；带网点的总行改不了上级（后端同闸，这里直接锁死候选）
  const editingRow = form?.id != null ? rows.find((b) => b.id === form.id) : undefined;
  const parentLocked = !!editingRow && childCount(editingRow.id) > 0;

  const columns: Column<Bank>[] = [
    {
      key: "level",
      header: "层级",
      cell: (b) =>
        b.parent_id == null ? (
          <span className="font-medium">总行</span>
        ) : (
          <span className="pl-4 text-muted-foreground">└ {nameOf(b.parent_id)}</span>
        ),
      sortValue: (b) => (b.parent_id == null ? 0 : 1),
    },
    {
      key: "name",
      header: "名称",
      cell: (b) => (
        <span className="flex items-center gap-1.5">
          <span>{b.name}</span>
          {b.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
          {b.parent_id == null && childCount(b.id) > 0 && (
            <span className="tnum text-xs text-muted-foreground">{childCount(b.id)} 个网点</span>
          )}
        </span>
      ),
      sortValue: (b) => b.name,
    },
    { key: "sort", header: "排序", align: "right", cell: (b) => <span className="tnum">{b.sort_order}</span>, sortValue: (b) => b.sort_order },
    {
      key: "op",
      header: "操作",
      cell: (b) => (
        <span className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={() => setForm({ id: b.id, parent: b.parent_id == null ? ALL : String(b.parent_id), name: b.name, sortOrder: String(b.sort_order), active: b.is_active === 1 })}
          >
            编辑
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={!editable}
            onClick={() => setPendingDelete(b)}
          >
            <Trash2Icon /> 删除
          </Button>
        </span>
      ),
    },
  ];

  const nameErr = form && !form.name.trim() ? (form.parent === ALL ? "银行名称必填" : "网点名称必填") : "";

  return (
    <div className="flex flex-col gap-3">
      <SectionBar note="农户档案的「开户行」从这里选：先选总行，再选网点（没有网点就存总行名）。新增银行或新网点在这里补一行即可。停用或删除都不影响历史档案与付款导出（档案存的是名字文本本身）。" />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能维护开户银行。
        </CallOut>
      )}
      <div className="flex items-center justify-end gap-2">
        <span className="tnum text-xs text-muted-foreground">
          {rows.filter((b) => b.is_active === 1).length}/{rows.length} 条启用
        </span>
        <Button size="sm" disabled={!editable} onClick={() => setForm({ id: null, parent: ALL, name: "", sortOrder: "", active: true })}>
          {editable ? <PlusIcon /> : <LockIcon />}
          新增银行/网点
        </Button>
      </div>
      <DataTable
        columns={columns}
        rows={ordered}
        rowKey={(b) => b.id}
        rowClassName={(b) => (b.is_active === 1 ? undefined : "text-muted-foreground")}
        empty={<EmptyState title="还没有银行字典" description="先新增总行（如 中国农业银行），再在总行下补网点。" />}
      />

      <Dialog open={form !== null} onOpenChange={(v) => !v && setForm(null)}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form?.id == null ? "新增银行" : `编辑「${form?.name}」`}</DialogTitle>
            <DialogDescription className="text-xs">
              不选上级就是总行；选了上级，这一行就是它下面的网点（级联只两级）。名字就是农户「开户行」下拉里能选到的那一项，落库是文本本身。
            </DialogDescription>
          </DialogHeader>
          {form && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="上级（总行）">
                <Choose
                  aria-label="上级总行"
                  size="sm"
                  value={form.parent}
                  onChange={(v) => patch({ parent: v })}
                  disabled={parentLocked}
                  options={[
                    { value: ALL, label: "无（这是一条总行）" },
                    ...heads
                      .filter((h) => h.id !== form.id)
                      .map((h) => ({ value: String(h.id), label: h.name, disabled: h.is_active === 0 })),
                  ]}
                />
              </Field>
              <Field label={form.parent === ALL ? "银行名称 *" : "网点名称 *"} error={nameErr || undefined}>
                <Input
                  value={form.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  aria-invalid={nameErr ? true : undefined}
                  placeholder={form.parent === ALL ? "如 中国农业银行" : "如 中国农业银行西华县支行"}
                  className="text-sm"
                />
              </Field>
              <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} placeholder="留空排到本层末尾" />
              <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用银行" />
                启用（停用后不再出现在农户「开户行」下拉候选里）
              </Label>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setForm(null)}>
              取消
            </Button>
            <Button disabled={!!nameErr || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingDelete !== null} onOpenChange={(v) => !v && setPendingDelete(null)}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除银行</DialogTitle>
            <DialogDescription className="text-xs">
              将移除{pendingDelete ? <span className="font-medium"> {pendingDelete.name}</span> : null}。
              {pendingDelete?.parent_id == null && childCount(pendingDelete?.id ?? -1) > 0 && (
                <span className="text-destructive"> 它下面的 {childCount(pendingDelete?.id ?? -1)} 个网点会一并删除。</span>
              )}
              历史档案与付款导出存的是原来那串名字文本，删除字典行不动它们；只是以后「开户行」下拉里不再出现这个候选。需要留档请改用「停用」。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={del.isPending} onClick={() => pendingDelete && del.mutate(pendingDelete.id)}>
              {del.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ---------------------------------------------------------------- 商品等级 */

/** 一条商品等级的编辑态。排序号留空＝排到本商品末尾（后端算 MAX+1，前端不抢号）。 */
interface VarietyGradeForm {
  id: number | null;
  varietyId: number;
  name: string;
  sortOrder: string;
  active: boolean;
}

/**
 * 商品等级维护（03 §9.29）。等级从前写死成全局 5 档，这里改成"每个商品各定一套"：
 * 红枣可加通货/混枣，非粮品类建自己的商品后各配各的。选商品 → 列等级 → 增删改停用。
 * 落库仍是那串文本本身，停用/删除都不动历史价目与单据（与常用语同一套纪律）。
 */
function VarietyGradesSection() {
  const { data: varieties = [] } = useVarieties();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [vid, setVid] = useState<number | null>(null);
  const pickedVid = vid ?? varieties[0]?.id ?? null;
  const { data: rows = [] } = useVarietyGrades(pickedVid);

  const [form, setForm] = useState<VarietyGradeForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<VarietyGrade | null>(null);
  const patch = (p: Partial<VarietyGradeForm>) => setForm((f) => (f ? { ...f, ...p } : f));

  // 各页面等级下拉共用 ["variety-grades", id] 缓存，改完按前缀整体失效
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["variety-grades"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  const save = useMutation({
    mutationFn: () =>
      api.saveVarietyGrade({
        id: form?.id ?? undefined,
        operator_id: actorId(),
        variety_id: form?.varietyId ?? 0,
        name: (form?.name ?? "").trim(),
        sort_order: Number(form?.sortOrder) || 0,
        is_active: form?.active ? 1 : 0,
      }),
    onSuccess: (g) => {
      toast.success(`等级「${g.name}」已保存`);
      setForm(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deleteVarietyGrade({ id, operator_id: actorId() }),
    onSuccess: (g) => {
      toast.success(`已删除等级「${g.name}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const varietyName = (id: number) => varieties.find((v) => v.id === id)?.name ?? `#${id}`;
  const group = rows.slice().sort((a, b) => a.sort_order - b.sort_order);

  const columns: Column<VarietyGrade>[] = [
    {
      key: "name",
      header: "等级",
      cell: (g) => (
        <span className="flex items-center gap-1.5">
          <span className="whitespace-nowrap">{g.name}</span>
          {g.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
      ),
      sortValue: (g) => g.name,
    },
    { key: "sort", header: "排序", align: "right", cell: (g) => <span className="tnum">{g.sort_order}</span>, sortValue: (g) => g.sort_order },
    {
      key: "op",
      header: "操作",
      cell: (g) => (
        <span className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setForm({ id: g.id, varietyId: g.variety_id, name: g.name, sortOrder: String(g.sort_order), active: g.is_active === 1 });
            }}
          >
            编辑
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setPendingDelete(g);
            }}
          >
            <Trash2Icon /> 删除
          </Button>
        </span>
      ),
    },
  ];

  const nameErr = form && !form.name.trim() ? "等级名称必填" : "";

  return (
    <div className="flex flex-col gap-3">
      <SectionBar note="等级按商品各定一套：红枣可加通货/混枣，非粮品类各配各的。停用或删除都不影响历史单据与价目（存的是那串文本本身）。" />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能维护商品等级。
        </CallOut>
      )}
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground">商品</span>
        <Choose
          aria-label="选择商品"
          className="w-56"
          value={String(pickedVid ?? "")}
          onChange={(v) => setVid(Number(v) || null)}
          options={varieties.map((v) => ({ value: String(v.id), label: `${v.name}（${v.code}）` }))}
        />
        <div className="ml-auto flex items-center gap-2">
          <span className="tnum text-xs text-muted-foreground">
            {group.filter((g) => g.is_active === 1).length}/{group.length} 条启用
          </span>
          <Button
            size="sm"
            disabled={!editable || pickedVid == null}
            onClick={() => setForm({ id: null, varietyId: pickedVid ?? 0, name: "", sortOrder: "", active: true })}
          >
            {editable ? <PlusIcon /> : <LockIcon />}
            新增等级
          </Button>
        </div>
      </div>
      {pickedVid == null ? (
        <EmptyState title="还没有商品" description="先建商品才能配置等级。" />
      ) : (
        <DataTable
          columns={columns}
          rows={group}
          rowKey={(g) => g.id}
          rowClassName={(g) => (g.is_active === 1 ? undefined : "text-muted-foreground")}
          empty={
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              该商品还没有等级。点「新增等级」添加，例如通货、混枣。
            </div>
          }
        />
      )}

      <Dialog open={form !== null} onOpenChange={(v) => !v && setForm(null)}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">
              {form?.id == null ? `新增等级 · ${form ? varietyName(form.varietyId) : ""}` : `编辑等级「${form?.name}」`}
            </DialogTitle>
            <DialogDescription className="text-xs">
              等级名就是价目、磅单、票面上落库的那串文本。排序号决定下拉与报表图例的先后。
            </DialogDescription>
          </DialogHeader>
          {form && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="等级名称 *" error={nameErr || undefined}>
                <Input
                  value={form.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  aria-invalid={nameErr ? true : undefined}
                  placeholder="如 通货 / 混枣 / 一等"
                  className="text-sm"
                />
              </Field>
              <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} placeholder="留空排到末尾" />
              <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用等级" />
                启用（停用后不再出现在该商品的等级下拉里）
              </Label>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setForm(null)}>
              取消
            </Button>
            <Button disabled={!!nameErr || save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "保存中…" : "保存"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={pendingDelete !== null}
        onOpenChange={(v) => {
          if (!v) setPendingDelete(null);
        }}
      >
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除等级</DialogTitle>
            <DialogDescription className="text-xs">
              将彻底移除
              {pendingDelete ? <span className="font-medium"> {varietyName(pendingDelete.variety_id)} · {pendingDelete.name}</span> : null}。
              历史单据与价目存的是那串等级文本本身，删除不影响它们，只是以后该商品下拉里不再出现。需要留档请改用「停用」。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={del.isPending} onClick={() => pendingDelete && del.mutate(pendingDelete.id)}>
              {del.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 档案表单的通用字段格：标题 + 控件 +（校验失败时）贴在控件正下方的红字提示 */
function Field({ label, error, className, children }: { label: string; error?: string; className?: string; children: ReactNode }) {
  return (
    <Label className={`flex flex-col gap-1 text-xs text-muted-foreground${className ? ` ${className}` : ""}`}>
      {label}
      {children}
      {error && <span className="text-destructive">{error}</span>}
    </Label>
  );
}
