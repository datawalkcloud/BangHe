import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { METHOD_KIND, type PaymentMethodDef } from "@/lib/constants";
import { usePaymentMethods } from "@/hooks/useLookups";
import { useSession } from "@/store/session";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState, PageHeader } from "@/components/business/layout";
import { PaymentMethodDialog } from "@/components/settlement/PaymentMethodDialog";

function reportError(error: unknown) {
  toast.error(error instanceof Error ? error.message : String(error));
}

export function PaymentMethodsPage() {
  const { data: rows = [], isError, isPending } = usePaymentMethods();
  const client = useQueryClient();
  const editable = useSession((s) => s.can("setting.write"));
  const [editor, setEditor] = useState<{ method: PaymentMethodDef | null } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PaymentMethodDef | null>(null);

  function refresh() {
    void client.invalidateQueries({ queryKey: ["payment-methods"] });
    void client.invalidateQueries({ queryKey: ["audits"] });
  }
  const del = useMutation({
    mutationFn: (m: PaymentMethodDef) => api.deletePaymentMethod(m.id),
    onSuccess: (_, m) => {
      toast.success(`已删除「${m.name}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: reportError,
  });
  const toggle = useMutation({
    mutationFn: (m: PaymentMethodDef) => api.setPaymentMethodActive(m.id, m.is_active !== 1),
    onSuccess: (m) => {
      toast.success(`已${m.is_active ? "启用" : "停用"}「${m.name}」`);
      refresh();
    },
    onError: reportError,
  });

  const columns: Column<PaymentMethodDef>[] = [
    {
      key: "name",
      header: "支付方式",
      cell: (m) => (
        <span className="flex items-center gap-1.5">
          {m.name}
          {m.is_system === 1 && <ToneBadge tone="neutral">内置</ToneBadge>}
          {m.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
      ),
      sortValue: (m) => m.name,
    },
    { key: "kind", header: "类型", cell: (m) => METHOD_KIND[m.kind] },
    {
      key: "party",
      header: "收款单位",
      cell: (m) => (m.kind === "agency" ? m.through_party_name : "—"),
    },
    {
      key: "remark",
      header: "备注",
      cell: (m) => <span className="text-xs text-muted-foreground">{m.remark || "—"}</span>,
    },
    {
      key: "op",
      header: "操作",
      cell: (m) =>
        editable ? (
          <span className="flex items-center gap-1">
            {!m.is_system && (
              <Button size="xs" variant="ghost" onClick={() => setEditor({ method: m })}>
                编辑
              </Button>
            )}
            <Button size="xs" variant="ghost" disabled={toggle.isPending} onClick={() => toggle.mutate(m)}>
              {m.is_active ? "停用" : "启用"}
            </Button>
            {!m.is_system && (
              <Button
                size="xs"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => setPendingDelete(m)}
              >
                <Trash2Icon /> 删除
              </Button>
            )}
          </span>
        ) : (
          "—"
        ),
    },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="支付方式"
        description="每个村集体可单独添加，付款金额按支付方式统计。"
        actions={
          editable && (
            <Button size="sm" onClick={() => setEditor({ method: null })}>
              <PlusIcon />
              新增支付方式
            </Button>
          )
        }
      />
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(m) => m.id}
          empty={<EmptyState title={isError ? "支付方式加载失败" : isPending ? "正在加载…" : "暂无支付方式"} />}
        />
      </div>
      {editor && <PaymentMethodDialog method={editor.method} methods={rows} onClose={() => setEditor(null)} />}
      <Dialog
        open={!!pendingDelete}
        onOpenChange={(v) => {
          if (!v) setPendingDelete(null);
        }}
      >
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle>删除支付方式</DialogTitle>
            <DialogDescription>确认删除「{pendingDelete?.name}」？已经关联单据或档案的方式只能停用。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={del.isPending}
              onClick={() => pendingDelete && del.mutate(pendingDelete)}
            >
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
