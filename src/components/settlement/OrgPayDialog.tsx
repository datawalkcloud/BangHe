import { usePayeeAccount } from "@/components/business/PartyBankAccounts";
/**
 * 按代发组织汇总登记付款（规划文档 §页面与操作「付款挂账 › 按组织汇总」）。
 *
 * 与「按人批量付款」（`BatchPayDialog`）是两条路，共用同一个 `payment_record.batch_no`
 * 与逐票分摊内核，区别只在**收款主体**：这一条把整笔汇款钉死付给一家组织。
 *
 * 界面只做两件事——把约束摆给人看、把命令层的话原样上屏：
 *  - 「本次登记」恒等于逐票分摊之和（不另开输入框）。§业务规则 5 要求两者相等，
 *    与其让人填两个数再报错，不如只给一个数；
 *  - 非现金必填流水号、账户只显尾号（组织档案改了账号，这里跟着变，落库的是**付款那一刻**的快照）；
 *  - 提交失败时命令层回的是点名到票号的中文短句（哪张单是谁家的、哪张超额），
 *    整批一条都不写——所以这里不重试、不拆单，只把那句话显示出来。
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { DownloadIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { BatchPayResult, OrgBreakdownRow, OrgPendingRow } from "@/mock/types";
import { usePaymentMethodLabel, useSettlementMethods } from "@/hooks/useLookups";
import { money } from "@/lib/format";
import { csvName } from "@/lib/csv";
import { exportCsvFile } from "@/lib/export-csv";
import { useSession } from "@/store/session";
import { ALL, Choose } from "@/components/business/Choose";
import { Button } from "@/components/ui/button";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Input } from "@/components/ui/input";
import { ToneBadge } from "@/components/business/badges";
import { PayerAccountPicker, usePayerAccount } from "@/components/settlement/PayerAccountPicker";
import { CallOut, SectionTitle } from "@/components/business/layout";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { cn } from "cn";

/** 依据那一档的人话与配色。`basis` 的判据在真库 `build_pending`，这里只负责说出来。 */
const BASIS: Record<OrgPendingRow["basis"], { label: string; tone: "success" | "warning" | "danger" | "neutral" | "info" }> = {
  designated: { label: "已指定", tone: "success" },
  active: { label: "今天有约", tone: "info" },
  expired: { label: "协议已过期", tone: "danger" },
  terminated: { label: "协议已终止", tone: "danger" },
  notstarted: { label: "协议未生效", tone: "warning" },
  none: { label: "缺签约依据", tone: "danger" },
  legacy: { label: "旧代收票", tone: "neutral" },
};

