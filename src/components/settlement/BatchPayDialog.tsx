import { usePayeeAccount } from "@/components/business/PartyBankAccounts";
/**
 * 批量付款弹窗（多张结算单汇总核销，共享一个 HZ 汇总付款单号）。
 *
 * 入口在「结算台账」页头；也可以从台账勾选票带入（`preset`）。两步走，不是一步搜票直接勾：
 *  1. **先定人**：关键字搜的是**票**（settle_no / 售粮人 LIKE），一个常见姓会把
 *     几十个不同张姓人的未付票混在一张列表里；先按人归组让人选，选定后只列此人的票，
 *     是最不容易勾错的路径。
 *  2. 再勾票：默认全选（每票按当前尚欠全额合计），可勾掉个别票；整批走
 *     `api.payBatch`，命令层在一个事务里逐票复核（查无此单 / 已撤销 / 超额），
 *     任一票非法整批拒绝——这里的前端校验只是让人少跑一步。
 *
 *  跨人合并：台账勾选带入的票允许跨售粮人（勾选时前端弹提示确认），弹窗里照常逐票
 *  勾选与核销；同一人的手动路径仍按人归组。命令层不再把跨人当错误拦下。
 *
 * 付清的票下次查询不再出现（列表只取未付清且未撤销），所以"已经支付的票据
 * 不再显示"不靠本弹窗记状态，靠查询口径本身。登记成功后逐票自动出结算凭证
 * （与 `PayForm` 同一场景同一开关）：农户每张票都握得住纸。
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SearchIcon, UsersIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { BatchPayLine, Settlement } from "@/mock/types";
import type { PaymentMethod } from "@/lib/constants";
import { money, rmbUpper } from "@/lib/format";
import { SETTLEMENT_SCAN_LIMIT } from "@/lib/reports-native";
import { usePaymentMethods, usePaymentMethodLabel, useStaffNames, useSetting, useStation } from "@/hooks/useLookups";
import { actorId, useSession } from "@/store/session";
import { PaymentMethodPicker } from "@/components/settlement/PaymentMethodPicker";
import { PayerAccountPicker, usePayerAccount } from "@/components/settlement/PayerAccountPicker";
import { MoneyLine } from "@/components/business/NumField";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { KeypadInput, alnumKeys } from "@/components/ui/keypad";
import { Label } from "@/components/ui/label";
import { useSilentReceiptPrint } from "@/components/print/receipt/useSilentPrint";
import { toOrg, unpaidFen } from "@/lib/settle-gate";

/** 按人归组：同一 party_id 的未付票聚成一团（party_id 是"同一个人"的权威口径）。
 *  已指定代发组织的票**不进这一条路**（§业务规则 5：一次汇款只有一个收款主体），
 *  它们走「付款挂账 › 按组织汇总付款」——命令层 `pay_batch` 同样会拒收，这里先不给人勾。 */
function groupByParty(rows: Settlement[]) {
  const map = new Map<number, { partyId: number; name: string; rows: Settlement[] }>();
  for (const s of rows) {
    if (toOrg(s)) continue;
    const g = map.get(s.party_id);
    if (g) g.rows.push(s);
    else map.set(s.party_id, { partyId: s.party_id, name: s.party_name, rows: [s] });
  }
  return [...map.values()].sort((a, b) => b.rows.length - a.rows.length || a.name.localeCompare(b.name));
}

