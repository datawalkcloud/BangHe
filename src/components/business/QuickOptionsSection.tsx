/**
 * 「系统设置 › 常用语/快捷选项」（03 §9.27 / 05 §3）。
 *
 * 原来挂在「基础档案」下，2026-12-14 与站点参数一起并入系统设置：这里维护的是**全站话术字典**
 * （作废事由 / 改价·改判事由 / 拒收原因 / 流转卡注销 / 制单备注 / 气味结论），改一次同时影响六处
 * 输入框的候选（每类"用在哪儿"由 `QUICK_OPTION_KINDS.where` 说清，界面上直接写在分组表头下），
 * 与登录权限、自定义字段、打印模板同类，都是站长配的站点行为；而「基础档案」那几页改的是业务
 * 数据本身（品种、仓房、价目）。
 *
 * 只是下拉候选，不是枚举码：事由仍可手打，停用或删除都不动历史单据上已经写死的那句话。
 */
import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LockIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { QuickOption } from "@/mock/types";
import type { QuickOptionKind } from "@/lib/constants";
import { QUICK_OPTION_KINDS } from "@/lib/constants";
import { useAllQuickOptions } from "@/hooks/useLookups";
import { actorId, useSession } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { DecimalField } from "@/components/business/NumField";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { CallOut, SectionBar } from "@/components/business/layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";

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

export function QuickOptionsSection() {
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

/** 表单的通用字段格：标题 + 控件 +（校验失败时）贴在控件正下方的红字提示 */
function Field({ label, error, className, children }: { label: string; error?: string; className?: string; children: ReactNode }) {
  return (
    <Label className={`flex flex-col gap-1 text-xs text-muted-foreground${className ? ` ${className}` : ""}`}>
      {label}
      {children}
      {error && <span className="text-destructive">{error}</span>}
    </Label>
  );
}
