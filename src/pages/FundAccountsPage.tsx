/**
 * 资金账户（03 §9.39 / 迁移 0056）。
 *
 * 企业自有资金账户档案：银行转账、现金、微信、支付宝等各维护若干账户；付款时回答
 * 「钱从哪个账户出去」，历史流水按付款那一刻的账户快照展示。完整账号加密落库，
 * 列表只显示尾号；站长可显式查看完整账号（每次查看留审计）。
 */
import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { EyeIcon, PlusIcon, StarIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { FundAccount, FundAccountSaveInput, FundAccountType } from "@/lib/constants";
import { FUND_ACCOUNT_TYPE, PAYMENT_METHOD } from "@/lib/constants";
import { money } from "@/lib/format";
import { useBanks, useFundAccounts, usePaymentMethods } from "@/hooks/useLookups";
import { useSession } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { ComboBox } from "@/components/business/ComboBox";
import { ToneBadge } from "@/components/business/badges";
import { DataTable, type Column } from "@/components/ui/data-table";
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
import { EmptyState, PAGE_CARD, PageHeader } from "@/components/business/layout";
import { cn } from "cn";

function reportError(error: unknown) {
  toast.error(error instanceof Error ? error.message : String(error));
}

interface AccountForm {
  id?: number;
  name: string;
  method_code: string;
  bank_account_type: FundAccountType | "";
  bank_name: string;
  account_name: string;
  account_no: string;
  account_tail: string | null;
  is_default: boolean;
  enabled: boolean;
  remark: string;
}

function emptyForm(method = "bank"): AccountForm {
  return {
    name: "",
    method_code: method,
    bank_account_type: method === "bank" ? "basic" : "",
    bank_name: "",
    account_name: "",
    account_no: "",
    account_tail: null,
    is_default: false,
    enabled: true,
    remark: "",
  };
}

function formOf(a: FundAccount): AccountForm {
  return {
    id: a.id,
    name: a.name,
    method_code: a.method_code,
    bank_account_type: a.bank_account_type ?? "",
    bank_name: a.bank_name ?? "",
    account_name: a.account_name ?? "",
    account_no: "",
    account_tail: a.account_tail,
    is_default: a.is_default === 1,
    enabled: a.enabled === 1,
    remark: a.remark ?? "",
  };
}

export function FundAccountsPage({ embedded = false }: { embedded?: boolean } = {}) {
  const { data: rows = [], isError, isPending } = useFundAccounts();
  const { data: methods = [] } = usePaymentMethods();
  const { data: banks = [] } = useBanks();
  const client = useQueryClient();
  const canManage = useSession((s) => s.can("pay.record"));
  const canReveal = useSession((s) => s.can("setting.write"));

  const [form, setForm] = useState<AccountForm | null>(null);
  const [pendingDelete, setPendingDelete] = useState<FundAccount | null>(null);
  const [revealed, setRevealed] = useState<{ name: string; no: string } | null>(null);

  const methodOptions = useMemo(() => {
    const list = methods
      .filter((m) => m.kind === "direct" && m.code !== "credit_writeoff")
      .sort((a, b) => a.sort - b.sort)
      .map((m) => ({ value: m.code, label: m.name }));
    if (list.length > 0) return list;
    // 浏览器预览 / 首帧注册表未就绪时退回内置渠道名，免得下拉显示原始 code 或空白
    return Object.entries(PAYMENT_METHOD)
      .filter(([code]) => code !== "credit_writeoff")
      .map(([value, label]) => ({ value, label }));
  }, [methods]);
  const bankPresets = useMemo(
    () => banks.filter((b) => b.is_active === 1).sort((a, b) => a.sort_order - b.sort_order).map((b) => ({ label: b.name, value: b.name })),
    [banks],
  );

  function refresh() {
    void client.invalidateQueries({ queryKey: ["fund-accounts"] });
    void client.invalidateQueries({ queryKey: ["audits"] });
  }

  const save = useMutation({
    mutationFn: (f: AccountForm) => {
      const isBank = f.method_code === "bank";
      const input: FundAccountSaveInput = {
        id: f.id,
        name: f.name,
        method_code: f.method_code,
        bank_account_type: isBank ? (f.bank_account_type || null) : null,
        bank_name: isBank ? f.bank_name.trim() : null,
        account_name: isBank ? f.account_name.trim() : null,
        account_no: f.account_no.trim() || null,
        is_default: f.is_default && f.enabled,
        enabled: f.enabled,
        remark: f.remark.trim() || null,
      };
      return api.saveFundAccount(input);
    },
    onSuccess: (a) => {
      toast.success(`已保存「${a.name}」`);
      setForm(null);
      refresh();
    },
    onError: reportError,
  });

  const toggle = useMutation({
    mutationFn: (a: FundAccount) => api.setFundAccountActive(a.id, a.enabled !== 1),
    onSuccess: (a) => {
      toast.success(`已${a.enabled === 1 ? "启用" : "停用"}「${a.name}」`);
      refresh();
    },
    onError: reportError,
  });

  const makeDefault = useMutation({
    mutationFn: (a: FundAccount) => api.setFundAccountDefault(a.id),
    onSuccess: (a) => {
      toast.success(`已将「${a.name}」设为默认账户`);
      refresh();
    },
    onError: reportError,
  });

  const del = useMutation({
    mutationFn: (a: FundAccount) => api.deleteFundAccount(a.id),
    onSuccess: (_, a) => {
      toast.success(`已删除「${a.name}」`);
      setPendingDelete(null);
      refresh();
    },
    onError: reportError,
  });

  const reveal = useMutation({
    mutationFn: (a: FundAccount) => api.revealFundAccount(a.id),
    onSuccess: (no, a) => {
      setRevealed({ name: a.name, no });
      refresh();
    },
    onError: reportError,
  });

  const columns = useMemo<Column<FundAccount>[]>(
    () => [
      {
        key: "name",
        header: "账户名称",
        cell: (a) => (
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium">{a.name}</span>
            {a.is_default === 1 && <ToneBadge tone="info">默认</ToneBadge>}
            {a.enabled !== 1 && <ToneBadge tone="neutral">停用</ToneBadge>}
          </span>
        ),
        sortValue: (a) => a.name,
      },
      { key: "method", header: "支付方式", cell: (a) => a.method_name, sortValue: (a) => a.method_name },
      {
        key: "bank",
        header: "开户行 / 户名",
        cell: (a) => (
          <span className="text-xs">
            {a.bank_name || "—"}
            {a.account_name ? <span className="text-muted-foreground"> · {a.account_name}</span> : null}
          </span>
        ),
        sortValue: (a) => a.bank_name ?? "",
      },
      {
        key: "type",
        header: "账户性质",
        cell: (a) => (a.bank_account_type ? FUND_ACCOUNT_TYPE[a.bank_account_type] : "—"),
        sortValue: (a) => a.bank_account_type ?? "",
      },
      {
        key: "tail",
        header: "账号",
        cell: (a) => <span className="tnum text-xs">{a.account_tail ? `尾号 ${a.account_tail}` : "—"}</span>,
        sortValue: (a) => a.account_tail ?? "",
      },
      {
        key: "today",
        header: "今日支出",
        align: "right",
        cell: (a) => <span className="tnum">{money(a.today_out_fen)}</span>,
        sortValue: (a) => a.today_out_fen,
      },
      {
        key: "month",
        header: "本月支出",
        align: "right",
        cell: (a) => <span className="tnum">{money(a.month_out_fen)}</span>,
        sortValue: (a) => a.month_out_fen,
      },
      {
        key: "ops",
        header: "操作",
        cell: (a) => (
          <span className="flex flex-wrap items-center gap-1">
            {canManage && a.enabled === 1 && a.is_default !== 1 && (
              <Button size="xs" variant="ghost" disabled={makeDefault.isPending} onClick={() => makeDefault.mutate(a)}>
                <StarIcon /> 设为默认
              </Button>
            )}
            {canReveal && (
              <Button size="xs" variant="ghost" disabled={reveal.isPending || !a.account_tail} onClick={() => reveal.mutate(a)}>
                <EyeIcon /> 查看账号
              </Button>
            )}
            {canManage && (
              <>
                <Button size="xs" variant="ghost" onClick={() => setForm(formOf(a))}>
                  编辑
                </Button>
                <Button size="xs" variant="ghost" disabled={toggle.isPending} onClick={() => toggle.mutate(a)}>
                  {a.enabled === 1 ? "停用" : "启用"}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-destructive hover:text-destructive"
                  onClick={() => setPendingDelete(a)}
                >
                  <Trash2Icon /> 删除
                </Button>
              </>
            )}
          </span>
        ),
      },
    ],
    [canManage, canReveal, makeDefault.isPending, reveal.isPending, toggle.isPending],
  );

  return (
    <div className={cn(!embedded && "flex min-h-0 flex-1 flex-col")}>
      {!embedded && (
        <PageHeader
          title="资金账户"
          description="企业自有资金账户：付款时从这里选「钱从哪个账户支出」；已发生付款的账户只能停用，历史单据保留付款时的账户快照。"
          actions={
            canManage && (
              <Button size="sm" onClick={() => setForm(emptyForm("bank"))}>
                <PlusIcon />
                新增账户
              </Button>
            )
          }
        />
      )}
      {embedded && (
        <div className="flex items-start justify-between gap-3 pb-2">
          <p className="text-xs text-muted-foreground">
            企业自有资金账户：付款时从这里选「钱从哪个账户支出」；已发生付款的账户只能停用，历史单据保留付款时的账户快照。
          </p>
          {canManage && (
            <Button size="sm" onClick={() => setForm(emptyForm("bank"))}>
              <PlusIcon />
              新增账户
            </Button>
          )}
        </div>
      )}
      <div className={cn(!embedded && PAGE_CARD)}>
        {isError ? (
          <EmptyState title="资金账户加载失败" />
        ) : isPending ? (
          <EmptyState title="正在加载…" />
        ) : rows.length === 0 ? (
          <EmptyState
            title="还没有资金账户"
            description="先维护企业的银行账户（如农行基本户）、现金及微信/支付宝账户；银行转账付款必须先选付款账户。"
            action={
              canManage ? (
                <Button size="sm" onClick={() => setForm(emptyForm("bank"))}>
                  <PlusIcon /> 新增账户
                </Button>
              ) : undefined
            }
          />
        ) : (
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(a) => a.id}
            dense
            rowClassName={(a) => (a.enabled !== 1 ? "text-muted-foreground" : undefined)}
          />
        )}
      </div>

      {form && (
        <Dialog open onOpenChange={(v) => !v && setForm(null)}>
          <DialogContent className="max-w-[520px]">
            <DialogHeader>
              <DialogTitle>{form.id ? "编辑资金账户" : "新增资金账户"}</DialogTitle>
              <DialogDescription>
                {form.method_code === "bank"
                  ? "银行账户需填写账户性质、开户行、户名与完整账号；账号加密保存，仅显示尾号。"
                  : "现金 / 微信 / 支付宝等非银行账户不填账户性质，账号可留空或只登记尾号。"}
              </DialogDescription>
            </DialogHeader>
            <div className="grid grid-cols-2 gap-3">
              <Label className="col-span-2 flex flex-col gap-1 text-xs text-muted-foreground">
                账户名称
                <Input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="如：农行基本户"
                  maxLength={40}
                  autoFocus
                />
              </Label>
              <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                支付方式
                <Choose
                  aria-label="支付方式"
                  value={form.method_code}
                  onChange={(v) =>
                    setForm({
                      ...form,
                      method_code: v,
                      bank_account_type: v === "bank" ? form.bank_account_type || "basic" : "",
                    })
                  }
                  options={methodOptions}
                />
              </Label>
              {form.method_code === "bank" || form.method_code === "cash" || form.method_code === "wechat" || form.method_code === "alipay" || form.method_code === "transfer" ? (
                <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  状态
                  <Choose
                    aria-label="状态"
                    value={form.enabled ? "1" : "0"}
                    onChange={(v) => setForm({ ...form, enabled: v === "1", is_default: v === "1" ? form.is_default : false })}
                    options={[
                      { value: "1", label: "启用" },
                      { value: "0", label: "停用" },
                    ]}
                  />
                </Label>
              ) : null}
              {form.method_code === "bank" && (
                <>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    账户性质
                    <Choose
                      aria-label="账户性质"
                      value={form.bank_account_type || ""}
                      onChange={(v) => setForm({ ...form, bank_account_type: v as FundAccountType | "" })}
                      options={(Object.keys(FUND_ACCOUNT_TYPE) as FundAccountType[]).map((k) => ({
                        value: k,
                        label: FUND_ACCOUNT_TYPE[k],
                      }))}
                    />
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    开户银行及支行
                    <ComboBox
                      aria-label="开户银行"
                      value={form.bank_name}
                      onChange={(v) => setForm({ ...form, bank_name: v })}
                      presets={bankPresets}
                      placeholder="选择或填写开户行全称"
                      emptyHint="可直接填写开户行全称"
                    />
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    开户户名
                    <Input
                      value={form.account_name}
                      onChange={(e) => setForm({ ...form, account_name: e.target.value })}
                      placeholder="如：××粮食购销有限公司"
                      maxLength={60}
                    />
                  </Label>
                </>
              )}
              {form.method_code !== "bank" && (
                <>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    开户名称（选填）
                    <Input
                      value={form.account_name}
                      onChange={(e) => setForm({ ...form, account_name: e.target.value })}
                      placeholder="如：出纳现金 / 企业微信"
                      maxLength={60}
                    />
                  </Label>
                  <Label className="col-span-2 flex flex-col gap-1 text-xs text-muted-foreground">
                    账号 / 账号尾号（选填）
                    <Input
                      value={form.account_no}
                      onChange={(e) => setForm({ ...form, account_no: e.target.value })}
                      placeholder={form.account_tail ? `留空保持原账号（尾号 ${form.account_tail}）` : "如：企业微信账号或后四位"}
                      maxLength={32}
                    />
                  </Label>
                </>
              )}
              {form.method_code === "bank" && (
                <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                  完整账号
                  <Input
                    value={form.account_no}
                    onChange={(e) => setForm({ ...form, account_no: e.target.value })}
                    placeholder={form.account_tail ? `留空保持原账号（尾号 ${form.account_tail}）` : "请输入银行账号（仅显示尾号）"}
                    maxLength={32}
                    inputMode="numeric"
                    autoComplete="off"
                  />
                </Label>
              )}
              <Label className="col-span-2 flex flex-col gap-1 text-xs text-muted-foreground">
                备注（选填）
                <Input
                  value={form.remark}
                  onChange={(e) => setForm({ ...form, remark: e.target.value })}
                  maxLength={80}
                  placeholder="如：收粮专户 / 日常经营"
                />
              </Label>
              <label className="col-span-2 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.is_default}
                  disabled={!form.enabled}
                  onChange={(e) => setForm({ ...form, is_default: e.target.checked })}
                />
                设为该支付方式的默认账户（付款时自动带出，可再切换）
              </label>
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setForm(null)}>
                取消
              </Button>
              <Button disabled={save.isPending} onClick={() => save.mutate(form)}>
                {save.isPending ? "保存中…" : "保存"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      <Dialog open={!!pendingDelete} onOpenChange={(v) => !v && setPendingDelete(null)}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle>删除资金账户</DialogTitle>
            <DialogDescription>
              确认删除「{pendingDelete?.name}」？已经发生付款的账户只能停用，不能删除。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPendingDelete(null)}>
              取消
            </Button>
            <Button variant="destructive" disabled={del.isPending} onClick={() => pendingDelete && del.mutate(pendingDelete)}>
              确认删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!revealed} onOpenChange={(v) => !v && setRevealed(null)}>
        <DialogContent className="max-w-[420px]">
          <DialogHeader>
            <DialogTitle>完整账号 · {revealed?.name}</DialogTitle>
            <DialogDescription>本次查看已记入操作审计。</DialogDescription>
          </DialogHeader>
          <p className="tnum rounded-md bg-muted px-3 py-2 text-base font-semibold tracking-wide break-all">{revealed?.no}</p>
          <DialogFooter>
            <Button size="sm" onClick={() => setRevealed(null)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
