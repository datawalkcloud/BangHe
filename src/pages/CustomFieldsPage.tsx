/**
 * 自定义字段（03 §9.31 / §9.32，迁移 0043/0044 建表、0045 泛化成按对象分）。
 *
 * 左侧按**对象**分（照云效「项目 / 工作项」那层结构），右侧是所选对象的字段表。
 * 本轮只有「农户单位」接通：其余对象在 `masters.rs::CUSTOM_FIELD_ENTITIES` 里 `enabled=false`，
 * 这里灰显不可点。之所以宁可列出来也不藏起来——现场一看就明白"这套机制是按对象设计的"，
 * 而不是一个只给农户用的孤立开关；但灰显项一律不给写入口，否则就做出
 * "字段建了、值没人写也没人读"的空壳对象。
 *
 * 一处定义跟着五个消费者走：建档表单、档案详情、档案列表、收购台账 CSV、小票模板变量
 * （`{{cf:<id>}}`，票面接入规矩见 05 §9.1）。
 */
import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LockIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { CustomField, CustomFieldEntity } from "@/mock/types";
import type { CustomFieldType, PartyType } from "@/lib/constants";
import { CUSTOM_FIELD_TYPE, PARTY_TYPE } from "@/lib/constants";
import { useCustomFieldEntities, useCustomFields, useCustomFieldValueRows, useStaff } from "@/hooks/useLookups";
import { actorId, useSession } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { DecimalField } from "@/components/business/NumField";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { PAGE_CARD, CallOut, EmptyState, PageHeader } from "@/components/business/layout";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "cn";

/** 通用字段格：标签 + 控件 + 校验失败时紧贴其下的红字 */
function Field({ label, error, className, children }: { label: string; error?: string; className?: string; children: ReactNode }) {
  return (
    <Label className={cn("flex flex-col gap-1 text-xs text-muted-foreground", className)}>
      {label}
      {children}
      {error && <span className="text-destructive">{error}</span>}
    </Label>
  );
}

/**
 * 一条字段的编辑态。`dictText` 是「一行一个候选」的原始文本，保存时才拆成数组——
 * 站长要的是能一行行往下敲，不是拼 JSON 字符串。
 */
interface CustomFieldForm {
  id: number | null;
  label: string;
  data_type: CustomFieldType;
  unit: string;
  dictText: string;
  scopeValues: string[];
  required: boolean;
  sortOrder: string;
  active: boolean;
  /** 这栏该填什么的说明（0044），表单那一格的提示文案吃它 */
  description: string;
}

function fieldForm(f?: CustomField): CustomFieldForm {
  if (!f) {
    // 新建默认只勾农户身份：这一轮的现场诉求就是农户档案，别一上来把五类全勾上
    return { id: null, label: "", data_type: "text", unit: "", dictText: "", scopeValues: ["farmer"], required: false, sortOrder: "", active: true, description: "" };
  }
  return {
    id: f.id,
    label: f.label,
    data_type: f.data_type,
    unit: f.unit ?? "",
    dictText: f.dict_values.join("\n"),
    scopeValues: [...f.scope_values],
    required: f.required === 1,
    sortOrder: String(f.sort_order),
    active: f.is_active === 1,
    description: f.description ?? "",
  };
}

/** 类型换了之后哪些输入项还有意义：只有数字带单位、只有下拉带候选 */
const hasUnit = (t: CustomFieldType) => t === "number";
const hasDict = (t: CustomFieldType) => t === "select";

/**
 * 范围（`scope_values`）的可选值按对象取。本轮只有 `party`，认 §9.6 五类身份；
 * 接新对象时在这里加一项，并把后端 `save_custom_field` 的值域校验一起补上——
 * 两边只改一处就会出现"界面能勾、保存被拒"或反过来。
 */
const SCOPE_OPTIONS: Partial<Record<CustomFieldEntity, { value: string; label: string }[]>> = {
  party: (Object.keys(PARTY_TYPE) as PartyType[]).map((k) => ({ value: k, label: PARTY_TYPE[k] })),
};

