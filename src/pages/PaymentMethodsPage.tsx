import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FolderIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { MethodKind, PaymentMethodDef } from "@/lib/constants";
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
import { EmptyState, PageHeader } from "@/components/business/layout";
import { PaymentMethodDialog } from "@/components/settlement/PaymentMethodDialog";
import { GroupDialog } from "@/components/settlement/GroupDialog";
import { cn } from "cn";

function reportError(error: unknown) {
  toast.error(error instanceof Error ? error.message : String(error));
}

// 同级排序：分组在前（当小节标题），再按 sort、id
const bySort = (a: PaymentMethodDef, b: PaymentMethodDef) =>
  (a.kind === "group" ? 0 : 1) - (b.kind === "group" ? 0 : 1) || a.sort - b.sort || a.id - b.id;

type DragState = { id: number; name: string; x: number; y: number } | null;
type DropPos = { pid: number | null; index: number } | null;

export function PaymentMethodsPage() {
  const { data: rows = [], isError, isPending } = usePaymentMethods();
  const client = useQueryClient();
  const editable = useSession((s) => s.can("setting.write"));
  const [editor, setEditor] = useState<{ method: PaymentMethodDef | null; initialKind?: MethodKind } | null>(null);
  const [groupEditor, setGroupEditor] = useState<{ group: PaymentMethodDef | null } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PaymentMethodDef | null>(null);

  const [drag, setDrag] = useState<DragState>(null);
  const [drop, setDrop] = useState<DropPos>(null);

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

  const childrenOf = useMemo(() => {
    const map = new Map<number | null, PaymentMethodDef[]>();
    for (const m of rows) {
      const k = m.parent_id ?? null;
      const arr = map.get(k);
      if (arr) arr.push(m);
      else map.set(k, [m]);
    }
    for (const a of map.values()) a.sort(bySort);
    return map;
  }, [rows]);
  const byId = useMemo(() => new Map(rows.map((m) => [m.id, m])), [rows]);
  const childrenRef = useRef(childrenOf);
  childrenRef.current = childrenOf;
  const byIdRef = useRef(byId);
  byIdRef.current = byId;

  function isAncestor(ancestorId: number, targetId: number) {
    let cur = byId.get(targetId)?.parent_id ?? null;
    while (cur != null) {
      if (cur === ancestorId) return true;
      cur = byId.get(cur)?.parent_id ?? null;
    }
    return false;
  }

  function startDrag(e: React.PointerEvent, m: PaymentMethodDef) {
    if (!editable || m.is_system) return;
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    setDrag({ id: m.id, name: m.name, x: e.clientX, y: e.clientY });
    setDrop(null);
  }

  useEffect(() => {
    const id = drag?.id;
    if (id == null) return;
    const co = childrenRef.current;
    const bi = byIdRef.current;
    const compute = (x: number, y: number): DropPos => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const nest = el.closest<HTMLElement>("[data-nest-group]");
      if (nest) {
        const gid = Number(nest.dataset.nestGroup);
        if (gid === id || isAncestor(id, gid)) return null; // 不能放进自己/自己后代
        const len = (co.get(gid) ?? []).filter((m) => m.id !== id).length;
        return { pid: gid, index: len };
      }
      const sortEl = el.closest<HTMLElement>("[data-sort-item]");
      if (sortEl) {
        const hid = Number(sortEl.dataset.sortItem);
        if (hid === id) return null;
        const raw = sortEl.dataset.parent;
        const pid = raw === "" || raw == null ? null : Number(raw);
        const sibs = (co.get(pid) ?? []).filter((m) => m.id !== id);
        const pos = sibs.findIndex((m) => m.id === hid);
        if (pos < 0) return null;
        const rect = sortEl.getBoundingClientRect();
        return { pid, index: pos + (y > rect.top + rect.height / 2 ? 1 : 0) };
      }
      if (el.closest("[data-drop-root]")) {
        const len = (co.get(null) ?? []).filter((m) => m.id !== id).length;
        return { pid: null, index: len };
      }
      return null;
    };
    const onMove = (e: PointerEvent) => {
      setDrag((d) => (d ? { ...d, x: e.clientX, y: e.clientY } : d));
      setDrop(compute(e.clientX, e.clientY));
    };
    const onUp = (e: PointerEvent) => {
      const pos = compute(e.clientX, e.clientY);
      if (pos) {
        const cur = bi.get(id);
        const others = (co.get(pos.pid) ?? []).filter((m) => m.id !== id);
        const order = [...others];
        order.splice(pos.index, 0, cur!);
        const updates = order
          .map((m, i) => ({ id: m.id, sort: (i + 1) * 10, parentId: pos.pid }))
          .filter((u) => {
            const c = bi.get(u.id);
            return c && ((c.parent_id ?? null) !== u.parentId || c.sort !== u.sort);
          });
        if (updates.length) {
          Promise.all(updates.map((u) => api.savePaymentMethod({ id: u.id, sort: u.sort, parent_id: u.parentId ?? 0 })))
            .then(() => {
              toast.success("已更新顺序/分组");
              refresh();
            })
            .catch(reportError);
        }
      }
      setDrag(null);
      setDrop(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag?.id]);

  const line = (
    <div key="__ins" className="mx-1 my-0.5 h-0.5 rounded bg-primary" style={{ marginLeft: "0" }} />
  );
  const isOverGroup = (gid: number) => drop?.pid === gid;
  const isOverRoot = drop?.pid === null && drop != null;

  function rowActions(m: PaymentMethodDef) {
    if (!editable) return null;
    return (
      <span className="flex shrink-0 items-center gap-1">
        {!m.is_system && (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => (m.kind === "group" ? setGroupEditor({ group: m }) : setEditor({ method: m }))}
          >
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
    );
  }

  const grabbable = editable ? "cursor-grab touch-none select-none active:cursor-grabbing" : undefined;

  function methodRow(m: PaymentMethodDef, depth: number) {
    return (
      <div
        key={m.id}
        data-sort-item={m.id}
        data-parent={m.parent_id ?? ""}
        onPointerDown={(e) => startDrag(e, m)}
        className={cn(
          "flex items-center justify-between gap-2 border-b py-1.5 last:border-b-0",
          grabbable,
          drag?.id === m.id && "opacity-40",
        )}
        style={{ paddingLeft: `${depth * 1.25}rem` }}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-sm">
          <span className="truncate">{m.name}</span>
          {m.kind === "agency" && m.through_party_name && (
            <span className="truncate text-xs text-muted-foreground">· {m.through_party_name}</span>
          )}
          {m.is_system === 1 && <ToneBadge tone="neutral">内置</ToneBadge>}
          {m.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
        </span>
        {rowActions(m)}
      </div>
    );
  }

  function groupBlock(g: PaymentMethodDef, depth: number) {
    const kids = childrenOf.get(g.id) ?? [];
    const over = isOverGroup(g.id);
    return (
      <div key={g.id} data-drop-group={g.id} className={cn("rounded-md transition-colors", over && "bg-primary/5")}>
        <div
          data-nest-group={g.id}
          data-sort-item={g.id}
          data-parent={g.parent_id ?? ""}
          onPointerDown={(e) => startDrag(e, g)}
          className={cn(
            "flex items-center justify-between gap-2 border-b py-2",
            grabbable,
            drag?.id === g.id && "opacity-40",
          )}
          style={{ paddingLeft: `${depth * 1.25}rem` }}
        >
          <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
            <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{g.name}</span>
            {g.is_active === 0 && <ToneBadge tone="neutral">停用</ToneBadge>}
          </span>
          {rowActions(g)}
        </div>
        {kids.map((n, i) => (
          <div key={n.id}>
            {over && drop!.index === i && line}
            {n.kind === "group" ? groupBlock(n, depth + 1) : methodRow(n, depth + 1)}
          </div>
        ))}
        {over && drop!.index === kids.length && line}
        {kids.length === 0 && (
          <div className={cn("py-1 text-xs text-muted-foreground", over && "text-primary")} style={{ paddingLeft: `${(depth + 1) * 1.25}rem` }}>
            {over ? "松手归入此分组" : "空分组——拖拽方式进来，或「编辑 → 归属分组」"}
          </div>
        )}
      </div>
    );
  }

  const roots = childrenOf.get(null) ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="支付方式"
        description="直付与代收同在一棵树：可建分组、拖拽归组与排序（组内/跨组皆可）；结算时沿树逐级点选。"
        actions={
          editable && (
            <span className="flex items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setGroupEditor({ group: null })}>
                <PlusIcon />
                新增分组
              </Button>
              <Button size="sm" onClick={() => setEditor({ method: null })}>
                <PlusIcon />
                新增方式
              </Button>
            </span>
          )
        }
      />
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {isError ? (
          <EmptyState title="支付方式加载失败" />
        ) : isPending ? (
          <EmptyState title="正在加载…" />
        ) : (
          <div
            data-drop-root
            className={cn(
              "rounded-lg border bg-background px-3 py-1 transition-colors",
              isOverRoot && "border-dashed border-primary bg-primary/5",
            )}
          >
            {roots.length === 0 ? (
              <div className="py-6 text-center text-sm text-muted-foreground">
                还没有支付方式。点右上「新增方式 / 新增分组」开始。
              </div>
            ) : (
              roots.map((n, i) => (
                <div key={n.id}>
                  {isOverRoot && drop!.index === i && line}
                  {n.kind === "group" ? groupBlock(n, 0) : methodRow(n, 0)}
                </div>
              ))
            )}
            {isOverRoot && drop!.index === roots.length && line}
          </div>
        )}
      </div>

      {drag && (
        <div
          className="pointer-events-none fixed z-50 flex items-center gap-1.5 rounded-md border bg-popover px-3 py-1.5 text-sm shadow-lg"
          style={{ left: drag.x + 14, top: drag.y + 14 }}
        >
          <FolderIcon className="size-4 text-muted-foreground" />
          {drag.name}
        </div>
      )}

      {editor && (
        <PaymentMethodDialog
          method={editor.method}
          initialKind={editor.initialKind}
          methods={rows}
          onClose={() => setEditor(null)}
        />
      )}
      {groupEditor && <GroupDialog group={groupEditor.group} groups={rows} onClose={() => setGroupEditor(null)} />}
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
              确认删除「{pendingDelete?.name}」？
              {pendingDelete?.kind === "group"
                ? "删除分组后，其下的方式会自动上移到上级（或顶层），不会被删掉。"
                : "已经关联单据或档案的方式只能停用。"}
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
