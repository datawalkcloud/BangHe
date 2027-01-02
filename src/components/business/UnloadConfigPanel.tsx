import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { can } from "@/store/session";
import {
  FEE_CALC_UNIT, FEE_DOC_KIND, FEE_DOC_KIND_ORDER, feeScopeCanonical, feeScopeHas, feeScopeLabel,
  type FeeCalcUnit, type FeeDocKind, type FeeItem, type FeeItemSaveInput, type FeePayer,
} from "@/lib/fee-types";
import { CallOut, EmptyState } from "@/components/business/layout";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Choose } from "@/components/business/Choose";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { cn } from "cn";

type Form = FeeItemSaveInput & { expected_updated_at: string | null };
type HeaderAction = { label: string; onClick: () => void; disabled?: boolean };

const emptyForm = (): Form => ({
  id: null, code: "", name: "", doc_scope: "inbound", calc_unit: "ton_net", default_rate_fen: null,
  default_payer: "station", required_on_create: 0, required_on_confirm: 1, allow_exempt: 1, enabled: 1,
  sort_order: 0, remark: "", expected_updated_at: null,
});

function fromRow(r: FeeItem): Form {
  return {
    id: r.id, code: r.code, name: r.name, doc_scope: r.doc_scope, calc_unit: r.calc_unit,
    default_rate_fen: r.default_rate_fen, default_payer: r.default_payer,
    required_on_create: r.required_on_create, required_on_confirm: r.required_on_confirm,
    allow_exempt: r.allow_exempt, enabled: r.enabled, sort_order: r.sort_order,
    remark: r.remark ?? "", expected_updated_at: r.updated_at,
  };
}

