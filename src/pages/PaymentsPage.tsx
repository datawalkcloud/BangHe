/**
 * 付款与挂账（05 §3 `/payments`）。
 *
 * 出纳每天两件事：把今天的付款流水核对一遍，以及把挂账催回来。
 * 所以这页把「流水」和「挂账」并排，而不是一层一层的标签页。
 *
 * 挂账逾期口径来自站点参数 payment_due_warn_hours（analytics 里同样用它算 due_date），
 * 界面不自己减天数，避免与报表口径不一致（02 §F5.4）。
 */
import { useCallback, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DownloadIcon, PrinterIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { PaymentRecord } from "@/mock/types";
import { PAYMENT_METHOD, TONE_DOT } from "@/lib/constants";
import { dateTime, money, orDash, shiftDay, todayISO } from "@/lib/format";
import { csvName } from "@/lib/csv";
import { searchKeyword } from "@/lib/ticket-code";
import { exportCsvFile } from "@/lib/export-csv";
import { useFundAccounts, useMethodFilterOptions, usePaymentMethodLabel, useSetting, useStaffNames, useStation } from "@/hooks/useLookups";
import { payerAccountLabel } from "@/components/settlement/PayerAccountPicker";
import { useSilentReceiptPrint } from "@/components/print/receipt/useSilentPrint";
import { useHotkey } from "@/hooks/useHotkey";
import { useSession } from "@/store/session";
import { ALL, Choose } from "@/components/business/Choose";
import { BarList, StatCard, StatCardGrid } from "@/components/business/StatCard";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { PAGE_CARD, CallOut, EmptyState, PageHeader } from "@/components/business/layout";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { QuickDetailLink } from "@/components/business/quickDetail";
import { OrgPayDialog } from "@/components/settlement/OrgPayDialog";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { Input } from "@/components/ui/input";
import { cn } from "cn";

export function PaymentsPage() {
  const names = useStaffNames();
  const qc = useQueryClient();
  const { data: station } = useStation();
  /** 出票走与磅房工作台同一条路：无预览直打 → 失败才回退预览框，出纸口由设备中心台账决定 */
  const { print: printReceipt, preview: printFallback } = useSilentReceiptPrint();
  const can = useSession((s) => s.can);
  /** 库里存小时（72 = 3 天），页面与 analytics 的 due_date 都按天算，除一次就够 */
  const dueDays = useSetting("payment_due_warn_hours").num / 24;
  const allowCredit = useSetting("settlement_allow_part_pay").bool;
  const methodLabel = usePaymentMethodLabel();

  const [from, setFrom] = useState(shiftDay(todayISO(), -13));
  const [to, setTo] = useState(todayISO());
  /**
   * 两个筛选项各管一头（规划文档 §对现有实现的调整 末行）：
   *  - 「收款方」问的是**钱进了谁的账户**（`payment_record.payee_party_id` / `settlement.payee_party_id`）；
   *  - 「支付方式」问的是**走哪个渠道**（`payment_record.method`）。
   * 从前这两个问题挤在同一个「支付方式」下拉上（代收单位被建成一种支付方式），
   * 于是一个村集体的名字既出现在渠道分布里、又出现在待付归属里，报表两头都不是。
   */
  const [methodFilter, setMethodFilter] = useState("");
  const [payeeFilter, setPayeeFilter] = useState("");
  /** 付款账户筛选：""=全部、"none"=历史未登记，其余＝fund_account.id */
  const [payerFilter, setPayerFilter] = useState("");
  const { data: fundAccounts = [] } = useFundAccounts();
  const [orgPayFor, setOrgPayFor] = useState<number | null>(null);

  const { data: payments = [], isPending } = useQuery({
    queryKey: ["payments", from, to],
    queryFn: () => api.listPayments(from, to),
  });
  const { data: credits = [] } = useQuery({ queryKey: ["credits"], queryFn: () => api.credits() });
  const { data: dist = [] } = useQuery({
    queryKey: ["payment-method-dist", from, to],
    queryFn: () => api.paymentMethodDist(from, to),
  });

  /** 关键字与付款状态：作用于下方流水表与挂账台账（client-side，期间内流水已在手上） */
  const [kw, setKw] = useState("");
  const [payState, setPayState] = useState<"" | "valid" | "reversed">("");
  const { data: orgs = [] } = useQuery({ queryKey: ["disbursement-org-options"], queryFn: () => api.disbursementOrgOptions() });

  /** 流水按 `payment_record.method` 命中，挂账按已登记的支付渠道筛选，历史代收码仅作兼容 */
  /** 扫进来的可能是票面码载荷（比号本体多几位），先归一成"要去查的那一串"再比 */
  const kwLower = searchKeyword(kw).trim().toLowerCase();
  const hitKw = (text: string | null | undefined) => !!kwLower && (text ?? "").toLowerCase().includes(kwLower);
  const shownPayments = useMemo(() => {
    let list = methodFilter ? payments.filter((p) => p.method === methodFilter) : payments;
    if (payeeFilter) list = list.filter((p) => String(p.payee_party_id ?? "") === payeeFilter);
    if (payerFilter) {
      list = list.filter((p) => (payerFilter === "none" ? p.payer_account_id == null : String(p.payer_account_id ?? "") === payerFilter));
    }
    if (payState) list = list.filter((p) => (payState === "reversed" ? p.reversed === 1 : p.reversed === 0));
    if (kwLower) {
      list = list.filter((p) =>
        [p.pay_no, p.party_name, p.payee_name, p.settle_no, p.order_no, p.trade_no, p.voucher_no, p.batch_no, p.payer_account_name, p.payer_account_tail, p.payee_bank_name, p.payee_holder_name, p.payee_account_tail].some(hitKw),
      );
    }
    return list;
  }, [payments, methodFilter, payeeFilter, payerFilter, payState, kwLower]);
  const shownCredits = useMemo(() => {
    let list = methodFilter ? credits.filter((c) => (c.settlement.main_method ?? c.settlement.agency_method_code) === methodFilter) : credits;
    if (payeeFilter) list = list.filter((c) => String(c.settlement.payee_party_id ?? "") === payeeFilter);
    if (kwLower) list = list.filter((c) => [c.settlement.settle_no, c.settlement.party_name, c.settlement.payee_name].some(hitKw));
    return list;
  }, [credits, methodFilter, payeeFilter, kwLower]);
  /** 组织名（流水/挂账行只显示 id，名字从简表里取；取不到就退回流水上的收款人快照）。
   *  useCallback 钉住引用，免得每次渲染都把 columns 打散重算。 */
  const orgName = useCallback((id: number | null | undefined) => (id == null ? "" : orgs.find((o) => o.party_id === id)?.name ?? ""), [orgs]);
  /** 筛选项：直付 + 存量代收（含停用行），与结算台账同一份候选 */
  const methodChoices = useMethodFilterOptions();
  const methodOptions = useMemo(() => [{ value: ALL, label: "全部" }, ...methodChoices], [methodChoices]);

  const totalFen = useMemo(() => shownPayments.filter((p) => p.reversed === 0).reduce((n, p) => n + p.amount_fen, 0), [shownPayments]);
  const reversedFen = useMemo(() => shownPayments.filter((p) => p.reversed === 1).reduce((n, p) => n + p.amount_fen, 0), [shownPayments]);
  const creditTotal = shownCredits.reduce((n, c) => n + c.unpaid_fen, 0);
  const overdueRows = shownCredits.filter((c) => c.overdue_days > 0);

  const columns = useMemo<Column<PaymentRecord>[]>(
    () => [
      { key: "pay_no", header: "付款流水号", cell: (p) => <span className="tnum">{p.pay_no}</span>, sortValue: (p) => p.pay_no },
      { key: "at", header: "付款时间", cell: (p) => <span className="tnum">{dateTime(p.paid_at)}</span>, sortValue: (p) => p.paid_at },
      { key: "party", header: "售粮人", cell: (p) => p.party_name, sortValue: (p) => p.party_name },
      /**
       * 实际收款方。与售粮人不同就是代发——凭证上也分两列印，
       * 绝不把「农户本人已收款」印在付给组织的单上（规划文档 §页面与操作 末段）。
       */
      {
        key: "payee",
        header: "实际收款方",
        cell: (p) => {
          if (p.payee_party_id == null && p.payee_purpose == null) {
            return <span className="text-xs text-muted-foreground">{p.payee_name || "历史代收，渠道未记录"}</span>;
          }
          const agency = p.payee_purpose === "agency";
          return (
            <span className="flex items-center gap-1.5">
              <span className={agency ? "text-info" : undefined}>{orgName(p.payee_party_id) || p.payee_name}</span>
              {agency ? <ToneBadge tone="info">代付粮款</ToneBadge> : null}
            </span>
          );
        },
        sortValue: (p) => p.payee_name,
      },
      {
        key: "amount",
        header: "金额",
        align: "right",
        cell: (p) => (
          <span className={cn(p.reversed === 1 ? "text-muted-foreground line-through" : "text-success")}>
            {money(p.amount_fen)}
          </span>
        ),
        sortValue: (p) => p.amount_fen,
        footer: (list) => <span className="tnum">{money(list.reduce((n, x) => n + (x.reversed === 1 ? 0 : x.amount_fen), 0))}</span>,
      },
      { key: "method", header: "方式", cell: (p) => methodLabel(p.method) },
      {
        key: "payer",
        header: "付款账户",
        cell: (p) =>
          p.payer_account_name ? (
            <span className="text-xs">
              {p.payer_account_name}
              {p.payer_account_tail ? <span className="tnum text-muted-foreground">（尾号 {p.payer_account_tail}）</span> : null}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">未登记</span>
          ),
        sortValue: (p) => p.payer_account_name ?? "",
      },
      {
        key: "payeeAccount",
        header: "收款账户",
        cell: (p) => p.payee_account_tail
          ? <span className="text-xs">{p.payee_bank_name} · {p.payee_holder_name} · 尾号 {p.payee_account_tail}</span>
          : <span className="text-muted-foreground">—</span>,
      },
      {
        key: "ref",
        header: "关联单据",
        cell: (p) =>
          p.settle_no ? (
            <QuickDetailLink type="settlement" id={p.settle_no} className="tnum font-medium text-primary">
              {p.settle_no}
            </QuickDetailLink>
          ) : p.order_no ? (
            <QuickDetailLink type="order" id={p.order_no} className="tnum font-medium text-primary">
              {p.order_no}
            </QuickDetailLink>
          ) : (
            "—"
          ),
      },
      { key: "batch", header: "汇总单号", cell: (p) => <span className="tnum text-xs">{orDash(p.batch_no)}</span> },
      { key: "trade", header: "交易流水", cell: (p) => <span className="tnum text-xs">{orDash(p.trade_no)}</span> },
      { key: "voucher", header: "凭证号", cell: (p) => <span className="tnum text-xs">{orDash(p.voucher_no)}</span> },
      { key: "operator", header: "经手人", cell: (p) => <span className="text-xs">{names(p.operator_id)}</span> },
      {
        key: "reversed",
        header: "状态",
        cell: (p) => (p.reversed === 1 ? <ToneBadge tone="danger">已冲销</ToneBadge> : <span className="text-xs text-muted-foreground">有效</span>),
      },
      {
        key: "print",
        header: "小票",
        cell: (p) => (
          <Button
            size="xs"
            variant="ghost"
            disabled={p.reversed === 1 || !station}
            aria-label="打印付款小票"
            onClick={() => {
              if (!station) return;
              void printReceipt({ scenario: "payment_receipt", docNo: p.pay_no, isReprint: true, context: { station, names, payment: p } });
            }}
          >
            <PrinterIcon />
          </Button>
        ),
      },
    ],
    [names, station, printReceipt, methodLabel, orgName],
  );

  async function exportCsv() {
    if (shownPayments.length === 0) {
      toast.error(methodFilter ? "该支付方式在当前期间没有付款流水" : "当前期间没有付款流水");
      return;
    }
    await exportCsvFile({
      filename: csvName(`付款流水_${methodFilter ? methodLabel(methodFilter) + "_" : ""}${from}_${to}`),
      headers: ["付款流水号", "付款时间", "售粮人", "收款人", "汇总单号", "金额元", "方式", "付款账户", "付款账户尾号", "收款银行", "收款户名", "收款账户尾号", "结算单号", "磅单号", "交易流水", "凭证号", "经手人", "状态"],
      rows: shownPayments.map((p) => [
        p.pay_no,
        dateTime(p.paid_at),
        p.party_name, p.payee_name, p.batch_no ?? "",
        p.amount_fen / 100,
        methodLabel(p.method),
        p.payer_account_name ?? "",
        p.payer_account_tail ?? "",
        p.payee_bank_name ?? "", p.payee_holder_name ?? "", p.payee_account_tail ?? "",
        p.settle_no ?? "",
        p.order_no ?? "",
        p.trade_no ?? "",
        p.voucher_no ?? "",
        names(p.operator_id),
        p.reversed === 1 ? "已冲销" : "有效",
      ]),
    });
  }

  useHotkey("ctrl+e", exportCsv, { allowInInput: true });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="付款挂账"
        description={`${from} ~ ${to}：${shownPayments.length} 笔 · 实付合计 ${money(totalFen)}${reversedFen ? `（不含已冲销 ${money(reversedFen)}）` : ""} · 未付清 ${shownCredits.length} 张`}
        actions={
          <>
            <Button size="sm" variant="outline" disabled={orgs.length === 0 || !can("pay.record")} onClick={() => setOrgPayFor(payeeFilter ? Number(payeeFilter) : orgs[0]?.party_id ?? null)}>
              按组织汇总付款
            </Button>
            <Button size="sm" variant="outline" onClick={exportCsv} disabled={shownPayments.length === 0 || !can("data.export")}>
              <DownloadIcon />
              导出（Ctrl+E）
            </Button>
          </>
        }
      />

      <div className={PAGE_CARD}>
        <div className="flex flex-col gap-4">
          <StatCardGrid>
            <StatCard label="期间付款额" value={money(totalFen, false)} unit="元" hint={`${payments.length} 笔`} />
            <StatCard
              label="挂账未付"
              value={money(creditTotal, false)}
              unit="元"
              tone={creditTotal > 0 ? "warning" : "success"}
              hint={allowCredit ? `允许挂账，付款期限 ${dueDays} 天` : "已关闭挂账，出现未付即异常"}
            />
            <StatCard
              label="逾期笔数"
              value={String(overdueRows.length)}
              unit="张"
              tone={overdueRows.length > 0 ? "danger" : "success"}
              hint={overdueRows.length > 0 ? `最长逾期 ${overdueRows[0].overdue_days} 天` : "全部在期内"}
            />
            <StatCard
              label="现金占比"
              value={totalFen ? `${Math.round(((dist.find((d) => d.label === PAYMENT_METHOD.cash)?.fen ?? 0) / totalFen) * 100)}%` : "—"}
              hint="现金超三成会被税务与粮检关注"
            />
          </StatCardGrid>

          <Card size="sm">
            <CardHeader>
              <CardTitle className="text-sm">付款方式分布</CardTitle>
              <CardAction><span className="text-xs text-muted-foreground">按期间内有效流水统计</span></CardAction>
            </CardHeader>
            <CardContent>
              {dist.length === 0 ? (
                <p className="text-sm text-muted-foreground">该期间没有付款记录。</p>
              ) : (
                <BarList
                  items={dist.map((d) => ({ label: d.label, value: d.fen, colorClass: TONE_DOT[d.tone] }))}
                  formatter={(v) => money(v)}
                />
              )}
            </CardContent>
          </Card>

          {!allowCredit && creditTotal > 0 && (
            <CallOut tone="danger" title="已关闭挂账，但仍有未付清的结算单">
              这些单多为关闭挂账之前产生的。要么付清，要么重新打开「允许挂账」。
            </CallOut>
          )}

          <div className="filter-bar flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <InlineField label="统计期间" className="w-80">
              <DateRangePicker value={{ from, to }} onChange={(f, t) => { setFrom(f); setTo(t); }} className={bareControl} />
            </InlineField>
            <InlineField label="收款方" className="w-56">
              <Choose
                aria-label="收款方"
                className={bareControl}
                value={payeeFilter === "" ? ALL : payeeFilter}
                onChange={(v) => setPayeeFilter(v === ALL ? "" : v)}
                options={[
                  { value: ALL, label: "全部" },
                  ...orgs.map((o) => ({ value: String(o.party_id), label: `${o.name}${o.account_tail ? `（尾号 ${o.account_tail}）` : ""}` })),
                ]}
              />
            </InlineField>
            <InlineField label="支付方式" className="w-56">
              <Choose
                aria-label="支付方式"
                className={bareControl}
                value={methodFilter === "" ? ALL : methodFilter}
                onChange={(v) => setMethodFilter(v === ALL ? "" : v)}
                options={methodOptions}
              />
            </InlineField>
            <InlineField label="付款账户" className="w-56">
              <Choose
                aria-label="付款账户"
                className={bareControl}
                value={payerFilter === "" ? ALL : payerFilter}
                onChange={(v) => setPayerFilter(v === ALL ? "" : v)}
                options={[
                  { value: ALL, label: "全部" },
                  { value: "none", label: "未登记" },
                  ...fundAccounts.map((a) => ({ value: String(a.id), label: `${payerAccountLabel(a)}${a.enabled === 1 ? "" : "（停用）"}` })),
                ]}
              />
            </InlineField>
            <InlineField label="付款状态" className="w-36">
              <Choose
                aria-label="付款状态"
                className={bareControl}
                value={payState === "" ? ALL : payState}
                onChange={(v) => setPayState(v === ALL ? "" : (v as typeof payState))}
                options={[
                  { value: ALL, label: "全部" },
                  { value: "valid", label: "有效" },
                  { value: "reversed", label: "已冲销" },
                ]}
              />
            </InlineField>
            <InlineField label="关键字" className="min-w-[18rem] flex-1">
              <Input
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                placeholder="单号 / 售粮人 / 收款人 / 流水号，即时过滤"
                className={bareControl}
              />
            </InlineField>
          </div>

          <DataTable
            columns={columns}
            rows={shownPayments}
            rowKey={(p) => p.pay_no}
            loading={isPending}
            rowClassName={(p) => (p.reversed === 1 ? "text-muted-foreground" : undefined)}
            empty={
              <EmptyState
                title={methodFilter ? "该支付方式在当前期间没有付款流水" : "该期间没有付款流水"}
                description="换一段日期或清空支付方式试试；在结算单详情里登记的付款会出现在这里。"
              />
            }
            toolbar={
              <span className="text-xs text-muted-foreground">
                合计行只加有效流水，已冲销的不计入。{methodFilter ? "已按该支付方式筛选。" : ""}
              </span>
            }
          />

          {/* 直打失败时的兜底预览框：没发起过出票就是 null，不占 DOM */}
          {printFallback}
        </div>
      </div>

      {/* 按组织汇总登记已付：一次汇款一个收款主体/账户/渠道，逐票分摊、可导出分户清单 */}
      <OrgPayDialog open={orgPayFor != null} onClose={() => setOrgPayFor(null)} orgPartyId={orgPayFor} onPaid={() => {
        for (const key of ["payments", "payment-method-dist", "credits", "settlements", "settlement", "orders", "dashboard",
          "disbursement-orgs", "disbursement-org", "disbursement-org-pending", "disbursement-org-batches", "disbursement-org-contracts"]) {
          void qc.invalidateQueries({ queryKey: [key] });
        }
      }} />
    </div>
  );
}
