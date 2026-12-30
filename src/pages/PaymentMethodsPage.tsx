import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GripVerticalIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { PaymentMethodDef } from "@/lib/constants";
import { usePaymentMethods } from "@/hooks/useLookups";
import { useSession } from "@/store/session";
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
import { EmptyState, PAGE_CARD, PageHeader } from "@/components/business/layout";
import { PaymentMethodDialog } from "@/components/settlement/PaymentMethodDialog";
import { cn } from "cn";

function reportError(error: unknown) {
  toast.error(error instanceof Error ? error.message : String(error));
}

type DragState = { id: number; name: string; x: number; y: number } | null;

export function PaymentMethodsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { data: all = [], isError, isPending } = usePaymentMethods();
  const client = useQueryClient();
  const editable = useSession((s) => s.can("setting.write"));
  const [editor, setEditor] = useState<{ method: PaymentMethodDef | null } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PaymentMethodDef | null>(null);

  const [drag, setDrag] = useState<DragState>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  // 0055 已删净分组行；万一有脏引用让某行留下，它既不可选也不该出现在这里。
  const rows = useMemo(() => all.filter((m) => m.kind !== "group"), [all]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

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

  function startDrag(e: React.PointerEvent, m: PaymentMethodDef) {
    if (!editable || m.is_system) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    setDrag({ id: m.id, name: m.name, x: e.clientX, y: e.clientY });
    setDropIndex(null);
  }

  useEffect(() => {
    const id = drag?.id;
    if (id == null) return;
    const compute = (x: number, y: number): number | null => {
      const list = rowsRef.current;
      const pos = list.findIndex((m) => m.id === id);
      if (pos < 0) return null;
      const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-sort-item]");
      if (!el) return list.length;
      const over = list.findIndex((m) => m.id === Number(el.dataset.sortItem));
      if (over < 0) return list.length;
      const rect = el.getBoundingClientRect();
      return over + (y > rect.top + rect.height / 2 ? 1 : 0);
    };
    const onMove = (e: PointerEvent) => {
      setDrag((d) => (d ? { ...d, x: e.clientX, y: e.clientY } : d));
      setDropIndex(compute(e.clientX, e.clientY));
    };
    const onUp = (e: PointerEvent) => {
      const at = compute(e.clientX, e.clientY);
      const list = rowsRef.current;
      if (at != null) {
        const cur = list.find((m) => m.id === id);
        if (cur) {
          const order = list.filter((m) => m.id !== id);
          order.splice(Math.min(at, order.length), 0, cur);
          const updates = order
            .map((m, i) => ({ id: m.id, sort: (i + 1) * 10 }))
            .filter((u) => {
              const c = list.find((m) => m.id === u.id);
              return c && c.sort !== u.sort;
            });
          if (updates.length) {
            Promise.all(updates.map((u) => api.savePaymentMethod({ id: u.id, sort: u.sort })))
              .then(() => {
                toast.success("已更新顺序");
                refresh();
              })
              .catch(reportError);
          }
        }
      }
      setDrag(null);
      setDropIndex(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [drag?.id]);

  const line = <div key="__ins" className="mx-1 h-0.5 rounded bg-primary" />;

  function methodRow(m: PaymentMethodDef) {
    const agency = m.kind === "agency";
    return (
      <div key={m.id} data-sort-item={m.id} className="border-b last:border-b-0">
        {drag && dropIndex === rows.findIndex((r) => r.id === m.id) && line}
        <div
          onPointerDown={(e) => startDrag(e, m)}
          className={cn(
            "flex items-center justify-between gap-2 py-1.5",
            !m.is_system && editable && "cursor-grab touch-none select-none active:cursor-grabbing",
            drag?.id === m.id && "opacity-40",
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5 text-sm">
            {!m.is_system && editable && <GripVerticalIcon className="size-3.5 shrink-0 text-muted-foreground/60" />}
            <span className="truncate">{m.name}</span>
            {agency && m.through_party_name && (
              <span className="truncate text-xs text-muted-foreground">· {m.through_party_name}</span>
            )}
            {m.is_system === 1 && <ToneBadge tone="neutral">内置</ToneBadge>}
            {agency && <ToneBadge tone="neutral">仅历史</ToneBadge>}
            {m.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
          </span>
          {editable && (
            <span className="flex shrink-0 items-center gap-1">
              {!m.is_system && !agency && (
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
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={cn(!embedded && "flex min-h-0 flex-1 flex-col")}>
      {!embedded && (
        <PageHeader
          title="支付方式"
          description="这里只登记「钱走哪个渠道」。哪家的粮款由谁代发，请到 往来结算 › 代发组织 启用资格并签约。"
          actions={
            editable && (
              <Button size="sm" onClick={() => setEditor({ method: null })}>
                <PlusIcon />
                新增方式
              </Button>
            )
          }
        />
      )}
      {embedded && (
        <div className="flex items-start justify-between gap-3 pb-2">
          <p className="text-xs text-muted-foreground">
            这里只登记「钱走哪个渠道」。哪家的粮款由谁代发，请到 往来结算 › 代发组织 启用资格并签约。
          </p>
          {editable && (
            <Button size="sm" onClick={() => setEditor({ method: null })}>
              <PlusIcon />
              新增方式
            </Button>
          )}
        </div>
      )}
      <div className={cn(!embedded && PAGE_CARD, "transition-colors")}>
        {isError ? (
          <EmptyState title="支付方式加载失败" />
        ) : isPending ? (
          <EmptyState title="正在加载…" />
        ) : rows.length === 0 ? (
          <div className="py-6 text-center text-sm text-muted-foreground">还没有支付方式，点右上「新增方式」开始。</div>
        ) : (
          <>
            {rows.map(methodRow)}
            {drag && dropIndex === rows.length && line}
          </>
        )}
      </div>

      {drag && (
        <div
          className="pointer-events-none fixed z-50 flex items-center gap-1.5 rounded-md border bg-popover px-3 py-1.5 text-sm shadow-lg"
          style={{ left: drag.x + 14, top: drag.y + 14 }}
        >
          {drag.name}
        </div>
      )}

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
            <DialogDescription>
              确认删除「{pendingDelete?.name}」？已经关联单据或档案的方式只能停用。
            </DialogDescription>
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