/** 人工费用 → 费用项目：卸货费 / 拉货司机费 / 装车费等全部在这里由用户自己新增与启停。 */
export function FeeItemsTab({ bindAction }: { bindAction: (a: HeaderAction | null) => void }) {
  const qc = useQueryClient();
  const editable = can("fee.manage");
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<Form>(emptyForm);
  const listQ = useQuery({ queryKey: ["fees", "items", "all"], queryFn: () => api.feeItemList() });
  const rows = listQ.data ?? [];

  useEffect(() => {
    bindAction({ label: "新增费用项目", disabled: !editable, onClick: () => { setForm(emptyForm()); setOpen(true); } });
    return () => bindAction(null);
  }, [bindAction, editable]);

  const save = useMutation({
    mutationFn: () => api.feeItemSave({
      ...form,
      code: form.code.trim(), name: form.name.trim(),
      remark: form.remark?.trim() || null,
      default_rate_fen: form.default_rate_fen && form.default_rate_fen > 0 ? Math.round(form.default_rate_fen) : null,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["fees"] });
      toast.success("费用项目已保存");
      setOpen(false);
    },
    onError: (e: Error) => toast.error(e.message || "保存失败"),
  });

  const columns: Column<FeeItem>[] = [
    { key: "name", header: "费用项目", cell: (r) => <div><div className="font-medium">{r.name}</div><div className="tnum text-xs text-muted-foreground">{r.code}</div></div> },
    { key: "scope", header: "适用流程", cell: (r) => feeScopeLabel(r.doc_scope) || r.doc_scope },
    { key: "unit", header: "计费单位", cell: (r) => FEE_CALC_UNIT[r.calc_unit] },
    { key: "default_rate", header: "默认单价", align: "right", cell: (r) => r.default_rate_fen == null ? "—" : <span className="tnum">{(r.default_rate_fen / 100).toFixed(2)} 元</span> },
    { key: "create", header: "建单必填", cell: (r) => r.required_on_create === 1 ? <ToneBadge tone="warning">必填</ToneBadge> : <span className="text-muted-foreground">否</span> },
    { key: "confirm", header: "结算前必填", cell: (r) => r.required_on_confirm === 1 ? "是" : <span className="text-muted-foreground">否</span> },
    { key: "exempt", header: "允许免收", cell: (r) => r.allow_exempt === 1 ? "是" : <span className="text-muted-foreground">否</span> },
    { key: "enabled", header: "状态", cell: (r) => <ToneBadge tone={r.enabled === 1 ? "success" : "neutral"}>{r.enabled === 1 ? "启用" : "停用"}</ToneBadge> },
    {
      key: "act", header: "操作", align: "right", cell: (r) => (
        <Button size="xs" variant="ghost" disabled={!editable} onClick={() => { setForm(fromRow(r)); setOpen(true); }}>编辑</Button>
      ),
    },
  ];

  return (
    <>
      <p className="text-xs text-muted-foreground">
        新增一个费用项目（如「拉货司机费」「装车费」）即可在入库/出库单中使用：设置适用单据、计费单位、默认单价、默认承担方与「建单必填」。勾选建单必填后，适用该方向的入库/出库单制单时都必须先选定收款对象或免收。停用只挡新登记，历史记录与付款保留。
      </p>
      {!editable && <CallOut tone="info" title="当前岗位只读">维护费用项目需要「人工费用管理（fee.manage）」权限。</CallOut>}
      <DataTable columns={columns} rows={rows} rowKey={(r) => r.id} loading={listQ.isLoading}
        empty={<EmptyState title="还没有费用项目" description="新增第一个费用项目后，入库/出库单据即可按项目登记费用。" />} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{form.id ? "编辑费用项目" : "新增费用项目"}</DialogTitle>
            <DialogDescription>保存后立即对新建/在途单据生效；停用只挡新登记，历史记录与付款保留。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5"><Label>名称</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如：拉货司机费" /></div>
              <div className="space-y-1.5"><Label>编码（站内唯一）</Label><Input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="如 driver_fee" /></div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label>适用流程（可多选）</Label>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-md border px-3 py-2">
                  {FEE_DOC_KIND_ORDER.map((k) => (
                    <label key={k} className="flex cursor-pointer items-center gap-1.5 text-sm">
                      <Checkbox
                        checked={feeScopeHas(form.doc_scope, k)}
                        disabled={!editable || save.isPending}
                        onCheckedChange={(on) => {
                          const next = new Set<FeeDocKind>(FEE_DOC_KIND_ORDER.filter((x) => feeScopeHas(form.doc_scope, x)));
                          if (on) next.add(k); else next.delete(k);
                          setForm({ ...form, doc_scope: feeScopeCanonical([...next]) });
                        }}
                      />
                      {FEE_DOC_KIND[k]}
                    </label>
                  ))}
                  {form.doc_scope === "" && <span className="text-xs text-destructive">至少勾选一个流程</span>}
                </div>
              </div>
              <div className="space-y-1.5">
                <Label>计费单位</Label>
                <Choose<FeeCalcUnit> value={form.calc_unit} onChange={(v) => setForm({ ...form, calc_unit: v })}
                  options={(Object.keys(FEE_CALC_UNIT) as FeeCalcUnit[]).map((k) => ({ value: k, label: FEE_CALC_UNIT[k] }))} />
              </div>
              <div className="space-y-1.5">
                <Label>默认单价（元，可空）</Label>
                <Input type="number" min={0} step="0.01"
                  value={form.default_rate_fen == null ? "" : form.default_rate_fen / 100}
                  placeholder="留空则需配费率规则"
                  onChange={(e) => setForm({ ...form, default_rate_fen: e.target.value === "" ? null : Math.round(Number(e.target.value) * 100) })} />
              </div>
              <div className="space-y-1.5">
                <Label>默认承担方</Label>
                <Choose<FeePayer> value={form.default_payer} onChange={(v) => setForm({ ...form, default_payer: v })}
                  options={[{ value: "station", label: "粮站承担" }, { value: "counterparty", label: "对方承担（入库从粮款扣）" }]} />
              </div>
              <div className="space-y-1.5"><Label>排序（小在前）</Label><Input type="number" value={form.sort_order} onChange={(e) => setForm({ ...form, sort_order: Number(e.target.value) || 0 })} /></div>
              <div className="space-y-1.5"><Label>备注</Label><Input value={form.remark ?? ""} onChange={(e) => setForm({ ...form, remark: e.target.value })} /></div>
            </div>
            <div className="grid gap-2 rounded-md border p-3 sm:grid-cols-2">
              <SwitchRow title="建单必填" desc="新建入库/出库单时必须先选收款对象（或免收）才能制单取号" checked={form.required_on_create === 1} onChange={(v) => setForm({ ...form, required_on_create: v ? 1 : 0 })} />
              <SwitchRow title="结算前必填" desc="结算（入库）/ 完成出库（出库）前必须已登记收款对象或免收" checked={form.required_on_confirm === 1} onChange={(v) => setForm({ ...form, required_on_confirm: v ? 1 : 0 })} />
              <SwitchRow title="允许免收" desc="允许选择「免收（无费用）」，例如卸货费可由农户自理" checked={form.allow_exempt === 1} onChange={(v) => setForm({ ...form, allow_exempt: v ? 1 : 0 })} />
              <SwitchRow title="启用" desc="停用只挡新登记，历史记录与付款保留" checked={form.enabled === 1} onChange={(v) => setForm({ ...form, enabled: v ? 1 : 0 })} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>取消</Button>
            <Button disabled={save.isPending || !form.name.trim() || !form.code.trim() || !form.doc_scope} onClick={() => save.mutate()}>保存</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function SwitchRow({ title, desc, checked, onChange }: { title: string; desc: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className={cn("flex items-start justify-between gap-3 rounded border px-2.5 py-2")}>
      <div>
        <Label className="text-sm font-medium">{title}</Label>
        <p className="text-xs text-muted-foreground">{desc}</p>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
    </div>
  );
}
