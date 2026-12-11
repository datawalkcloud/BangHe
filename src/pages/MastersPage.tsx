/**
 * 基础档案（05 §3 `/masters/$section`）。
 *
 * 四个分区共用一个页面壳，切片的导航在标题下方，链接可直接贴给同事。
 * 之所以不做成四个路由文件：它们的骨架（列表 + 抽屉表单 + 权限闸门）完全同构，
 * 分开四份只会让"改一处交互要改四个文件"。
 *
 * 「员工与岗位」不在这里：它是账号与权限的档案，改动会直接影响谁能登录、谁可见什么，
 * 与操作审计、登录与权限属同一件事，因此挪到 `/system/staff` 与它们并列。
 * 本页只剩下与业务作业直接相关的品种、仓房、价目、参数——这些改了只影响磅单怎么打。
 *
 * 权限：档案写入一律要 `setting.write` 或 `price.edit`，
 * 页面上的表现是按钮 disabled + 旁边一句话说明当前岗位为什么不能改，
 * 而不是点了才报错——磅房没时间读弹窗（05 §6.1）。
 */
import { useMemo, useState, type ReactNode } from "react";
import { Link, Navigate } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LockIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { AppSetting, GrainVariety, PartyField, PriceList, QuickOption, VarietyCategory, VarietyGrade, Warehouse } from "@/mock/types";
import type { Grade, PartyFieldType, PartyType, QuickOptionKind } from "@/lib/constants";
import { INDICATORS, PARTY_FIELD_TYPE, PARTY_TYPE, QUICK_OPTION_KINDS } from "@/lib/constants";
import { density, fromPercent, fromYuanPerKg, percent, price as fmtPrice, priceNumber, toYuanPerKg, todayISO, weight } from "@/lib/format";
import { needsPrintVerify, verifyReceiptPrinter, type PrintVerify } from "@/lib/print-guard";
import { SETTINGS_GROUP } from "@/lib/settings-catalog";
import { useAllQuickOptions, useCategoryOptions, useGradesForVariety, usePartyFields, usePartyFieldValueRows, useStaff, useVarieties, useVarietyCategories, useVarietyGrades, useWarehouses, usePrices, useSettings } from "@/hooks/useLookups";
import { actorId, useActor, useSession } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { CreatableChoose } from "@/components/business/CreatableChoose";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { WeightField, PercentField } from "@/components/business/NumField";
import { PAGE_CARD, CallOut, EmptyState, InfoGrid, PageHeader, SectionBar } from "@/components/business/layout";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { digitKeys, KeypadInput } from "@/components/ui/keypad";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export type MastersSection = "varieties" | "categories" | "grades" | "warehouses" | "prices" | "options" | "fields" | "settings";

const SECTIONS: { key: MastersSection; label: string }[] = [
  { key: "varieties", label: "品种与指标" },
  { key: "categories", label: "品种分类" },
  { key: "grades", label: "品种等级" },
  { key: "warehouses", label: "仓房与货位" },
  { key: "prices", label: "收购价目表" },
  { key: "options", label: "常用语/快捷选项" },
  { key: "fields", label: "档案自定义字段" },
  { key: "settings", label: "站点参数" },
];

