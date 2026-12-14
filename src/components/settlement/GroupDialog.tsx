import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { PaymentMethodDef } from "@/lib/constants";
import { FilterChoose } from "@/components/business/FilterChoose";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const field = "flex flex-col gap-1.5 text-xs text-muted-foreground";
const MAX_DEPTH = 3;

/** 分组的独立表单：只管名称 + 上级分组（可空=顶层）+ 备注，不涉及收款单位/类型切换。 */
export function GroupDialog({
  group,
  groups,
  onClose,
}: {
  group: PaymentMethodDef | null;
  groups: readonly PaymentMethodDef[];
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(group?.name ?? "");
  const [parentId, setParentId] = useState<number | null>(group?.parent_id ?? null);
  const [remark, setRemark] = useState(group?.remark ?? "");
  const [submitted, setSubmitted] = useState(false);

  const byId = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const depthOf = (id: number): number => {
    let d = 1;
    let cur = byId.get(id)?.parent_id ?? null;
    while (cur != null) {
      d++;
      cur = byId.get(cur)?.parent_id ?? null;
    }
    return d;
  };
  const heightOf = (id: number): number => {
    const kids = groups.filter((g) => g.parent_id === id);
    return kids.length ? 1 + Math.max(...kids.map((k) => heightOf(k.id))) : 1;
  };
  const isDescendant = (cand: number, anc: number): boolean => {
    let cur = byId.get(cand)?.parent_id ?? null;
    while (cur != null) {
      if (cur === anc) return true;
      cur = byId.get(cur)?.parent_id ?? null;
    }
    return false;
  };
  // 上级候选：其它分组、非自身后代、挂上后整棵子树 ≤3 层
  const parentChoices = useMemo(
    () =>
      groups
        .filter((g) => g.kind === "group" && g.is_active === 1 && g.id !== group?.id && !(group && isDescendant(g.id, group.id)))
        .filter((g) => depthOf(g.id) + (group ? heightOf(group.id) : 1) <= MAX_DEPTH)
        .map((g) => ({ value: g.id, label: g.name })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groups, group],
  );
  const parentLabel = parentId == null ? "" : byId.get(parentId)?.name ?? "";

  const nameErr = submitted && !name.trim() ? "请填写分组名称" : "";

  const save = useMutation({
    mutationFn: () =>
      api.savePaymentMethod({
        id: group?.id,
        kind: group ? undefined : "group",
        name: name.trim(),
        parent_id: parentId ?? 0,
        remark: remark.trim(),
      }),
    onSuccess: (saved) => {
      void client.invalidateQueries({ queryKey: ["payment-methods"] });
      void client.invalidateQueries({ queryKey: ["audits"] });
      toast.success(`已保存分组「${saved.name}」`);
      onClose();
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
  });

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !save.isPending) onClose();
      }}
    >
      <DialogContent className="max-w-[min(440px,calc(100%-2rem))]">
        <DialogHeader>
          <DialogTitle>{group ? "编辑分组" : "新增分组"}</DialogTitle>
          <DialogDescription className="sr-only">填写分组名称，可选归属上级分组。</DialogDescription>
        </DialogHeader>
        <form
          onChange={() => {
            if (save.isError) save.reset();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            setSubmitted(true);
            if (name.trim() && !save.isPending) save.mutate();
          }}
          className="flex flex-col gap-4"
        >
          <fieldset disabled={save.isPending} className="flex flex-col gap-4">
            <Label className={field}>
              分组名称
              <Input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={submitted && !name.trim()}
                placeholder="例如：城关乡"
              />
            </Label>
            <div className="space-y-1.5">
              <div className="text-xs text-muted-foreground">上级分组（可选）</div>
              <FilterChoose
                aria-label="上级分组"
                value={parentLabel}
                onChange={(label) => {
                  const hit = parentChoices.find((c) => c.label === label);
                  setParentId(hit ? hit.value : null);
                  setSubmitted(false);
                }}
                options={parentChoices.map((c) => c.label)}
                placeholder="无（顶层分组）"
                emptyText="没有可作为上级分组的其他分组"
              />
              {parentId != null && (
                <button type="button" className="text-xs text-primary" onClick={() => setParentId(null)}>
                  改回顶层
                </button>
              )}
            </div>
            <Label className={field}>
              备注
              <Input value={remark} onChange={(e) => setRemark(e.target.value)} />
            </Label>
            {nameErr && (
              <p role="alert" className="text-xs text-destructive">
                {nameErr}
              </p>
            )}
            {save.isError && !nameErr && (
              <p role="alert" className="text-xs text-destructive">
                {String(save.error instanceof Error ? save.error.message : save.error)}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button type="submit" disabled={save.isPending}>
                {save.isPending ? "保存中…" : "保存"}
              </Button>
            </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
