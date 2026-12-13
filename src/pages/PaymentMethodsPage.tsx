/**
 * 支付方式管理（03 §9.36 payment_method_def）。
 *
 * 内置 6 种（is_system）只可启停、不可改码改名删除；用户可新增自定义方式，其中
 * kind='agency' 的一条即一个「代收付」渠道（绑一个代收主体 + 收款账户），要几个加几个。
 * 骨架沿用基础档案那套（PageHeader + SectionBar + DataTable + 编辑/删除 Dialog + setting.write 闸门）。
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LockIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { PaymentMethodDef, MethodKind } from "@/lib/constants";
import { METHOD_KIND } from "@/lib/constants";
import { useSession } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { EmptyState, PageHeader, SectionBar } from "@/components/business/layout";
import { DecimalField } from "@/components/business/NumField";

interface MethodForm {
  id: number | null;
  code: string;
  name: string;
  kind: MethodKind;
  throughPartyId: number | null;
  bankAccountName: string;
  bankName: string;
  account: string;
  remark: string;
  sortOrder: string;
  active: boolean;
}

function emptyForm(): MethodForm {
  return {
    id: null, code: "", name: "", kind: "direct", throughPartyId: null,
    bankAccountName: "", bankName: "", account: "", remark: "", sortOrder: "", active: true,
  };
}

function formOf(m: PaymentMethodDef): MethodForm {
  return {
    id: m.id, code: m.code, name: m.name, kind: m.kind,
    throughPartyId: m.through_party_id, bankAccountName: m.bank_account_name,
    bankName: m.bank_name, account: "", remark: m.remark ?? "", sortOrder: String(m.sort), active: m.is_active === 1,
  };
}

export function PaymentMethodsPage() {
  const { data: rows = [] } = useQuery({ queryKey: ["payment-methods"], queryFn: () => api.paymentMethods(), staleTime: 300_000 });
  const queryClient = useQueryClient();
  const can = useSession((s) => s.can);
  const editable = can("setting.write");

  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<MethodForm>(() => emptyForm());
  const [pendingDelete, setPendingDelete] = useState<PaymentMethodDef | null>(null);
  const patch = (p: Partial<MethodForm>) => setForm((f) => ({ ...f, ...p }));

  // 代收主体候选：全部启用中的往来单位（村集体/合作社/企业/…都能当主体，类型不再受限）
  const { data: parties = [] } = useQuery({ queryKey: ["parties", "", "all"], queryFn: () => api.listParties("", "all"), staleTime: 300_000 });
  const partyOptions = useMemo(
    () => parties.filter((p) => p.status === "active").map((p) => ({ value: String(p.id), label: `${p.name}（${p.party_type}）` })),
    [parties],
  );

  const isEdit = form.id != null;
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["payment-methods"] });
    void queryClient.invalidateQueries({ queryKey: ["audits"] });
  };

  const save = useMutation({
    mutationFn: () =>
      api.savePaymentMethod(
        isEdit
          ? {
              id: form.id ?? undefined,
              name: form.name.trim(),
              through_party_id: form.kind === "agency" ? form.throughPartyId : undefined,
              bank_account_name: form.bankAccountName.trim(),
              bank_name: form.bankName.trim(),
              account: form.account.trim() || undefined,
              sort: Number(form.sortOrder) || undefined,
              remark: form.remark.trim() || undefined,
            }
          : {
              code: form.code.trim().toLowerCase(),
              name: form.name.trim(),
              kind: form.kind,
              through_party_id: form.kind === "agency" ? form.throughPartyId : undefined,
              bank_account_name: form.bankAccountName.trim() || undefined,
              bank_name: form.bankName.trim() || undefined,
              account: form.account.trim() || undefined,
              sort: Number(form.sortOrder) || undefined,
              remark: form.remark.trim() || undefined,
            },
      ),
    onSuccess: (m) => {
      toast.success(`支付方式「${m.name}」已保存`);
      setOpen(false);
      refresh();
    },
    onError: (e: Error) => toast.error(`保存失败：${e.message}`),
  });

  const del = useMutation({
    mutationFn: (id: number) => api.deletePaymentMethod(id),
    onSuccess: (code) => {
      toast.success(`已删除支付方式「${code}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: (e: Error) => toast.error(`删除失败：${e.message}`),
  });

  const toggleActive = useMutation({
    mutationFn: (v: { id: number; active: boolean }) => api.setPaymentMethodActive(v.id, v.active),
    onSuccess: (m) => {
      toast.success(`支付方式「${m.name}」已${m.is_active === 1 ? "启用" : "停用"}`);
      refresh();
    },
    onError: (e: Error) => toast.error(`操作失败：${e.message}`),
  });

  // 就地校验：名称必填；新建要编码且合法；agency 要选主体 + 填开户行 + 收款账号
  const nameErr = !form.name.trim() ? "名称必填" : "";
  const codeErr = !isEdit && !/^[a-z0-9_]+$/.test(form.code.trim()) ? "编码只能用英文小写、数字、下划线" : "";
  const agencyErr =
    form.kind === "agency"
      ? !form.throughPartyId
        ? "请选择代收主体"
        : !form.bankName.trim() || (!isEdit && !form.account.trim())
          ? "代收方式需填开户银行与收款账号"
          : ""
      : "";
  const hasErr = !!(nameErr || codeErr || agencyErr);

  const columns: Column<PaymentMethodDef>[] = [
    { key: "name", header: "名称", cell: (m) => (
      <span className="flex items-center gap-1.5">
        {m.name}
        {m.is_system === 1 && <ToneBadge tone="neutral">内置</ToneBadge>}
        {m.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
      </span>
    ), sortValue: (m) => m.name },
    { key: "code", header: "编码", cell: (m) => <span className="tnum text-xs text-muted-foreground">{m.code}</span> },
    { key: "kind", header: "类型", cell: (m) => METHOD_KIND[m.kind] },
    { key: "payee", header: "代收主体", cell: (m) => m.kind === "agency" ? (m.through_party_name || "—") : <span className="text-xs text-muted-foreground">直接付款</span> },
    { key: "bank", header: "开户行 / 账号", cell: (m) => m.kind === "agency" ? <span className="text-xs">{m.bank_name}{m.account ? ` · ${m.account}` : ""}</span> : <span className="text-xs text-muted-foreground">—</span> },
    { key: "sort", header: "排序", align: "right", cell: (m) => <span className="tnum">{m.sort}</span>, sortValue: (m) => m.sort },
    {
      key: "op", header: "操作", cell: (m) => (
        <span className="flex items-center gap-1">
          <Button size="xs" variant="ghost" disabled={!editable} onClick={(e) => { e.stopPropagation(); setForm(formOf(m)); setOpen(true); }}>编辑</Button>
          <Button size="xs" variant="ghost" disabled={!editable || toggleActive.isPending} onClick={(e) => { e.stopPropagation(); toggleActive.mutate({ id: m.id, active: m.is_active !== 1 }); }}>
            {m.is_active === 1 ? "停用" : "启用"}
          </Button>
          {m.is_system !== 1 && (
            <Button size="xs" variant="ghost" className="text-destructive hover:text-destructive" disabled={!editable} onClick={(e) => { e.stopPropagation(); setPendingDelete(m); }}>
              <Trash2Icon /> 删除
            </Button>
          )}
        </span>
      ),
    },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader title="支付方式" description="内置渠道 + 自定义代收方式；一条代收方式＝一个代收主体，可增多个" />
      <div className="flex flex-col gap-3 p-4">
        <SectionBar
          note="「代收付」方式绑定一个代收主体与收款账户，结算时选它就整批代付；内置方式只可启停。"
          action={
            <Button size="sm" disabled={!editable} onClick={() => { setForm(emptyForm()); setOpen(true); }}>
              {editable ? <PlusIcon /> : <LockIcon />} 新增支付方式
            </Button>
          }
        />
        {!editable && (
          <div className="text-xs text-muted-foreground">当前岗位只能查看，新增/编辑需要站长（或出纳写权限）。</div>
        )}
        <DataTable columns={columns} rows={rows} rowKey={(m) => m.id} empty={<EmptyState title="还没有自定义方式" description="内置渠道已就位；要代收付请先新增一条「代收付」方式。" />} />
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-[560px]">
          <DialogHeader>
            <DialogTitle className="text-sm">{isEdit ? `编辑支付方式 ${form.name}` : "新增支付方式"}</DialogTitle>
            <DialogDescription className="text-xs">
              {isEdit ? "编码与类型创建后不可改；账号留空表示不改动。" : "选「代收付」需指定代收主体并填收款账户；选「直接付款」即普通渠道。"}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 sm:grid-cols-2">
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              类型{isEdit && "（锁定）"}
              <Choose aria-label="类型" disabled={isEdit} value={form.kind} onChange={(v) => patch({ kind: v as MethodKind })}
                options={(Object.keys(METHOD_KIND) as MethodKind[]).map((k) => ({ value: k, label: METHOD_KIND[k] }))} />
            </Label>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              名称 *
              <Input value={form.name} onChange={(e) => patch({ name: e.target.value })} aria-invalid={nameErr ? true : undefined} className="text-sm" />
            </Label>
            {!isEdit ? (
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                编码 *
                <Input value={form.code} onChange={(e) => patch({ code: e.target.value })} placeholder="小写字母/数字/下划线" aria-invalid={codeErr ? true : undefined} className="tnum text-sm" />
              </Label>
            ) : (
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                编码
                <Input value={form.code} readOnly className="tnum text-sm" />
              </Label>
            )}
            <DecimalField label="排序号" value={form.sortOrder} onChange={(v) => patch({ sortOrder: v })} />
            {form.kind === "agency" && (
              <>
                <Label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
                  代收主体 *
                  <Choose aria-label="代收主体" invalid={!!agencyErr} value={String(form.throughPartyId ?? "")}
                    onChange={(v) => patch({ throughPartyId: v ? Number(v) : null })}
                    options={[{ value: "", label: "请选择…" }, ...partyOptions]} />
                </Label>
                <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  开户银行 *
                  <Input value={form.bankName} onChange={(e) => patch({ bankName: e.target.value })} className="text-sm" />
                </Label>
                <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  收款户名
                  <Input value={form.bankAccountName} onChange={(e) => patch({ bankAccountName: e.target.value })} placeholder="留空＝用代收主体名称" className="text-sm" />
                </Label>
                <Label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
                  收款账号 {isEdit ? "（留空不改）" : "*"}
                  <Input value={form.account} onChange={(e) => patch({ account: e.target.value })} className="tnum text-sm" autoComplete="off" />
                </Label>
              </>
            )}
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground sm:col-span-2">
              备注
              <Input value={form.remark} onChange={(e) => patch({ remark: e.target.value })} className="text-sm" />
            </Label>
            <Label className="flex items-center gap-2 text-xs text-muted-foreground sm:col-span-2">
              <Switch checked={form.active} onCheckedChange={(v) => patch({ active: v === true })} aria-label="启用" />
              启用（停用后不再出现在新单的选择里，历史单据照旧显示）
            </Label>
          </div>
          {(nameErr || codeErr || agencyErr) && (
            <span className="text-xs text-destructive">{nameErr || codeErr || agencyErr}</span>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>取消</Button>
            <Button disabled={hasErr || save.isPending} onClick={() => save.mutate()}>{save.isPending ? "保存中…" : "保存"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingDelete !== null} onOpenChange={(v) => { if (!v) setPendingDelete(null); }}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">删除支付方式</DialogTitle>
            <DialogDescription className="text-xs">
              将移除 {pendingDelete ? <span className="font-medium">{pendingDelete.name} · {pendingDelete.code}</span> : null}。
              已被结算单、付款流水或档案引用过的支付方式不能删除，只能「停用」。此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>取消</Button>
            <Button variant="destructive" disabled={del.isPending} onClick={() => pendingDelete && del.mutate(pendingDelete.id)}>
              {del.isPending ? "删除中…" : "确认删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