export function MastersPage({ section }: { section: MastersSection }) {
  const current = SECTIONS.find((s) => s.key === section);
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
              {SECTIONS.map((s) => (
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
        {section === "warehouses" && <WarehousesSection />}
        {section === "prices" && <PricesSection />}
        {section === "options" && <QuickOptionsSection />}
        {section === "fields" && <PartyFieldsSection />}
        {section === "settings" && <SettingsSection />}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- 品种 */

/** 品种的国标基准以 0.01% 存，表单里一律用「%」文本，提交时才换算 */
interface VarietyForm {
  id: number | null;
  code: string;
  name: string;
  category: string;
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
    };
  return {
    id: v.id,
    code: v.code,
    name: v.name,
    category: v.category,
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
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [open, setOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<GrainVariety | null>(null);
  const [form, setForm] = useState<VarietyForm>(() => varietyForm());
  const patch = (p: Partial<VarietyForm>) => setForm((f) => ({ ...f, ...p }));

  // 类别候选 = 预置四项 + 现场品种里已经用过的写法（去重）。新写法不在这里造，由
  // `CreatableChoose` 把输入框里那串临时插到第一条，选中才落进 form.category。
  // 「类别」候选（§9.30）：分类字典里启用的名字 + 现场品种已用过的写法（去重）。
  // 字典在「品种分类」分区维护；这里仍可 CreatableChoose 现场造值（造出的新类别可再去字典补排序）。
  const { names: categoryNames } = useCategoryOptions();
  const categories = useMemo(
    () => [...new Set([...categoryNames, ...rows.map((r) => r.category.trim()).filter((c) => c !== "")])],
    [categoryNames, rows],
  );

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
      }),
    onSuccess: (v) => {
      toast.success(`品种「${v.name}」已保存`);
      setOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["varieties"] });
      void queryClient.invalidateQueries({ queryKey: ["audits"] });
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deleteVariety({ id, operator_id: actorId() }),
    onSuccess: (v) => {
      toast.success(`已删除品种「${v.name}」`);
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
  const indicatorsErr = form.indicators.length === 0 ? "至少勾选一个检测项目" : "";
  const hasErr = !!(nameErr || indicatorsErr);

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
            新增品种
          </Button>
        }
      />
      <DataTable columns={columns} rows={rows} rowKey={(v) => v.id} empty={<EmptyState title="还没有品种" description="先建品种才能制单。" />} />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-[640px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form.id == null ? "新增品种" : `编辑品种 ${form.name}`}</DialogTitle>
            <DialogDescription className="text-xs">
              停用只挡住新单，不影响历史磅单。基准留空表示尚未核定。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="品种名称 *" error={nameErr || undefined}>
              <Input value={form.name} onChange={(e) => patch({ name: e.target.value })} aria-invalid={nameErr ? true : undefined} className="text-sm" />
            </Field>
            <Field label="品种编码（选填）">
              <Input value={form.code} onChange={(e) => patch({ code: e.target.value })} placeholder="留空自动生成" className="tnum text-sm" />
            </Field>
            <Field label="类别">
              <CreatableChoose
                value={form.category}
                onChange={(c) => patch({ category: c })}
                options={categories}
                placeholder="主粮／杂粮／油料"
                aria-label="品种类别"
              />
            </Field>
            <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} />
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
            <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
              <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用品种" />
              启用（停用后不可再用此品种制单）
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
            <DialogTitle className="text-sm">删除品种</DialogTitle>
            <DialogDescription className="text-xs">
              将彻底移除
              {pendingDelete ? <span className="font-medium"> {pendingDelete.name} · {pendingDelete.code}</span> : null}
              。已被价目表或历史磅单引用过的品种不可删除，只能「停用」。此操作不可撤销。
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
  // 价目等级下拉按所选品种的等级字典取数（§9.29）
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

  // 校验错误按字段归位，红框+红字直接标在品种/单价/有效期上
  const varietyErr = !form.varietyId ? "请选择品种" : "";
  const priceErr = !(Number(form.yuanPerKg) > 0) ? "单价必须是大于 0 的元/公斤" : "";
  const dateErr = form.from > form.to ? "生效起始日不能晚于截止日" : "";
  const hasErr = !!(varietyErr || priceErr || dateErr);

  const columns: Column<PriceList>[] = [
    {
      key: "variety",
      header: "品种",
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
            <Field label="品种 *" error={varietyErr || undefined}>
              <Choose
                aria-label="品种"
                invalid={!!varietyErr}
                value={form.varietyId}
                onChange={(v) => patch({ varietyId: v, grade: "" })}
                options={[{ value: "", label: "请选择…" }, ...varieties.map((v) => ({ value: String(v.id), label: `${v.name}（${v.code}）` }))]}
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
                    ? [{ value: form.grade, label: `${form.grade}（该品种已无此等级）` }, ...gradeOptions]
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

/* ---------------------------------------------------------------- 常用语 */

/**
 * 一条常用语的编辑态。排序号留空＝排到同类末尾：编号由后端算（真库 `save_quick_option`
 * 收到 0 就取 `MAX(sort_order)+1`，mock 同口径），前端不自己抢号。
 */
interface QuickOptionForm {
  id: number | null;
  kind: QuickOptionKind;
  label: string;
  value: string;
  sortOrder: string;
  active: boolean;
}

function quickOptionForm(kind: QuickOptionKind, o?: QuickOption): QuickOptionForm {
  if (!o) return { id: null, kind, label: "", value: "", sortOrder: "", active: true };
  return {
    id: o.id,
    kind: o.kind,
    label: o.label,
    value: o.value,
    sortOrder: String(o.sort_order),
    active: o.is_active === 1,
  };
}

function QuickOptionsSection() {
  const { data: rows = [] } = useAllQuickOptions();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [form, setForm] = useState<QuickOptionForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<QuickOption | null>(null);
  const patch = (p: Partial<QuickOptionForm>) => setForm((f) => (f ? { ...f, ...p } : f));

  /** 六个字段用侧的下拉与本页共用 ["quick-options"] 这一份缓存，改完一起刷 */
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["quick-options"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  const save = useMutation({
    mutationFn: () =>
      api.saveQuickOption({
        id: form?.id ?? undefined,
        operator_id: actorId(),
        kind: form?.kind ?? "void",
        label: (form?.label ?? "").trim(),
        value: (form?.value ?? "").trim(),
        sort_order: Number(form?.sortOrder) || 0,
        is_active: form?.active ? 1 : 0,
      }),
    onSuccess: (o) => {
      toast.success(`常用语「${o.label}」已保存`);
      setForm(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deleteQuickOption({ id, operator_id: actorId() }),
    onSuccess: (o) => {
      toast.success(`已删除常用语「${o.label}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const columns: Column<QuickOption>[] = [
    {
      key: "label",
      header: "简称",
      cell: (o) => (
        <span className="flex items-center gap-1.5">
          <span className="whitespace-nowrap">{o.label}</span>
          {o.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
      ),
      sortValue: (o) => o.label,
    },
    {
      key: "value",
      header: "完整内容",
      cell: (o) => <span className="text-xs text-muted-foreground">{o.value}</span>,
    },
    { key: "sort", header: "排序", align: "right", cell: (o) => <span className="tnum">{o.sort_order}</span>, sortValue: (o) => o.sort_order },
    {
      key: "op",
      header: "操作",
      cell: (o) => (
        <span className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setForm(quickOptionForm(o.kind, o));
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
              setPendingDelete(o);
            }}
          >
            <Trash2Icon /> 删除
          </Button>
        </span>
      ),
    },
  ];

  // 校验错误按字段归位，红框+红字直接标在简称/完整内容上
  const qoLabelErr = form && !form.label.trim() ? "简称必填" : "";
  const qoValueErr = form && !form.value.trim() ? "完整内容必填" : "";

  /** 分组顺序按 QUICK_OPTION_KINDS（不按字母序、不按库里的 kind 字典序），与字段用侧的话术一致 */
  return (
    <div className="flex flex-col gap-3">
      <SectionBar note="这里只是下拉候选，事由仍可手打。停用或删除都不影响历史单据。" />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能维护常用语。
        </CallOut>
      )}
      {QUICK_OPTION_KINDS.map(({ kind, label, where }) => {
        const group = rows.filter((r) => r.kind === kind).sort((a, b) => a.sort_order - b.sort_order);
        const on = group.filter((r) => r.is_active === 1).length;
        return (
          <Card key={kind} size="sm" className="gap-0 p-0">
            <CardHeader className="items-center px-3 py-2">
              <div className="min-w-0">
                <CardTitle className="text-sm font-semibold">{label}</CardTitle>
                <CardDescription className="text-xs">用在：{where}</CardDescription>
              </div>
              <CardAction>
                <div className="flex items-center gap-2">
                  <span className="tnum text-xs text-muted-foreground">
                    {on}/{group.length} 条启用
                  </span>
                  <Button size="xs" disabled={!editable} onClick={() => setForm(quickOptionForm(kind))}>
                    {editable ? <PlusIcon /> : <LockIcon />}
                    新增
                  </Button>
                </div>
              </CardAction>
            </CardHeader>
            <CardContent className="p-0">
            <DataTable
              columns={columns}
              rows={group}
              rowKey={(o) => o.id}
              rowClassName={(o) => (o.is_active === 1 ? undefined : "text-muted-foreground")}
              empty={
                <div className="flex items-center justify-center gap-2 px-3 py-4 text-xs text-muted-foreground">
                  这一类已删空，工作台上只能手打。
                  <Button size="xs" variant="ghost" disabled={!editable} onClick={() => setForm(quickOptionForm(kind))}>
                    补一句
                  </Button>
                </div>
              }
            />
            </CardContent>
          </Card>
        );
      })}

      <Dialog open={form !== null} onOpenChange={(v) => !v && setForm(null)}>
        <DialogContent className="max-w-[520px]">
          <DialogHeader>
            <DialogTitle className="text-sm">
              {form?.id == null ? `新增常用语 · ${form ? QUICK_OPTION_KINDS.find((k) => k.kind === form.kind)?.label : ""}` : `编辑常用语「${form?.label}」`}
            </DialogTitle>
            <DialogDescription className="text-xs">
              简称是下拉清单上显示的短词，完整内容是点选后填进文本框的那句话，两者可以不一样。
            </DialogDescription>
          </DialogHeader>
          {form && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="分类">
                <Choose
                  aria-label="常用语分类"
                  value={form.kind}
                  onChange={(v) => patch({ kind: v })}
                  options={QUICK_OPTION_KINDS.map((k) => ({ value: k.kind, label: k.label }))}
                />
              </Field>
              <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} placeholder="留空排到末尾" />
              <Field label="简称 *" error={qoLabelErr || undefined}>
                <Input value={form.label} onChange={(e) => patch({ label: e.target.value })} aria-invalid={qoLabelErr ? true : undefined} className="text-sm" />
              </Field>
              <Field label="完整内容 *" error={qoValueErr || undefined}>
                <Input value={form.value} onChange={(e) => patch({ value: e.target.value })} aria-invalid={qoValueErr ? true : undefined} className="text-sm" />
              </Field>
              <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
                <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用常用语" />
                启用（停用后不再出现在下拉里）
              </Label>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setForm(null)}>
              取消
            </Button>
            <Button disabled={!!(qoLabelErr || qoValueErr) || save.isPending} onClick={() => save.mutate()}>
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
            <DialogTitle className="text-sm">删除常用语</DialogTitle>
            <DialogDescription className="text-xs">
              将彻底移除
              {pendingDelete ? <span className="font-medium"> {pendingDelete.label}</span> : null}
              。删除不影响历史单据，只是以后下拉里不再出现。需要留档请改用「停用」。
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

/* ---------------------------------------------------- 档案自定义字段（§9.31） */

/**
 * 一条字段的编辑态。`dictText` 是「一行一个候选」的原始文本，保存时才拆成数组——
 * 站长要的是能一行行往下敲，不是拼 JSON 字符串。
 */
interface PartyFieldForm {
  id: number | null;
  label: string;
  data_type: PartyFieldType;
  unit: string;
  dictText: string;
  partyTypes: PartyType[];
  required: boolean;
  sortOrder: string;
  active: boolean;
  /** 这栏该填什么的说明（0044），建档表单那一格的提示文案吃它 */
  description: string;
}

function partyFieldForm(f?: PartyField): PartyFieldForm {
  if (!f) {
    // 新建默认只勾农户：这一轮的现场诉求就是农户档案，别一上来就把五类全勾上
    return { id: null, label: "", data_type: "text", unit: "", dictText: "", partyTypes: ["farmer"], required: false, sortOrder: "", active: true, description: "" };
  }
  return {
    id: f.id,
    label: f.label,
    data_type: f.data_type,
    unit: f.unit ?? "",
    dictText: f.dict_values.join("\n"),
    partyTypes: [...f.party_types],
    required: f.required === 1,
    sortOrder: String(f.sort_order),
    active: f.is_active === 1,
    description: f.description ?? "",
  };
}

/** 类型换了之后哪些输入项还有意义：只有数字带单位、只有下拉带候选 */
const hasUnit = (t: PartyFieldType) => t === "number";
const hasDict = (t: PartyFieldType) => t === "select";

function PartyFieldsSection() {
  const { data: rows = [] } = usePartyFields();
  const { data: valueRows = [] } = usePartyFieldValueRows();
  const { data: staff = [] } = useStaff();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [form, setForm] = useState<PartyFieldForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PartyField | null>(null);
  /**
   * 搜索框的输入态与**已提交**的查询词分开存：占位写的是「回车查询」，就得按回车才过滤。
   * 边打字边过滤看着更跟手，但字段名里出现「面」这种单字会把列表闪成看不懂的样子，
   * 而且与「农户与单位」那页的关键字框行为不一致——同一仓库里两处搜索不该一种即时、一种回车。
   */
  const [kwInput, setKwInput] = useState("");
  const [kw, setKw] = useState("");
  const patch = (p: Partial<PartyFieldForm>) => setForm((f) => (f ? { ...f, ...p } : f));

  /** 创建人显示名：与价目表制单人同一做法，库里只存 id，姓名现查 */
  const staffName = (id: number | null) => (id == null ? "--" : (staff.find((u) => u.id === id)?.display_name ?? `#${id}`));

  const shown = useMemo(() => {
    const ordered = rows.slice().sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    const q = kw.trim().toLowerCase();
    if (!q) return ordered;
    return ordered.filter((f) => `${f.label} ${f.description ?? ""}`.toLowerCase().includes(q));
  }, [rows, kw]);

  /** 字段用侧（档案表单/详情/列表/CSV）共用这几份缓存，改完一起失效 */
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["party-fields"] });
    void queryClient.invalidateQueries({ queryKey: ["party-field-values"] });
    void queryClient.invalidateQueries({ queryKey: ["parties"] });
    void queryClient.invalidateQueries({ queryKey: ["party"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  /** 每个字段已被多少张档案填过：删除要连带清掉这些格，先把数摊出来给人看 */
  const usedBy = useMemo(() => {
    const m = new Map<number, Set<number>>();
    for (const v of valueRows) {
      if (!m.has(v.field_id)) m.set(v.field_id, new Set());
      m.get(v.field_id)!.add(v.party_id);
    }
    return m;
  }, [valueRows]);

  const save = useMutation({
    mutationFn: () =>
      api.savePartyField({
        id: form?.id ?? undefined,
        operator_id: actorId(),
        label: (form?.label ?? "").trim(),
        data_type: (form?.data_type ?? "text") as PartyFieldType,
        unit: (form?.unit ?? "").trim() || null,
        dict_values: hasDict(form?.data_type as PartyFieldType)
          ? (form?.dictText ?? "").split(/[\n,，]/).map((s) => s.trim()).filter(Boolean)
          : [],
        party_types: (form?.partyTypes ?? []) as PartyType[],
        required: form?.required ? 1 : 0,
        sort_order: Number(form?.sortOrder) || 0,
        is_active: form?.active ? 1 : 0,
        description: (form?.description ?? "").trim() || null,
      }),
    onSuccess: (f) => {
      toast.success(`字段「${f.label}」已保存`);
      setForm(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deletePartyField({ id, operator_id: actorId() }),
    onSuccess: (f) => {
      toast.success(`已删除字段「${f.label}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  /**
   * 列序照云效那张「工作项字段」表：字段名 → 类型 → 创建人 → 创建时间 → 描述 → 操作。
   *
   * 两处按本仓库实情调整，不是漏抄：
   *  · 「单位 / 候选」不单列，折进类型那一格当后缀（`数字 · 亩`、`下拉选择 · 3 项`）——
   *    它是类型的附庸，单开一列会让另外三列挤到看不全。
   *  · 不排「排序」列：表体本身就按 sort_order 出，行序就是答案，再摆一个数字是重复信息。
   *  · 留「适用身份」与「已填」：前者决定这根字段出现在哪些档案表单上，后者是删除前的影响面
   *    （云效没有这两列，是因为它不需要按身份分档、也不靠这个数拦一次不可逆的删除）。
   */
  const columns: Column<PartyField>[] = [
    {
      key: "label",
      header: "字段名",
      cell: (f) => (
        <span className="flex items-center gap-1.5">
          <span className="font-medium">{f.label}</span>
          {f.required === 1 && <ToneBadge tone="warning">必填</ToneBadge>}
          {f.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
      ),
      sortValue: (f) => f.label,
    },
    {
      key: "type",
      header: "类型",
      cell: (f) => {
        const suffix = hasUnit(f.data_type) ? f.unit : hasDict(f.data_type) && f.dict_values.length > 0 ? `${f.dict_values.length} 项` : null;
        return (
          <span className="text-muted-foreground">
            {PARTY_FIELD_TYPE[f.data_type] ?? f.data_type}
            {suffix && <span className="ml-1 text-xs">· {suffix}</span>}
          </span>
        );
      },
      sortValue: (f) => f.data_type,
    },
    {
      key: "scope",
      header: "适用身份",
      cell: (f) => <span className="text-xs text-muted-foreground">{f.party_types.map((t) => PARTY_TYPE[t] ?? t).join("、")}</span>,
    },
    {
      key: "desc",
      header: "描述",
      // 没写说明就显式给「--」，与创建时间同一套空值写法：留白会被读成"这列没内容"而不是"这条没填"
      cell: (f) => (
        <span className="block max-w-[22rem] truncate text-xs text-muted-foreground" title={f.description ?? undefined}>
          {f.description || "--"}
        </span>
      ),
    },
    {
      key: "creator",
      header: "创建人",
      cell: (f) => <span className="text-xs text-muted-foreground">{staffName(f.created_by)}</span>,
    },
    {
      key: "created",
      header: "创建时间",
      cell: (f) => <span className="tnum text-xs text-muted-foreground">{f.created_at ? f.created_at.slice(0, 10) : "--"}</span>,
      sortValue: (f) => f.created_at,
    },
    {
      key: "used",
      header: "已填",
      align: "right",
      cell: (f) => <span className="tnum">{usedBy.get(f.id)?.size ?? 0} 档</span>,
      sortValue: (f) => usedBy.get(f.id)?.size ?? 0,
    },
    {
      key: "op",
      header: "操作",
      align: "right",
      // 图标态（照云效那一列的两个图标按钮）。图标不带文字就必须给 title + aria-label：
      // 鼠标悬停要说得出是什么，读屏软件也不能只念出两个"按钮"
      cell: (f) => (
        <span className="flex items-center justify-end gap-0.5">
          <Button
            size="icon-xs"
            variant="ghost"
            title="编辑字段"
            aria-label={`编辑字段「${f.label}」`}
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setForm(partyFieldForm(f));
            }}
          >
            <PencilIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            title="删除字段"
            aria-label={`删除字段「${f.label}」`}
            disabled={!editable}
            onClick={(e) => {
              e.stopPropagation();
              setPendingDelete(f);
            }}
          >
            <Trash2Icon />
          </Button>
        </span>
      ),
    },
  ];

  const labelErr = form && !form.label.trim() ? "字段名称必填" : "";
  const typesErr = form && form.partyTypes.length === 0 ? "至少勾一种身份" : "";
  const unitErr = form && hasUnit(form.data_type) && form.unit.trim().length > 8 ? "单位太长（≤8 字）" : "";
  const descErr = form && form.description.trim().length > 120 ? "说明太长（≤120 字）" : "";
  const hasErr = !!(labelErr || typesErr || unitErr || descErr);
  const pendingUsed = pendingDelete ? (usedBy.get(pendingDelete.id)?.size ?? 0) : 0;

  const toggleType = (t: PartyType) =>
    setForm((f) =>
      f ? { ...f, partyTypes: f.partyTypes.includes(t) ? f.partyTypes.filter((x) => x !== t) : [...f.partyTypes, t] } : f,
    );

  return (
    <div className="flex flex-col gap-3">
      {/*
        页头照云效那张表的顶栏：左边一句这页是干什么的，右边「搜索框 + 新建」并排。
        新建放右上而不是只藏在空态里——站长加完一根还想加第二根时，空态已经不见了，
        入口不能跟着一起消失。
      */}
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
          这里加出来的字段会出现在建档表单、档案详情、档案列表、收购台账 CSV 与小票模板里。
          停用只是从表单里拿掉，已填的值照旧保留、可导出；删除会连带清掉这些格。
        </p>
        <Input
          value={kwInput}
          onChange={(e) => {
            setKwInput(e.target.value);
            // 清空输入即清空查询：留着上一次的词会让"全清掉了列表却没变"变成一次误判
            if (e.target.value === "") setKw("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") setKw(kwInput);
          }}
          placeholder="输入字段名称，回车查询"
          aria-label="搜索档案自定义字段"
          className="h-8 w-64 text-sm"
        />
        <Button size="sm" disabled={!editable} onClick={() => setForm(partyFieldForm())}>
          {editable ? <PlusIcon /> : <LockIcon />}
          新建
        </Button>
      </div>
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能维护档案自定义字段。
        </CallOut>
      )}
      <DataTable
        columns={columns}
        rows={shown}
        rowKey={(f) => f.id}
        rowClassName={(f) => (f.is_active === 1 ? undefined : "text-muted-foreground")}
        empty={
          <EmptyState
            title={kw.trim() ? `没有名字含「${kw.trim()}」的字段` : "还没有自定义字段"}
            description={
              kw.trim()
                ? "换个词，或清空搜索框看全部。"
                : "农户档案目前只有内置那几格。加一个「所属村集体经济组织」之类的字段，它就会出现在建档表单里。"
            }
            action={
              kw.trim() ? (
                <Button size="sm" variant="outline" onClick={() => { setKwInput(""); setKw(""); }}>
                  清空搜索
                </Button>
              ) : (
                <Button size="sm" disabled={!editable} onClick={() => setForm(partyFieldForm())}>
                  {editable ? <PlusIcon /> : <LockIcon />}
                  新建字段
                </Button>
              )
            }
          />
        }
        toolbar={
          <span className="text-xs text-muted-foreground">
            {kw.trim()
              ? `筛出 ${shown.length} / 共 ${rows.length} 个字段`
              : `共 ${rows.length} 个字段，${rows.filter((r) => r.is_active === 1).length} 个启用中`}
          </span>
        }
      />

      <Dialog open={form !== null} onOpenChange={(v) => !v && setForm(null)}>
        <DialogContent className="max-w-[560px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form?.id == null ? "新增档案字段" : `编辑字段「${form?.label}」`}</DialogTitle>
            <DialogDescription className="text-xs">
              字段名会同时出现在建档表单、详情页、档案列表表头和导出的 CSV 表头，写短一点、写现场人看得懂的说法。
            </DialogDescription>
          </DialogHeader>
          {form && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="字段名称 *" error={labelErr || undefined}>
                <Input value={form.label} onChange={(e) => patch({ label: e.target.value })} aria-invalid={labelErr ? true : undefined} className="text-sm" placeholder="所属村集体经济组织" />
              </Field>
              <Field label="填写控件">
                <Choose
                  aria-label="填写控件"
                  value={form.data_type}
                  onChange={(v) => patch({ data_type: v })}
                  options={(Object.keys(PARTY_FIELD_TYPE) as PartyFieldType[]).map((k) => ({ value: k, label: PARTY_FIELD_TYPE[k] }))}
                />
              </Field>
              <div className="flex flex-col gap-1.5 text-xs text-muted-foreground sm:col-span-2">
                <span>出现在哪些档案上 *</span>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {(Object.keys(PARTY_TYPE) as PartyType[]).map((t) => (
                    <Label key={t} className="flex items-center gap-1.5 font-normal">
                      <Checkbox checked={form.partyTypes.includes(t)} onCheckedChange={() => toggleType(t)} aria-label={PARTY_TYPE[t]} />
                      {PARTY_TYPE[t]}
                    </Label>
                  ))}
                </div>
                {typesErr && <span className="text-destructive">{typesErr}</span>}
              </div>
              {hasUnit(form.data_type) && (
                <Field label="单位（选填）" error={unitErr || undefined}>
                  <Input value={form.unit} onChange={(e) => patch({ unit: e.target.value })} aria-invalid={unitErr ? true : undefined} className="text-sm" placeholder="亩 / 公斤 / 袋" />
                </Field>
              )}
              <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} placeholder="留空排到末尾" />
              {hasDict(form.data_type) && (
                <Field label="下拉候选（一行一个，可留空）" className="sm:col-span-2">
                  <Textarea
                    rows={4}
                    value={form.dictText}
                    onChange={(e) => patch({ dictText: e.target.value })}
                    className="text-sm"
                    placeholder={"第一集体经济组织\n第二集体经济组织"}
                  />
                  <span className="text-[11px] text-muted-foreground">
                    留空＝这一格变成可以现填现造的下拉；已存的档案值不会因为以后删了某个候选而丢掉。
                  </span>
                </Field>
              )}
              {/* 说明（0044）：建档表单那一格的提示文案直接吃它，所以这里写的就是磅员看到的 */}
              <Field label="描述（选填，会显示成建档时那一格的提示）" error={descErr || undefined} className="sm:col-span-2">
                <Textarea
                  rows={2}
                  value={form.description}
                  onChange={(e) => patch({ description: e.target.value })}
                  aria-invalid={descErr ? true : undefined}
                  className="text-sm"
                  placeholder="本户自种加流转的合计面积，按流转合同上的数填"
                />
                <span className="text-[11px] text-muted-foreground">
                  写给填档案的人看：这一栏该填什么、按什么口径填。留空就没有提示。
                </span>
              </Field>
              <Label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch checked={form.required} onCheckedChange={(v) => patch({ required: v === true })} aria-label="建档必填" />
                建档必填（只拦档案表单，不影响过磅与结算）
              </Label>
              <Label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用字段" />
                启用（停用后不再出现在表单里，已填的值保留）
              </Label>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setForm(null)}>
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
            <DialogTitle className="text-sm">删除字段</DialogTitle>
            <DialogDescription className="text-xs">
              将从档案表单中移除
              {pendingDelete ? <span className="font-medium"> 「{pendingDelete.label}」</span> : null}。
              {pendingUsed > 0 ? (
                <>
                  这个字段目前已被 <span className="font-medium tnum">{pendingUsed}</span> 张档案填写，删除会
                  <span className="font-medium"> 连带清掉这些格里的值</span>，且不可撤销。
                </>
              ) : (
                "这个字段还没有任何档案填过。"
              )}
              只是暂时不想用它，请改用「停用」——停用保留数据、也随时能再启用。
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
              {del.isPending ? "删除中…" : pendingUsed > 0 ? `确认删除并清空 ${pendingUsed} 档` : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ---------------------------------------------------------------- 品种分类 */

/** 一条品种分类的编辑态。排序号留空＝排到末尾（后端算 MAX+1，前端不抢号）。 */
interface VarietyCategoryForm {
  id: number | null;
  name: string;
  sortOrder: string;
  active: boolean;
}

/**
 * 品种分类维护（03 §9.30）。这是「类别」这一级的可维护候选清单：站长在这里增删改停用类别，
 * 品种在「品种与指标」的「类别」下拉里选到这里维护的名字。两级即「类别（上级）→ 品种（叶子）」，
 * 报表按类别文本 roll-up。与等级字典同构：品种存的是类别文本本身，删字典行不动历史、票面照旧。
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
      <SectionBar note="这是「类别」这一级的候选清单（如 苹果 / 主粮）。品种在「品种与指标」的「类别」里选到这里维护的名字，多品种时报表按类别汇总。停用或删除都不影响历史单据与票面（品种存的是类别文本本身）。" />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能维护品种分类。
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
        empty={<EmptyState title="还没有分类" description="建一个上级分类（如 苹果），再到品种里把子品种归进去。" />}
      />

      <Dialog open={form !== null} onOpenChange={(v) => !v && setForm(null)}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form?.id == null ? "新增分类" : `编辑分类「${form?.name}」`}</DialogTitle>
            <DialogDescription className="text-xs">类别名就是品种「类别」下拉里能选到的那一项，落库是文本本身。排序号决定下拉与报表汇总行的先后。</DialogDescription>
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
                启用（停用后不再出现在品种「类别」下拉候选里）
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
              历史单据与票面存的是品种原来那串类别文本，删除字典行不动它们；只是以后品种「类别」下拉里不再出现这个候选。需要留档请改用「停用」。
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

/* ---------------------------------------------------------------- 品种等级 */

/** 一条品种等级的编辑态。排序号留空＝排到本品种末尾（后端算 MAX+1，前端不抢号）。 */
interface VarietyGradeForm {
  id: number | null;
  varietyId: number;
  name: string;
  sortOrder: string;
  active: boolean;
}

/**
 * 品种等级维护（03 §9.29）。等级从前写死成全局 5 档，这里改成"每个品种各定一套"：
 * 红枣可加通货/混枣，非粮品类建自己的品种后各配各的。选品种 → 列等级 → 增删改停用。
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
      <SectionBar note="等级按品种各定一套：红枣可加通货/混枣，非粮品类各配各的。停用或删除都不影响历史单据与价目（存的是那串文本本身）。" />
      {!editable && (
        <CallOut tone="neutral" title="当前岗位只能查看">
          需要站长岗位才能维护品种等级。
        </CallOut>
      )}
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground">品种</span>
        <Choose
          aria-label="选择品种"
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
        <EmptyState title="还没有品种" description="先建品种才能配置等级。" />
      ) : (
        <DataTable
          columns={columns}
          rows={group}
          rowKey={(g) => g.id}
          rowClassName={(g) => (g.is_active === 1 ? undefined : "text-muted-foreground")}
          empty={
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">
              该品种还没有等级。点「新增等级」添加，例如通货、混枣。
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
                启用（停用后不再出现在该品种的等级下拉里）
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
              历史单据与价目存的是那串等级文本本身，删除不影响它们，只是以后该品种下拉里不再出现。需要留档请改用「停用」。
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

/* ---------------------------------------------------------------- 参数 */

function SettingsSection() {
  const { data: rows = [] } = useSettings();
  const can = useSession((s) => s.can);
  const queryClient = useQueryClient();
  const editable = can("setting.write");

  const groups = useMemo(() => {
    const map = new Map<AppSetting["group"], AppSetting[]>();
    for (const s of rows) map.set(s.group, [...(map.get(s.group) ?? []), s]);
    return Array.from(map.entries());
  }, [rows]);

  const save = useMutation<{ rows: unknown; verify: PrintVerify | null }, Error, { key: string; value: string }>({
    mutationFn: async (v) => {
      // 只有"会把单据打到热敏机"的选项需要验一次，改联数这种不必拿设备状态卡用户
      const verify = needsPrintVerify(v.key, v.value) ? await verifyReceiptPrinter() : null;
      const rows = await api.saveSetting(v.key, v.value, actorId(), verify);
      return { rows, verify };
    },
    onSuccess: ({ verify }, v) => {
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
      void queryClient.invalidateQueries({ queryKey: ["audits"] });
      if (verify?.mode === "none") {
        toast.warning(`${v.key} 已保存，但${verify.message}`);
      } else if (verify) {
        toast.success(`${v.key} 已保存（联机测试通过：${verify.message}）`);
      }
    },
    // 门禁拒绝时必须把原因原样递到眼前，只说"保存失败"会让人以为软件坏了
    onError: (e: Error) => toast.error(e.message),
  });

  if (!editable) {
    return (
      <CallOut tone="neutral" title="站点参数只读">
        需要站长岗位才能改参数，改动会立刻影响正在进行的过磅作业。
      </CallOut>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <SectionBar note="日对账对不上时，先回这里核对参数有没有被改过。" />
      {groups.map(([group, items]) => (
        <Card key={group} size="sm" className="gap-0 p-0">
          <CardHeader className="items-center px-3 py-2">
            <CardTitle className="text-sm font-semibold">{SETTINGS_GROUP[group]}</CardTitle>
            <CardAction>
              <span className="text-xs text-muted-foreground">{items.length} 项</span>
            </CardAction>
          </CardHeader>
          <CardContent className="p-0">
          <ul className="divide-y">
            {items.map((s) => (
              <SettingRow key={s.key} s={s} onSave={(v) => save.mutate({ key: s.key, value: v })} busy={save.isPending} />
            ))}
          </ul>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function SettingRow({ s, onSave, busy }: { s: AppSetting; onSave: (value: string) => void; busy: boolean }) {
  const [draft, setDraft] = useState(s.value);
  const dirty = draft !== s.value;

  return (
    <li className="flex flex-wrap items-center gap-3 px-3 py-2.5">
      <div className="min-w-[14rem] flex-1">
        <p className="text-sm">{s.label}</p>
        <p className="tnum text-[11px] text-muted-foreground">{s.key}</p>
        {s.hint && <p className="text-xs text-muted-foreground">{s.hint}</p>}
      </div>
      <div className="flex items-center gap-2">
        {s.kind === "bool" ? (
          <Switch
            checked={draft === "true" || draft === "1"}
            disabled={busy}
            aria-label={s.label}
            onCheckedChange={(v) => {
              const next = v === true ? "true" : "false";
              setDraft(next);
              onSave(next);
            }}
          />
        ) : s.kind === "warehouse" ? (
          <WarehouseSettingChoose label={s.label} value={draft} busy={busy} onPick={(v) => { setDraft(v); onSave(v); }} />
        ) : s.kind === "select" && s.options ? (
          <Choose
            aria-label={s.label}
            className="w-44"
            value={draft}
            disabled={busy}
            onChange={(v) => {
              setDraft(v);
              onSave(v);
            }}
            options={s.options.map((o) => ({ value: o.value, label: o.label }))}
          />
        ) : s.kind === "number" ? (
          <KeypadInput
            aria-label={s.label}
            value={draft}
            onChangeValue={setDraft}
            keys={digitKeys()}
            columns={6}
            maxLength={8}
            toggleLabel="数字"
            disabled={busy}
            inputMode="numeric"
            className="w-56"
            inputClassName="tnum h-8 text-sm"
          />
        ) : (
          <Input
            value={draft}
            disabled={busy}
            aria-label={s.label}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && dirty) onSave(draft);
            }}
            className="tnum h-8 w-44 text-sm"
          />
        )}
        {dirty && (
          <Button size="xs" onClick={() => onSave(draft)} disabled={busy}>
            保存
          </Button>
        )}
      </div>
    </li>
  );
}

/* ---------------------------------------------------------------- 公共壳 */

/**
 * 「制单默认仓房」的下拉（迁移 0018）。
 *
 * 目录里其它 select 的候选是写死的话术，这一项的候选是仓房档案本身——站长在
 * 「仓房与货位」里增删改，这里就得跟着变，所以按 kind="warehouse" 现取现列。
 * 库里存的 id 若已停用/删除，补一条写破原因的占位项：下拉静默吞掉真值、显示回
 * 「不预设」，会让人以为参数被谁改了。
 */
function WarehouseSettingChoose({
  label,
  value,
  busy,
  onPick,
}: {
  label: string;
  value: string;
  busy: boolean;
  onPick: (v: string) => void;
}) {
  const { data: warehouses = [] } = useWarehouses();
  const options = warehouses
    .filter((w) => w.is_active !== 0)
    .map((w) => ({ value: String(w.id), label: w.name }));
  if (value && !options.some((o) => o.value === value)) {
    options.unshift({ value, label: `仓房 #${value}（已停用或删除）` });
  }
  return (
    <Choose
      aria-label={label}
      className="w-44"
      value={value}
      disabled={busy}
      onChange={onPick}
      options={[{ value: "", label: "不预设（制单时再选）" }, ...options]}
    />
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

/**
 * 配置表单里的数字项：点一下出一个数字，不必敲键盘。
 *
 * 标题走 `span` 而不套 `Field`（`<Label>`）：软键盘那颗展开按钮嵌在 label 里会被浏览器
 * 当成"点标签聚焦输入框"，反而把游标从刚点的键上抢走。控件自己带 `aria-label` 补名称。
 */
function DecimalField({
  label,
  value,
  onChange,
  decimal = false,
  maxLength = 8,
  placeholder,
  error,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
  /** 百分比、单价这类带小数的给 true；位数、份数、容量这类整数不给小数点键 */
  decimal?: boolean;
  maxLength?: number;
  placeholder?: string;
  /** 校验失败：数字框红框 + 紧贴其下的红字提示 */
  error?: string;
}) {
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      <span>{label}</span>
      <KeypadInput
        aria-label={label}
        aria-invalid={error ? true : undefined}
        value={value}
        onChangeValue={onChange}
        keys={digitKeys({ decimalPoint: decimal })}
        columns={6}
        maxLength={maxLength}
        toggleLabel="数字"
        inputMode={decimal ? "decimal" : "numeric"}
        autoComplete="off"
        placeholder={placeholder}
        inputClassName="tnum text-sm"
      />
      {error && <span className="text-destructive">{error}</span>}
    </div>
  );
}