export function BatchPayDialog({
  open,
  onClose,
  preset,
}: {
  open: boolean;
  onClose: () => void;
  /** 从台账勾选带入：指定售粮人 + 票号集合。与第一步定人同一约束（汇总付款只对同一个人开） */
  preset?: { partyId: number; settleNos: Set<string> } | null;
}) {
  const names = useStaffNames();
  const can = useSession((s) => s.can);
  const { data: station } = useStation();
  const autoPrintVoucher = useSetting("auto_print_settlement_voucher").raw !== "false";
  const queryClient = useQueryClient();
  const { print: printReceipt, preview: printFallback } = useSilentReceiptPrint();
  const methodLabel = usePaymentMethodLabel();
  // 按人汇总只付给本人，组织代发走按组织汇总。
  const { data: methods = [] } = usePaymentMethods();

  // 第一步：定人。关键字显式提交（回车 / 按钮），不吃输入中态
  const [kw, setKw] = useState("");
  const [applied, setApplied] = useState("");
  const [partyId, setPartyId] = useState<number | null>(null);
  // 第二步：勾票（settle_no 集合）与付款方式
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [method, setMethod] = useState<PaymentMethod | "">("");
  const payAcct = usePayerAccount(method);
  const [tradeNo, setTradeNo] = useState("");

  const { data: unpaidRows = [], isPending } = useQuery({
    queryKey: ["settlements", "batch-unpaid", applied],
    queryFn: () => api.listSettlements({ keyword: applied, unpaidOnly: true, limit: SETTLEMENT_SCAN_LIMIT }),
    enabled: open,
  });
  const groups = useMemo(() => groupByParty(unpaidRows), [unpaidRows]);
  // 勾选带入（可能跨人）：直接按带入的票号从未付全集里取行，不按人归组——
  // 跨人时 grouped 里不存在包含全部票的组，按组找会把别的售粮人的票静默丢掉
  const presetRows = useMemo(() => (preset ? unpaidRows.filter((s) => preset.settleNos.has(s.settle_no)) : null), [preset, unpaidRows]);
  const chosen = useMemo(() => {
    if (presetRows) {
      if (presetRows.length === 0) return null;
      const names = new Set(presetRows.map((s) => s.party_name));
      return {
        partyId: preset!.partyId,
        name: names.size === 1 ? presetRows[0].party_name : `${names.size} 位售粮人`,
        rows: presetRows,
      };
    }
    return groups.find((g) => g.partyId === partyId) ?? null;
  }, [presetRows, preset, groups, partyId]);
  const pickedRows = useMemo(() => (chosen ? chosen.rows.filter((s) => picked.has(s.settle_no)) : []), [chosen, picked]);
  const parties = new Set(pickedRows.map(s => s.party_id));
  const receiver = usePayeeAccount(parties.size === 1 ? pickedRows[0].party_id : null, method);
  const totalFen = pickedRows.reduce((n, s) => n + unpaidFen(s), 0);
  const lines = useMemo<BatchPayLine[]>(
    () => pickedRows.map((s) => ({ settle_no: s.settle_no, amount_fen: unpaidFen(s) })),
    [pickedRows],
  );

  const tradeErr = method !== "" && method !== "cash" && tradeNo.trim() === "" ? "非现金付款请填写交易流水号" : "";
  const blocked = pickedRows.length === 0 || method === "" || !!tradeErr || payAcct.invalid || receiver.invalid || totalFen <= 0 || !can("pay.record");

  function pickParty(id: number | null) {
    setPartyId(id);
    setPicked(new Set(groups.find((g) => g.partyId === id)?.rows.map((s) => s.settle_no) ?? []));
    setMethod("");
    setTradeNo("");
  }

  function reset() {
    setKw("");
    setApplied("");
    pickParty(null);
  }

  // 台账勾选带入：票号集合原样落勾选（可能跨人，前端已弹确认）；带入的票若已被付清，
  // 会自然从未付全集里消失，勾选数量随之减少。全没了就落到"刚被付清"的兜底文案。
  useEffect(() => {
    if (!open || !preset) return;
    setPartyId(preset.partyId);
    setPicked(new Set(preset.settleNos));
    setMethod("");
    setTradeNo("");
  }, [open, preset]);

  const pay = useMutation({
    mutationFn: () =>
      api.payBatch({ lines, method: method as PaymentMethod, operator_id: actorId(), trade_no: tradeNo.trim() || null, payee_account_id: receiver.id, payer_account_id: payAcct.payerId }),
    onSuccess: (r) => {
      toast.success(`汇总付款 ${r.batch_no}：已核销 ${r.settlements.length} 张，共 ${money(r.total_fen)}（${methodLabel(method)}）`);
      for (const key of [["settlements"], ["credits"], ["payments"], ["dashboard"], ["orders"]]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      // 逐票出结算凭证（票面用回执里的新状态，不用手上这份缓存）；站点关掉自动出票就不出纸
      if (autoPrintVoucher && can("print") && station) {
        for (const s of r.settlements) {
          void printReceipt({ scenario: "settlement_voucher", docNo: s.settle_no, isReprint: false, context: { station, names, settlement: s } });
        }
      }
      pickParty(null);
      onClose();
    },
    // 命令层回的是人话（"结算单 JS… 已付清 / 超出未付余额 / 只能付同一个人的票据"），原样上屏。
    // 整批回滚意味着什么都没付：把列表重取一遍，让人对着最新余额重新勾。
    onError: (e) => {
      toast.error(e instanceof Error && e.message ? e.message : "批量付款失败，请重试");
      void queryClient.invalidateQueries({ queryKey: ["settlements", "batch-unpaid", applied] });
    },
  });

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">批量付款 · 付给售粮人本人</DialogTitle>
        </DialogHeader>
        {!can("pay.record") ? (
          <p className="py-4 text-center text-xs text-destructive">
            登记付款需要出纳或站长权限。请换当班出纳或站长的账号登录。
          </p>
        ) : partyId == null ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-end gap-2">
              <Label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
                售粮人姓名 / 结算单号
                <Input
                  value={kw}
                  onChange={(e) => setKw(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      setApplied(kw.trim());
                      setPartyId(null);
                    }
                  }}
                  placeholder="输入姓名等关键字，回车查询"
                  className="h-8 text-sm"
                />
              </Label>
              <Button size="sm" onClick={() => { setApplied(kw.trim()); setPartyId(null); }}>
                <SearchIcon />
                查询
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">只列未付清的结算单，按人归组；已付清的票不会再出现。</p>
            <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
              {groups.map((g) => {
                const unpaid = g.rows.reduce((n, s) => n + unpaidFen(s), 0);
                return (
                  <li key={g.partyId}>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto w-full justify-start gap-3 px-3 py-2 text-sm"
                      onClick={() => pickParty(g.partyId)}
                    >
                      <UsersIcon className="text-muted-foreground" />
                      <span className="font-medium">{g.name}</span>
                      <span className="tnum text-xs text-muted-foreground">{g.rows.length} 张未付</span>
                      <span className="tnum ml-auto font-medium text-warning">{money(unpaid)}</span>
                    </Button>
                  </li>
                );
              })}
              {!isPending && groups.length === 0 && (
                <li className="py-6 text-center text-xs text-muted-foreground">
                  {applied ? `没有匹配「${applied}」的未付结算单` : "输入关键字开始查询"}
                </li>
              )}
            </ul>
          </div>
        ) : chosen ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-baseline justify-between gap-3 border-b pb-2">
              <span className="text-sm font-medium">{chosen.name}</span>
              <Button size="xs" variant="ghost" onClick={() => pickParty(null)}>
                换一个人
              </Button>
            </div>
            <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto">
              {chosen.rows.map((s) => {
                const unpaid = unpaidFen(s);
                return (
                  <li key={s.settle_no} className="flex items-center gap-2 rounded px-1 py-1 text-sm hover:bg-muted/50">
                    <Checkbox
                      aria-label={`选择 ${s.settle_no}`}
                      checked={picked.has(s.settle_no)}
                      onCheckedChange={(v) =>
                        setPicked((prev) => {
                          const next = new Set(prev);
                          if (v) next.add(s.settle_no);
                          else next.delete(s.settle_no);
                          return next;
                        })
                      }
                    />
                    <span className="tnum font-medium">{s.settle_no}</span>
                    <span className="tnum text-xs text-muted-foreground">
                      {s.business_date} · {s.order_count} 张磅单 · 应付 {money(s.payable_fen)} · 已付 {money(s.paid_fen)}
                    </span>
                    <span className="tnum ml-auto font-medium text-warning">{money(unpaid)}</span>
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-col gap-1 border-y py-2 text-xs">
              <MoneyLine label="本次合计" valueFen={totalFen} emphasis hint={`${pickedRows.length} 张 · ${rmbUpper(totalFen)}`} />
            </div>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              支付渠道
              <PaymentMethodPicker
                rows={methods}
                value={method}
                onChange={(code) => setMethod(code as PaymentMethod)}
                invalid={method === ""}
                exclude={["credit_writeoff"]}
              />
            </Label>
            {method === "" && <p className="-mt-2 text-xs text-destructive">请选择支付渠道</p>}
            {payAcct.needed && (
              <PayerAccountPicker
                accounts={payAcct.accounts}
                value={payAcct.payerId}
                onChange={payAcct.setPayerId}
                disabled={pay.isPending}
                invalid={payAcct.invalid}
              />
            )}
            {receiver.picker}
            {parties.size > 1 && method === "bank" && <p className="text-xs text-warning">跨户汇总不共用收款账号。如需记录各户账号，请按户分别登记。</p>}
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              交易流水号 / 凭证号
              <KeypadInput
                aria-label="交易流水号"
                aria-invalid={tradeErr ? true : undefined}
                value={tradeNo}
                onChangeValue={setTradeNo}
                keys={alnumKeys()}
                columns={9}
                maxLength={32}
                toggleLabel="键盘"
                autoComplete="off"
                placeholder="现金可不填"
                inputClassName="tnum text-sm"
              />
              {!!tradeErr && <span className="text-destructive">{tradeErr}</span>}
            </Label>
            <div className="flex items-center gap-2">
              <Button size="sm" className="flex-1" disabled={blocked || pay.isPending} onClick={() => pay.mutate()}>
                {pay.isPending ? "登记中…" : `确认汇总付款 ${money(totalFen)}`}
              </Button>
              <Button size="sm" variant="ghost" onClick={reset}>
                重来
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              每张票按当前尚欠全额核销，全部写进同一个汇总付款单号；登记成功后逐票自动打结算凭证。
              若其中一张刚在别处被付过，整批会被拦下——刷新后重新勾选即可。
            </p>
          </div>
        ) : (
          <p className="py-4 text-center text-xs text-muted-foreground">这个人名下的未付票刚被付清了，重新查询一次。</p>
        )}
        {printFallback}
      </DialogContent>
    </Dialog>
  );
}
