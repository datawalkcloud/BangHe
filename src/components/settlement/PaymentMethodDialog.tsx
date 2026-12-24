import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { PaymentMethodDef } from "@/lib/constants";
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

const field = "flex flex-col gap-1.5 text-xs text-muted-foreground";

export function PaymentMethodDialog({
  method,
  methods,
  onClose,
}: {
  method: PaymentMethodDef | null;
  /** 整张注册表：只用于同名检测，服务端还会再查一遍 */
  methods: readonly PaymentMethodDef[];
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(method?.name ?? "");
  const [sort, setSort] = useState(method ? String(method.sort) : "");
  const [remark, setRemark] = useState(method?.remark ?? "");
  const [submitted, setSubmitted] = useState(false);

  const trimmed = name.trim();
  function validationError() {
    if (!trimmed) return "请填写支付方式名称";
    if (
      trimmed !== method?.name &&
      methods.some((m) => m.id !== method?.id && m.name.toLowerCase() === trimmed.toLowerCase())
    ) {
      return "已有同名支付方式，请换个名称";
    }
    if (sort.trim() && !Number.isSafeInteger(Number(sort))) return "排序号请填整数，或留空";
    return "";
  }
  const error = submitted ? validationError() : "";

  const save = useMutation({
    mutationFn: () =>
      api.savePaymentMethod({
        id: method?.id,
        name: trimmed,
        sort: sort.trim() ? Number(sort) : undefined,
        remark: remark.trim(),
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
      <DialogContent className="max-w-[min(420px,calc(100%-2rem))] gap-4">
        <DialogHeader>
          <DialogTitle>{method ? "编辑支付方式" : "新增支付方式"}</DialogTitle>
          <DialogDescription>结算时按这个名字逐级点选；「这户的钱付给谁」在代发组织那边维护。</DialogDescription>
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
            <Label className={field}>
              支付方式名称
              <Input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={submitted && !trimmed}
                placeholder="例如：农行转账"
              />
            </Label>
            <Label className={field}>
              备注
              <Input value={remark} onChange={(e) => setRemark(e.target.value)} />
            </Label>
            <DecimalField label="排序号" value={sort} onChange={setSort} placeholder="自动" />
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
