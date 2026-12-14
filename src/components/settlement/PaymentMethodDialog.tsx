import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, LandmarkIcon, WalletIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { PARTY_TYPE, type MethodKind, type PaymentMethodDef } from "@/lib/constants";
import { FilterChoose } from "@/components/business/FilterChoose";
import { DecimalField } from "@/components/business/NumField";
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
import type { Party } from "@/mock/types";

const field = "flex flex-col gap-1.5 text-xs text-muted-foreground";
const kinds = [
  { value: "direct", label: "直接付款", icon: WalletIcon },
  { value: "agency", label: "代收付", icon: LandmarkIcon },
] as const;

function partyLabel(p: Party) {
  return `${p.name} · ${PARTY_TYPE[p.party_type]} · ${p.code || "#" + p.id}`;
}

export function PaymentMethodDialog({
  method,
  methods,
  initialKind = "direct",
  onClose,
}: {
  method: PaymentMethodDef | null;
  methods: readonly PaymentMethodDef[];
  /** 新增时预选的类型；编辑时以 method.kind 为准 */
  initialKind?: MethodKind;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [kind, setKind] = useState<MethodKind>(method?.kind ?? initialKind);
  const [directName, setDirectName] = useState(method?.name ?? "");
  const [partyId, setPartyId] = useState(method?.through_party_id ?? null);
  const [alias, setAlias] = useState(method?.name === method?.through_party_name ? "" : (method?.name ?? ""));
  const [sort, setSort] = useState(method ? String(method.sort) : "");
  const [remark, setRemark] = useState(method?.remark ?? "");
  const [submitted, setSubmitted] = useState(false);
  const agency = kind === "agency";
  const system = !!method?.is_system;
  // 归属分组：null=顶层。新建默认顶层，编辑回填当前 parent_id。
  const [parentId, setParentId] = useState<number | null>(method?.parent_id ?? null);

  // 树辅助：只在数百行、≤3 层规模下点进来，开销可忽。
  const groups = useMemo(() => methods.filter((m) => m.kind === "group"), [methods]);
  // 分组到顶层的层数（顶层分组=1）
  const depthOf = (id: number): number => {
    let d = 1;
    let cur = groups.find((g) => g.id === id)?.parent_id ?? null;
    while (cur != null) {
      d++;
      cur = groups.find((g) => g.id === cur)?.parent_id ?? null;
    }
    return d;
  };
  // 某节点子树高度（含自身）
  const heightOf = (id: number): number => {
    const kids = methods.filter((m) => m.parent_id === id);
    return kids.length ? 1 + Math.max(...kids.map((k) => heightOf(k.id))) : 1;
  };
  // candidate 是否落在 ancestor 的子树里（防移动成环）
  const isDescendant = (candidate: number, ancestor: number): boolean => {
    let cur = methods.find((m) => m.id === candidate)?.parent_id ?? null;
    while (cur != null) {
      if (cur === ancestor) return true;
      cur = methods.find((m) => m.id === cur)?.parent_id ?? null;
    }
    return false;
  };
  // 可选上级：启用分组、非自身、非自身后代，且挂上去后整棵子树 ≤3 层
  const parentChoices = useMemo(
    () =>
      groups
        .filter((g) => g.is_active === 1 && g.id !== method?.id && !(method && isDescendant(g.id, method.id)))
        .filter((g) => depthOf(g.id) + (method ? heightOf(method.id) : 1) <= 3)
        .map((g) => ({ value: g.id, label: g.name })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groups, method, methods],
  );
  const parentLabel = parentId == null ? "" : groups.find((g) => g.id === parentId)?.name ?? "";

  const {
    data: parties = [],
    isLoading,
    isError,
  } = useQuery({
    queryKey: ["parties", "", "all"],
    queryFn: () => api.listParties("", "all"),
    enabled: agency,
  });
  const options = useMemo(() => {
    const active = parties.filter((p) => p.status === "active");
    active.sort(
      (a, b) => Number(b.party_type === "village_collective") - Number(a.party_type === "village_collective"),
    );
    return new Map(active.map((p) => [partyLabel(p), p]));
  }, [parties]);

  const selected = parties.find((p) => p.id === partyId);
  const original = !!method && partyId === method.through_party_id;
  const partyName = original ? method.through_party_name : (selected?.name ?? "");
  const name = agency ? alias.trim() || partyName : directName.trim();
  function validationError() {
    if (agency && !partyName) return "请选择收款单位";
    if (!name) return "请填写支付方式名称";
    if (
      name !== method?.name &&
      methods.some((m) => m.id !== method?.id && m.name.toLowerCase() === name.toLowerCase())
    ) {
      return agency ? "已有同名支付方式，请在「更多设置」中换个简称" : "已有同名支付方式，请换个名称";
    }
    if (sort.trim() && !Number.isSafeInteger(Number(sort))) return "请在「更多设置」中将排序号填为整数，或留空";
    return "";
  }
  const error = submitted ? validationError() : "";

  function chooseParty(p: Party | null) {
    setPartyId(p?.id ?? null);
    setAlias(
      method && p?.id === method.through_party_id && method.name !== method.through_party_name ? method.name : "",
    );
    setSubmitted(false);
    save.reset();
  }

  const save = useMutation({
    mutationFn: () =>
      api.savePaymentMethod({
        id: method?.id,
        kind: method ? undefined : kind,
        name,
        sort: sort.trim() ? Number(sort) : undefined,
        remark: remark.trim(),
        through_party_id: agency ? partyId : undefined,
        // 顶层传 0、否则传分组 id；内置渠道不动归属（服务端也会挡）
        parent_id: system ? undefined : parentId ?? 0,
      }),
    onSuccess: (saved) => {
      void client.invalidateQueries({ queryKey: ["payment-methods"] });
      void client.invalidateQueries({ queryKey: ["payment-method-dist"] });
      void client.invalidateQueries({ queryKey: ["audits"] });
      toast.success(`已保存支付方式「${saved.name}」`);
      onClose();
    },
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-[min(480px,calc(100%-2rem))] gap-4 overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{method ? "编辑支付方式" : "新增支付方式"}</DialogTitle>
          <DialogDescription className="sr-only">直接付款填写名称，代收付选择收款单位。</DialogDescription>
        </DialogHeader>
        <form
          onChange={() => {
            if (save.isError) save.reset();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            setSubmitted(true);
            if (!validationError() && !save.isPending) save.mutate();
          }}
        >
          <fieldset disabled={save.isPending} className="flex min-w-0 flex-col gap-4">
            {!method && (
              <div role="group" aria-label="支付类型" className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
                {kinds.map(({ value, label, icon: Icon }) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={kind === value}
                    onClick={() => {
                      setKind(value);
                      setSubmitted(false);
                      save.reset();
                    }}
                    className="flex h-8 items-center justify-center gap-2 rounded-md text-sm text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:font-medium aria-pressed:text-primary aria-pressed:shadow-sm"
                  >
                    <Icon className="size-4" />
                    {label}
                  </button>
                ))}
              </div>
            )}
            {!agency ? (
              <Label className={field}>
                支付方式名称
                <Input
                  autoFocus
                  value={directName}
                  onChange={(e) => setDirectName(e.target.value)}
                  aria-invalid={submitted && !name}
                  placeholder="例如：农行转账"
                />
              </Label>
            ) : (
              <>
                <div className="space-y-1.5">
                  <div className="text-xs text-muted-foreground">收款单位</div>
                  <FilterChoose
                    aria-label="收款单位"
                    value={selected ? partyLabel(selected) : partyName}
                    onChange={(v) => chooseParty(options.get(v) ?? null)}
                    options={[...options.keys()]}
                    placeholder={isLoading ? "正在读取档案…" : "搜索村集体、合作社或其他单位"}
                    emptyText="未找到匹配的单位，请先在售粮人档案中建档"
                  />
                  {isError && <p className="text-xs text-destructive">暂时无法读取单位档案，请重新打开窗口。</p>}
                </div>
                {partyName && <p className="text-xs text-muted-foreground">结算和统计显示为「{name}」</p>}
              </>
            )}
            {/* 归属分组：非内置节点都能挂进分组树（分组可挂到上级分组、叶子可挂到分组）；顶层则留空 */}
            {!system && (
              <div className="space-y-1.5">
                <div className="text-xs text-muted-foreground">归属分组（可选）</div>
                <FilterChoose
                  aria-label="归属分组"
                  value={parentLabel}
                  onChange={(label) => {
                    const hit = parentChoices.find((c) => c.label === label);
                    setParentId(hit ? hit.value : null);
                    setSubmitted(false);
                  }}
                  options={parentChoices.map((c) => c.label)}
                  placeholder="不分组（顶层）"
                  emptyText="还没有分组，可先切到「分组」建一个乡镇分组"
                />
                {parentId != null && (
                  <button type="button" className="text-xs text-primary" onClick={() => { setParentId(null); setSubmitted(false); }}>
                    改回顶层
                  </button>
                )}
              </div>
            )}
            <details className="group border-t pt-3">
              <summary className="flex cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                <ChevronDownIcon className="size-4 group-open:rotate-180" />
                更多设置
              </summary>
              <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_7rem]">
                {agency && (
                  <Label className={field + " sm:col-span-2"}>
                    支付方式简称
                    <Input
                      value={alias}
                      onChange={(e) => setAlias(e.target.value)}
                      placeholder={partyName || "默认使用单位名称"}
                    />
                  </Label>
                )}
                <Label className={field}>
                  备注
                  <Input value={remark} onChange={(e) => setRemark(e.target.value)} />
                </Label>
                <DecimalField label="排序号" value={sort} onChange={setSort} placeholder="自动" />
              </div>
            </details>
            {submitted && error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
            {save.isError && !error && (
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
