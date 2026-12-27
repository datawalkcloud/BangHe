/**
 * 我方付款账户选择（0056 §9.39）——单笔/批量/按组织/工作台当场结算共用。
 *
 * 口径（与后端 `fund_accounts::resolve_payer` 一致）：
 *  - 只列该支付方式下**启用**的资金账户；只有唯一可用账户时自动选中，多账户时默认带出默认账户；
 *  - 银行转账必须明确付款账户（没有银行账户/未选 → 拦截提交）；挂账核销不显示也不传；
 *  - 现金/微信/支付宝等有默认或唯一账户自动带出；没有账户时不显示这一栏，允许未登记。
 */
import { useEffect, useMemo, useState } from "react";
import type { FundAccount } from "@/lib/constants";
import { useFundAccounts } from "@/hooks/useLookups";
import { Choose } from "@/components/business/Choose";
import { Label } from "@/components/ui/label";

export function payerAccountLabel(a: Pick<FundAccount, "name" | "account_tail">): string {
  return `${a.name}${a.account_tail ? `（尾号 ${a.account_tail}）` : ""}`;
}

export function usePayerAccount(method: string) {
  const { data: all = [] } = useFundAccounts();
  const accounts = useMemo(
    () =>
      all
        .filter((a) => a.enabled === 1 && a.method_code === method)
        .sort((a, b) => b.is_default - a.is_default || a.sort_order - b.sort_order || a.id - b.id),
    [all, method],
  );
  const [payerId, setPayerId] = useState<number | null>(null);

  useEffect(() => {
    if (!method || method === "credit_writeoff") {
      setPayerId(null);
      return;
    }
    setPayerId((prev) => {
      if (prev != null && accounts.some((a) => a.id === prev)) return prev;
      const pick = accounts.find((a) => a.is_default === 1) ?? (accounts.length === 1 ? accounts[0] : undefined);
      return pick?.id ?? null;
    });
  }, [method, accounts]);

  const needed = !!method && method !== "credit_writeoff" && (method === "bank" || accounts.length > 0);
  const missingBank = method === "bank" && accounts.length === 0;
  const invalid = method === "bank" && payerId == null;

  return {
    accounts,
    payerId: method && method !== "credit_writeoff" ? payerId : null,
    setPayerId,
    needed,
    missingBank,
    invalid,
  };
}

export function PayerAccountPicker({
  accounts,
  value,
  onChange,
  disabled,
  invalid,
  className,
}: {
  accounts: FundAccount[];
  value: number | null;
  onChange: (id: number | null) => void;
  disabled?: boolean;
  invalid?: boolean;
  className?: string;
}) {
  return (
    <Label className={`flex flex-col gap-1 text-xs text-muted-foreground ${className ?? ""}`}>
      付款账户
      <Choose
        aria-label="付款账户"
        value={value == null ? "" : String(value)}
        onChange={(v) => onChange(v ? Number(v) : null)}
        disabled={disabled}
        invalid={invalid}
        options={[
          { value: "", label: accounts.length ? "请选择付款账户" : "暂无可用账户" },
          ...accounts.map((a) => ({ value: String(a.id), label: payerAccountLabel(a) })),
        ]}
      />
      {invalid && (
        <span className="text-destructive">
          {accounts.length ? "请选择付款账户" : "还没有银行付款账户，请先到「资金账户」维护"}
        </span>
      )}
    </Label>
  );
}