export function OrgPayDialog({
  open,
  onClose,
  orgPartyId,
  presetSettleNos,
  onPaid,
}: {
  open: boolean;
  onClose: () => void;
  /** 从组织详情进来时带上；为 null 时在弹窗里选一家 */
  orgPartyId: number | null;
  /** 预选的票号（台账/待付清单勾好的） */
  presetSettleNos?: Set<string> | null;
  onPaid?: (result: BatchPayResult) => void;
}) {
  const can = useSession((s) => s.can);
  const methodLabel = usePaymentMethodLabel();
  /** 只列**实际渠道**（直付方式）。代收单位不是支付方式，不该出现在这里（§对现有实现的调整） */
  const methodOptions = useSettlementMethods();
  const [pickedOrg, setPickedOrg] = useState<number | null>(orgPartyId);
  const orgId = pickedOrg;

  useEffect(() => {
    if (open) setPickedOrg(orgPartyId);
  }, [open, orgPartyId]);

  const { data: orgs = [] } = useQuery({ queryKey: ["disbursement-org-options"], queryFn: () => api.disbursementOrgOptions(), enabled: open });
  const { data: org } = useQuery({
    queryKey: ["disbursement-org", orgId],
    queryFn: () => api.disbursementOrgGet(orgId!),
    enabled: open && orgId != null,
  });
  const { data: pending, isPending } = useQuery({
    queryKey: ["disbursement-org-pending", orgId],
    queryFn: () => api.disbursementOrgPending(orgId!),
    enabled: open && orgId != null,
  });
  /** 勾选集合分两摊：已指定的（designated）与待确认的（suggest）各一份，各自「全选」只作用在自己那一摊，
   *  绝不把「签约但还没指定收款方」的单和已经指定好的混进同一次全选（规划文档业务规则 1）。
   *  逐票调小的本次金额（分）仍按票号共用（没调过的票按"该单尚欠"整额）。 */
  const [pickedD, setPickedD] = useState<Set<string>>(new Set());
  const [pickedS, setPickedS] = useState<Set<string>>(new Set());
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [method, setMethod] = useState("");
  const payAcct = usePayerAccount(method);
  const receiver = usePayeeAccount(open ? orgId : null, method, true);
  const [tradeNo, setTradeNo] = useState("");
  const [done, setDone] = useState<BatchPayResult | null>(null);

  // 每次重开都从干净的清单起：上一次的勾选留着，最容易造成"以为没勾却付了"。
  // 预选票号只落进「已指定」那一摊（台账/待付清单勾好的本就是已指定的单）。
  useEffect(() => {
    if (!open) return;
    setPickedD(new Set(presetSettleNos ?? []));
    setPickedS(new Set());
    setAmounts({});
    setTradeNo("");
    setDone(null);
  }, [open, presetSettleNos, orgId]);

  const allRows = useMemo(() => [...(pending?.designated ?? []), ...(pending?.suggest ?? [])], [pending]);
  /** 已指定本组织代发的单（可整摊全选） */
  const rows = useMemo(() => allRows.filter((r) => r.designated), [allRows]);
  /** 签约了但结算时没指定收款方的单（「付款时再定」）：单独一摊，勾选＝顺带指定为本组织代发 */
  const suggestRows = useMemo(() => allRows.filter((r) => !r.designated), [allRows]);
  const blocked = (r: OrgPendingRow) =>
    r.legacy || r.basis === "expired" || r.basis === "terminated" || r.basis === "none";
  // P2：不预选渠道。默认停在「现金」等于替出纳认了一笔代发走现金，月底「渠道分布」全是现金、
  // 那个统计再没人敢信——现金/银行转账必须由人显式选一次。
  useEffect(() => {
    if (!open) return;
    setMethod("");
  }, [open, orgId]);

  const pickedAll = useMemo(() => new Set([...pickedD, ...pickedS]), [pickedD, pickedS]);
  const chosen = allRows.filter((r) => pickedAll.has(r.settle_no) && !blocked(r));
  const fenOf = (r: OrgPendingRow) => {
    const raw = amounts[r.settle_no];
    // 只有「从没编辑过」才回退整额；一旦碰过这格（含删成空串/填了非法值）都按 0 计，
    // 交给 badLine 拦住——绝不能「清空输入框＝还按全额提交」（P0-07）。
    if (raw == null) return r.unpaid_fen;
    const t = raw.trim();
    if (t === "") return 0;
    // 拒绝科学计数法/多小数点等怪串：只接受最多两位小数的普通十进制金额
    if (!/^\d+(\.\d{1,2})?$/.test(t)) return Number.NaN;
    const n = Number(t);
    return Number.isFinite(n) ? Math.round(n * 100) : Number.NaN;
  };
  const lines = chosen.map((r) => ({ settle_no: r.settle_no, amount_fen: fenOf(r) }));
  const totalFen = lines.reduce((n, l) => n + l.amount_fen, 0);
  const partyCount = new Set(chosen.map((r) => r.party_id)).size;
  /** 逐票金额必须都在 (0, 尚欠] 内：先把这一格填对，别让命令层去猜人想干什么 */
  const badLine = chosen.find((r) => {
    const f = fenOf(r);
    return Number.isNaN(f) || f <= 0 || f > r.unpaid_fen;
  });
  const needTrade = method !== "" && method !== "cash" && !tradeNo.trim();

  const submit = useMutation({
    mutationFn: () =>
      api.payOrgBatch({
        org_party_id: orgId!,
        lines,
        method: method as never,
        total_fen: totalFen,
        trade_no: tradeNo.trim() || null,
        expected_account_tail: method === "cash" ? null : receiver.tail ?? org?.account_tail ?? null,
        payee_account_id: receiver.id, payer_account_id: payAcct.payerId,
      }),
    onSuccess: (r) => {
      setDone(r);
      toast.success(`已登记付给「${org?.name ?? ""}」${money(r.total_fen)}`);
      onPaid?.(r);
    },
    // 命令层回的是中文短句（点名到票号），整批一条都没写——原样上屏，不改写、不重试
    onError: (e: Error) => toast.error(e.message),
  });

  /** 分户清单（提交后按汇总单号回读，逐票的"该单剩余"由此而来） */
  const { data: breakdown = [] } = useQuery({
    queryKey: ["disbursement-breakdown", done?.batch_no],
    queryFn: () => api.disbursementBreakdown(done!.batch_no, true),
    enabled: !!done,
  });

  const columns = useMemo<Column<OrgPendingRow>[]>(
    () => [
      { key: "party", header: "售粮人", cell: (r) => <span className="whitespace-nowrap">{r.party_name}</span>, sortValue: (r) => r.party_name },
      { key: "settle", header: "结算单号", cell: (r) => <span className="tnum text-xs">{r.settle_no}</span>, sortValue: (r) => r.settle_no },
      { key: "date", header: "业务日", cell: (r) => <span className="tnum text-xs">{r.business_date}</span>, sortValue: (r) => r.business_date },
      { key: "orders", header: "磅单", align: "right", cell: (r) => <span className="tnum">{r.order_count}</span> },
      {
        key: "unpaid",
        header: "该单尚欠",
        align: "right",
        cell: (r) => <span className="tnum">{money(r.unpaid_fen)}</span>,
        sortValue: (r) => r.unpaid_fen,
        footer: (list) => <span className="tnum">{money(list.reduce((n, x) => n + x.unpaid_fen, 0))}</span>,
      },
      {
        key: "basis",
        header: "签约依据",
        cell: (r) => {
          const b = BASIS[r.basis] ?? BASIS.none;
          return (
            <span className="flex items-center gap-1.5">
              <ToneBadge tone={b.tone}>{b.label}</ToneBadge>
              {r.designated ? null : <span className="text-xs text-muted-foreground">待确认</span>}
            </span>
          );
        },
      },
      {
        key: "amount",
        header: "本次分摊（元）",
        align: "right",
        cell: (r) =>
          blocked(r) ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : (
            <Input
              className={cn(bareControl, "tnum h-7 w-28 text-right")}
              inputMode="decimal"
              aria-label={`${r.settle_no} 本次分摊金额`}
              value={amounts[r.settle_no] ?? (r.unpaid_fen / 100).toFixed(2)}
              onChange={(e) => setAmounts((m) => ({ ...m, [r.settle_no]: e.target.value }))}
              onClick={(e) => e.stopPropagation()}
            />
          ),
      },
    ],
    [amounts],
  );

  function exportBreakdown(rowsToExport: OrgBreakdownRow[]) {
    void exportCsvFile({
      filename: csvName(`代发分户清单_${org?.name ?? ""}_${done?.batch_no ?? "本次"}`),
      headers: ["付款时间", "农户姓名", "农户编号", "结算单号", "本次分摊元", "该单剩余元", "实际收款方", "支付渠道", "交易流水", "汇总付款单号"],
      rows: rowsToExport.map((r) => [
        r.paid_at,
        r.party_name,
        r.party_code,
        r.settle_no,
        r.amount_fen / 100,
        r.remaining_fen / 100,
        r.payee_name,
        methodLabel(r.method),
        r.trade_no ?? "",
        r.batch_no ?? "",
      ]),
      unit: "行分户明细",
    });
  }

  return (
    <Dialog open={open} onOpenChange={(v) => (v ? null : onClose())}>
      <DialogContent className="max-h-[92vh] w-[min(96vw,68rem)] max-w-none gap-4 overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{done ? "代发付款已登记" : "按组织登记已付"}</DialogTitle>
          <DialogDescription>
            {done
              ? `汇总付款单 ${done.batch_no}，本次合计 ${money(done.total_fen)}。分户明细可导出或按票打印，农户是否已从组织领到款由组织另行回执。`
              : "一次汇款只对应一个收款主体、一个收款账户和一种渠道；可跨农户，不可夹带本人直付或别家组织。"}
          </DialogDescription>
        </DialogHeader>

        {orgs.length === 0 ? (
          <CallOut tone="info" title="还没有启用代发资格的组织">
            先到「往来结算 › 代发组织」从已有单位启用资格并维护签约，再回来登记付款。
          </CallOut>
        ) : null}

        {!done && (
          <div className="filter-bar flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <InlineField label="收款方" className="w-72">
              <Choose
                aria-label="收款方"
                className={bareControl}
                value={orgId == null ? ALL : String(orgId)}
                onChange={(v) => setPickedOrg(v === ALL ? null : Number(v))}
                options={[{ value: ALL, label: "请选择" }, ...orgs.map((o) => ({ value: String(o.party_id), label: o.name }))]}
              />
            </InlineField>
            <InlineField label="支付方式" className="w-52">
              <Choose
                aria-label="支付方式"
                className={bareControl}
                value={method === "" ? ALL : method}
                onChange={(v) => { setMethod(v === ALL ? "" : v); setTradeNo(""); }}
                options={[{ value: ALL, label: "请选择" }, ...methodOptions.map((m) => ({ value: m.value, label: m.label }))]}
              />
            </InlineField>
            <InlineField label="交易流水号" className="w-64">
              <Input value={tradeNo} onChange={(e) => setTradeNo(e.target.value)} placeholder={method === "cash" ? "现金可不填" : "银行回单上的流水号"} className={bareControl} />
            </InlineField>
            {payAcct.needed && (
              <PayerAccountPicker
                className="w-64"
                accounts={payAcct.accounts}
                value={payAcct.payerId}
                onChange={payAcct.setPayerId}
                disabled={submit.isPending}
                invalid={payAcct.invalid}
              />
            )}
          </div>
        )}

        {!org && !done && (
          <p className="text-sm text-muted-foreground">先确认收款方，再选支付方式——账户以组织档案的现值为准，登记后落进流水快照。</p>
        )}

        {org && !done && receiver.picker}
        {org && !done && method !== "cash" && method !== "bank" && (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-xs">
            <span>户名 <b className="text-foreground">{org.bank_account_name || org.name}</b></span>
            <span>开户行 {org.bank_name ?? "未登记"}</span>
            <span>账户尾号 <span className="tnum">{org.account_tail ?? "未登记"}</span></span>
            {method && !org.account_tail ? <span className="text-danger">档案缺银行账号，先补档案或改现金</span> : null}
          </div>
        )}

        {!done ? (
          <>
            <DataTable
              columns={columns}
              rows={rows}
              rowKey={(r) => r.settle_no}
              loading={isPending}
              selected={pickedD}
              onSelectedChange={setPickedD}
              isRowSelectable={(r) => !blocked(r)}
              dense
              empty={
                orgId == null ? (
                  <p className="py-8 text-center text-sm text-muted-foreground">选一家组织后列出它名下已指定代发的待付粮款。</p>
                ) : (
                  <p className="py-8 text-center text-sm text-muted-foreground">这家组织当前没有「已指定代发」的待付单。下面「待确认」里是已签约、但结算时没指定收款方的单。</p>
                )
              }
            />
            {suggestRows.length > 0 && (
              <>
                <SectionTitle extra={<span className="text-xs text-muted-foreground">勾选即顺带指定为本组织代发，不计入整摊全选</span>}>
                  待确认（签约未指定）
                </SectionTitle>
                <DataTable
                  columns={columns}
                  rows={suggestRows}
                  rowKey={(r) => r.settle_no}
                  selected={pickedS}
                  onSelectedChange={setPickedS}
                  isRowSelectable={(r) => !blocked(r)}
                  dense
                />
              </>
            )}
            <DialogFooter className="items-center gap-2 border-t pt-3">
              <span className="mr-auto text-xs text-muted-foreground">
                {partyCount} 户 · {chosen.length} 张单 · 本次登记 <b className="tnum text-foreground">{money(totalFen)}</b>
                {badLine ? ` · 「${badLine.settle_no}」的分摊要在 0 与该单尚欠之间` : ""}
              </span>
              <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
              <Button
                size="sm"
                disabled={!can("pay.record") || !method || chosen.length === 0 || !!badLine || needTrade || payAcct.invalid || receiver.invalid || !org || org.status !== "active" || (method !== "cash" && !org.account_tail && !receiver.id) || submit.isPending}
                onClick={() => submit.mutate()}
              >
                {submit.isPending ? "登记中…" : `登记已付${org ? org.name : ""} ${money(totalFen)}`}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <SectionTitle extra={<span className="text-xs text-muted-foreground">{breakdown.length} 行，逐票一条流水</span>}>分户明细</SectionTitle>
            <div className="max-h-[40vh] overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="text-xs text-muted-foreground">
                  <tr className="border-b">
                    <th className="py-1.5 text-left font-normal">农户</th>
                    <th className="py-1.5 text-left font-normal">结算单号</th>
                    <th className="py-1.5 text-right font-normal">本次分摊</th>
                    <th className="py-1.5 text-right font-normal">该单剩余</th>
                  </tr>
                </thead>
                <tbody>
                  {breakdown.map((r) => (
                    <tr key={r.pay_no} className="border-b border-border/60 last:border-0">
                      <td className="py-1.5">{r.party_name}<span className="ml-1 text-xs text-muted-foreground">{r.party_code}</span></td>
                      <td className="tnum text-xs">{r.settle_no}</td>
                      <td className="tnum py-1.5 text-right">{money(r.amount_fen)}</td>
                      <td className="tnum py-1.5 text-right text-muted-foreground">{money(r.remaining_fen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <DialogFooter className="gap-2 border-t pt-3">
              <Button variant="outline" size="sm" disabled={!can("data.export") || breakdown.length === 0} onClick={() => exportBreakdown(breakdown)}>
                <DownloadIcon />
                导出分户清单
              </Button>
              <Button size="sm" onClick={onClose}>完成</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