export function CustomFieldsPage() {
  const { data: entities = [] } = useCustomFieldEntities();
  const [entity, setEntity] = useState<CustomFieldEntity>("party");
  const active = entities.find((e) => e.code === entity) ?? { code: entity, label: "农户单位", scope_hint: "", enabled: true };

  const { data: rows = [] } = useCustomFields(entity);
  const { data: valueRows = [] } = useCustomFieldValueRows(entity);
  const { data: staff = [] } = useStaff();
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [form, setForm] = useState<CustomFieldForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<CustomField | null>(null);
  /**
   * 搜索框的输入态与**已提交**的查询词分开存：占位写的是「回车查询」，就得按回车才过滤。
   * 边打字边过滤看着更跟手，但字段名里出现「面」这种单字会把列表闪成看不懂的样子，
   * 而且与「农户与单位」那页的关键字框行为不一致——同一仓库里两处搜索不该一种即时、一种回车。
   */
  const [kwInput, setKwInput] = useState("");
  const [kw, setKw] = useState("");
  const patch = (p: Partial<CustomFieldForm>) => setForm((f) => (f ? { ...f, ...p } : f));

  /** 创建人显示名：与价目表制单人同一做法，库里只存 id，姓名现查 */
  const staffName = (id: number | null) => (id == null ? "--" : (staff.find((u) => u.id === id)?.display_name ?? `#${id}`));

  const shown = useMemo(() => {
    const ordered = rows.slice().sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    const q = kw.trim().toLowerCase();
    if (!q) return ordered;
    return ordered.filter((f) => `${f.label} ${f.description ?? ""}`.toLowerCase().includes(q));
  }, [rows, kw]);

  /** 字段用侧（表单/详情/列表/CSV/小票）共用这几份缓存，改完一起失效 */
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["custom-fields"] });
    void queryClient.invalidateQueries({ queryKey: ["custom-field-values"] });
    void queryClient.invalidateQueries({ queryKey: ["parties"] });
    void queryClient.invalidateQueries({ queryKey: ["party"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  /** 每个字段已被多少行填过：删除要连带清掉这些格，先把数摊出来给人看 */
  const usedBy = useMemo(() => {
    const m = new Map<number, Set<number>>();
    for (const v of valueRows) {
      if (!m.has(v.field_id)) m.set(v.field_id, new Set());
      m.get(v.field_id)!.add(v.entity_id);
    }
    return m;
  }, [valueRows]);

  const save = useMutation({
    mutationFn: () =>
      api.saveCustomField({
        id: form?.id ?? undefined,
        entity,
        operator_id: actorId(),
        label: (form?.label ?? "").trim(),
        data_type: (form?.data_type ?? "text") as CustomFieldType,
        unit: (form?.unit ?? "").trim() || null,
        dict_values: hasDict(form?.data_type as CustomFieldType)
          ? (form?.dictText ?? "").split(/[\n,，]/).map((s) => s.trim()).filter(Boolean)
          : [],
        scope_values: form?.scopeValues ?? [],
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
    mutationFn: (id: number) => api.deleteCustomField({ id, operator_id: actorId() }),
    onSuccess: (f) => {
      toast.success(`已删除字段「${f.label}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  /**
   * 列序照云效那张表：字段名 → 类型 → 范围 → 描述 → 创建人 → 创建时间 → 已填 → 操作。
   *
   * 两处按本仓库实情调整，不是漏抄：
   *  · 「单位 / 候选」不单列，折进类型那一格当后缀（`数字 · 亩`、`下拉选择 · 3 项`）——
   *    它是类型的附庸，单开一列会把另外几列挤到看不全。
   *  · 不排「排序」列：表体本就按 sort_order 出，行序就是答案，再摆一个数字是重复信息。
   *  · 留「范围」与「已填」：前者决定字段出现在哪些行的表单上，后者是删除前那个
   *    不可逆操作的影响面（云效没有这两列，因为它不按子集分档、也不靠这个数拦删除）。
   */
  const scopeLabel = (f: CustomField) => {
    const opts = SCOPE_OPTIONS[f.entity];
    if (!opts) return f.scope_values.join("、");
    return f.scope_values.map((v) => opts.find((o) => o.value === v)?.label ?? v).join("、");
  };

  const columns: Column<CustomField>[] = [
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
            {CUSTOM_FIELD_TYPE[f.data_type] ?? f.data_type}
            {suffix && <span className="ml-1 text-xs">· {suffix}</span>}
          </span>
        );
      },
      sortValue: (f) => f.data_type,
    },
    {
      key: "scope",
      header: active.scope_hint ? "适用范围" : "范围",
      cell: (f) => <span className="text-xs text-muted-foreground">{scopeLabel(f)}</span>,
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
      cell: (f) => <span className="tnum">{usedBy.get(f.id)?.size ?? 0} 条</span>,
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
              setForm(fieldForm(f));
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
  const scopeErr = form && form.scopeValues.length === 0 ? "至少勾一项范围" : "";
  const unitErr = form && hasUnit(form.data_type) && form.unit.trim().length > 8 ? "单位太长（≤8 字）" : "";
  const descErr = form && form.description.trim().length > 120 ? "说明太长（≤120 字）" : "";
  const hasErr = !!(labelErr || scopeErr || unitErr || descErr);
  const pendingUsed = pendingDelete ? (usedBy.get(pendingDelete.id)?.size ?? 0) : 0;

  const toggleScope = (v: string) =>
    setForm((f) =>
      f ? { ...f, scopeValues: f.scopeValues.includes(v) ? f.scopeValues.filter((x) => x !== v) : [...f.scopeValues, v] } : f,
    );

  const scopeOptions = SCOPE_OPTIONS[entity] ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="自定义字段"
        description="给各类档案加自己的栏。停用只是从表单里拿掉，已填的值照旧保留、可导出；删除会连带清掉这些格。"
        actions={
          <>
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
              aria-label="搜索字段"
              className="h-8 w-64 text-sm"
            />
            <Button size="sm" disabled={!editable || !active.enabled} onClick={() => setForm(fieldForm())}>
              {editable ? <PlusIcon /> : <LockIcon />}
              新建
            </Button>
          </>
        }
      />
      <div className="flex min-h-0 flex-1">
        {/*
          左侧对象列表（照云效「项目 / 工作项」那层）。用原生 button + aria-current 而不是
          路由链接：对象只是本页的一个筛选维度，切换不该产生历史记录、也不该改 URL——
          站长从侧栏进来永远先看农户单位，要跳别的对象点一下就够。
        */}
        <nav aria-label="对象" className="w-44 shrink-0 border-r p-2">
          <p className="px-2 py-1 text-xs text-muted-foreground">对象</p>
          <ul className="flex flex-col gap-0.5">
            {entities.map((e) => (
              <li key={e.code}>
                <button
                  type="button"
                  onClick={() => {
                    if (!e.enabled) return;
                    setEntity(e.code as CustomFieldEntity);
                    // 换对象等于换一套字典，搜索词留着会让人以为新对象也没字段
                    setKwInput("");
                    setKw("");
                  }}
                  aria-current={entity === e.code ? "true" : undefined}
                  aria-disabled={!e.enabled || undefined}
                  title={e.enabled ? undefined : "该对象还不能加自定义字段"}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-sm",
                    entity === e.code ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted",
                    !e.enabled && "cursor-not-allowed text-muted-foreground hover:bg-transparent",
                  )}
                >
                  <span className="min-w-0 truncate">{e.label}</span>
                  {!e.enabled && <span className="shrink-0 text-[10px] text-muted-foreground">暂未开放</span>}
                </button>
              </li>
            ))}
          </ul>
        </nav>

        <div className={cn(PAGE_CARD, "flex min-w-0 flex-1 flex-col gap-3")}>
          {!active.enabled ? (
            <CallOut tone="neutral" title={`「${active.label}」还不能加自定义字段`}>
              这个对象的表单与导出还没接上字段值，先列在这里是为了说明这套机制按对象分。接通要同时改后端写入/读取与界面，
              只加列表项会做出「字段建了、值没人写」的空壳。
            </CallOut>
          ) : (
            <>
              {!editable && (
                <CallOut tone="neutral" title="当前岗位只能查看">
                  需要站长岗位才能维护自定义字段。
                </CallOut>
              )}
              <DataTable
                columns={columns}
                rows={shown}
                rowKey={(f) => f.id}
                rowClassName={(f) => (f.is_active === 1 ? undefined : "text-muted-foreground")}
                empty={
                  <EmptyState
                    title={kw.trim() ? `没有名字含「${kw.trim()}」的字段` : `「${active.label}」还没有自定义字段`}
                    description={
                      kw.trim()
                        ? "换个词，或清空搜索框看全部。"
                        : `目前只有内置那几格。加一个「所属村集体经济组织」之类的字段，它就会出现在${active.label}的表单里。`
                    }
                    action={
                      kw.trim() ? (
                        <Button size="sm" variant="outline" onClick={() => { setKwInput(""); setKw(""); }}>
                          清空搜索
                        </Button>
                      ) : (
                        <Button size="sm" disabled={!editable} onClick={() => setForm(fieldForm())}>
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
            </>
          )}
        </div>
      </div>

      <Dialog open={form !== null} onOpenChange={(v) => !v && setForm(null)}>
        <DialogContent className="max-w-[560px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{form?.id == null ? `新增字段 · ${active.label}` : `编辑字段「${form?.label}」`}</DialogTitle>
            <DialogDescription className="text-xs">
              字段名会同时出现在表单、详情页、列表表头、导出的 CSV 表头与小票上，写短一点、写现场人看得懂的说法。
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
                  options={(Object.keys(CUSTOM_FIELD_TYPE) as CustomFieldType[]).map((k) => ({ value: k, label: CUSTOM_FIELD_TYPE[k] }))}
                />
              </Field>
              <div className="flex flex-col gap-1.5 text-xs text-muted-foreground sm:col-span-2">
                <span>{active.scope_hint || "适用范围"} *</span>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {scopeOptions.map((o) => (
                    <Label key={o.value} className="flex items-center gap-1.5 font-normal">
                      <Checkbox checked={form.scopeValues.includes(o.value)} onCheckedChange={() => toggleScope(o.value)} aria-label={o.label} />
                      {o.label}
                    </Label>
                  ))}
                </div>
                {scopeErr && <span className="text-destructive">{scopeErr}</span>}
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
                    留空＝这一格变成可以现填现造的下拉；已存的值不会因为以后删了某个候选而丢掉。
                  </span>
                </Field>
              )}
              {/* 说明（0044）：表单那一格的提示文案直接吃它，所以这里写的就是操作员看到的 */}
              <Field label="描述（选填，会显示成表单里那一格的提示）" error={descErr || undefined} className="sm:col-span-2">
                <Textarea
                  rows={2}
                  value={form.description}
                  onChange={(e) => patch({ description: e.target.value })}
                  aria-invalid={descErr ? true : undefined}
                  className="text-sm"
                  placeholder="本户自种加流转的合计面积，按流转合同上的数填"
                />
                <span className="text-[11px] text-muted-foreground">写给填的人看：这一栏该填什么、按什么口径填。留空就没有提示。</span>
              </Field>
              <Label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch checked={form.required} onCheckedChange={(v) => patch({ required: v === true })} aria-label="建档必填" />
                建档必填（只拦表单，不影响过磅与结算）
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
              将从「{active.label}」的表单中移除
              {pendingDelete ? <span className="font-medium"> 「{pendingDelete.label}」</span> : null}。
              {pendingUsed > 0 ? (
                <>
                  这个字段目前已被 <span className="font-medium tnum">{pendingUsed}</span> 条记录填写，删除会
                  <span className="font-medium"> 连带清掉这些格里的值</span>，且不可撤销。
                </>
              ) : (
                "这个字段还没有任何记录填过。"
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
              {del.isPending ? "删除中…" : pendingUsed > 0 ? `确认删除并清空 ${pendingUsed} 条` : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
