/** 单笔补付。收款选择只保存在当前表单，确认时与流水一起提交。 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BanknoteIcon, CheckIcon, LandmarkIcon, UserIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { PaymentMethod } from "@/lib/constants";
import { money, rmbUpper } from "@/lib/format";
import { unpaidFen } from "@/lib/settle-gate";
import { usePaymentMethods, usePaymentMethodLabel, useStaffNames, useStation, useSetting } from "@/hooks/useLookups";
import { actorId, useSession } from "@/store/session";
import { PaymentMethodCascader } from "@/components/settlement/PaymentMethodCascader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { KeypadInput, alnumKeys, digitKeys } from "@/components/ui/keypad";
import { useSilentReceiptPrint } from "@/components/print/receipt/useSilentPrint";
import type { Settlement } from "@/mock/types";

export function PayForm(props: { settlement: Settlement; onPaid?: (paid: Settlement) => void }) {
  const s = props.settlement;
  return <TicketPayment key={[s.settle_no, s.payee_choice, s.payee_party_id, s.contract_id, s.paid_fen].join("/")} {...props} />;
}

function TicketPayment({ settlement, onPaid }: { settlement: Settlement; onPaid?: (paid: Settlement) => void }) {
  const names = useStaffNames();
  const can = useSession((s) => s.can);
  const { data: station } = useStation();
  // 默认开：参数还没读回来时 raw 是 undefined，只认显式 "false"，
  // 不能按"缺省关"把升级后第一笔付款的凭据静默吞掉
  const autoPrintVoucher = useSetting("auto_print_settlement_voucher").raw !== "false";
  const queryClient = useQueryClient();
  const settleNo = settlement.settle_no;
  const left = unpaidFen(settlement);
  const methodLabel = usePaymentMethodLabel();
  const { data: methods = [] } = usePaymentMethods();
  const [amountYuan, setAmountYuan] = useState("");
  const [method, setMethod] = useState<PaymentMethod | "">("");
  const [tradeNo, setTradeNo] = useState("");
  // 默认不预选：即便旧单标为 self，也让用户自己确认「本人领取 / 组织代发」，未选前不放开付款区
  const [choice, setChoice] = useState<"self" | number | null>(null);
  const [remark, setRemark] = useState("");
  const [reviewed, setReviewed] = useState("");
  const original = settlement.payee_choice ?? "unset";
  const unset = original === "unset";
  const lockedOrg = original === "org";
  const ambiguous = (!!settlement.agency_method_code && !lockedOrg) || (unset && settlement.paid_fen > 0)
    || (lockedOrg && !settlement.payee_party_id);
  // 升级时无旧代收码的历史单也标为 self。未付可按有效签约改付，已有流水由后端再次拦截。
  const canChoose = !ambiguous && (unset || (original === "self" && settlement.paid_fen === 0 && left > 0));
  const contract = useQuery({
    queryKey: ["party-effective-contract", settlement.party_id],
    queryFn: () => api.partyEffectiveContract(settlement.party_id),
    enabled: canChoose || lockedOrg,
  });
  const signed = contract.data;
  const selectedOrg = canChoose && signed && choice === signed.id;
  const toOrg = lockedOrg || !!selectedOrg;
  const orgId = lockedOrg ? settlement.payee_party_id : selectedOrg ? signed.org_party_id : null;
  const contractId = lockedOrg ? settlement.contract_id : selectedOrg ? signed.id : null;
  const org = useQuery({
    queryKey: ["disbursement-org", orgId],
    queryFn: () => api.disbursementOrgGet(orgId!),
    enabled: !!orgId,
  });
  const needsReview = lockedOrg && (!contractId || signed?.id !== contractId || signed?.org_party_id !== orgId);
  const lostContract = canChoose && !signed && typeof choice === "number";
  const needsChoice = canChoose && ((!!signed && choice !== "self" && !selectedOrg) || lostContract);
  const recipient = lockedOrg ? settlement.payee_name : selectedOrg ? signed.org_name : settlement.party_name;
  const payeeOrg = org.data;
  const selected = methods.find((m) => m.code === method && m.kind === "direct" && m.is_active === 1);
  const { data: party } = useQuery({
    queryKey: ["party", settlement.party_id],
    queryFn: () => api.getParty(settlement.party_id),
    enabled: !toOrg && !needsChoice && method === "bank",
  });
  const isTransfer = method === "bank";
  const profileAccount = party?.bank_account?.trim() ?? "";
  const accountTail = profileAccount.length > 4 ? profileAccount.slice(-4) : profileAccount;
  const accountHolder = party?.bank_account_name?.trim() || party?.name || "";
  /** null＝还没手动决定（转账且有档案账号时默认带上）；true/false＝点过那枚选择器 */
  const [attachOverride, setAttachOverride] = useState<boolean | null>(null);
  // 组织代发的单：收款账户是那家组织（后端 `apply_ticket_payment` 一律取组织档案、忽略此处传值），
  // 绝不能再把**农户**的卡带进流水——这正是「明明付给村集体、流水却存了农户卡」的由来。
  const orgDesignatedForAccount = toOrg || needsChoice;
  const attachAccount = !orgDesignatedForAccount && isTransfer && !!profileAccount && (attachOverride ?? true);
  const payAccount = attachAccount ? profileAccount : null;
  /** 直连打印失败时 hook 给出的兜底预览框，没发起过出票就是 null，不占 DOM */
  const { print: printReceipt, preview: printFallback } = useSilentReceiptPrint();

  const amountFen = Math.round((Number(amountYuan) || 0) * 100);
  // 校验错误按字段归位：红框 + 紧贴控件的红字，不在表单下方聚合清单
  const amountErr = amountYuan.trim() === ""
    ? "请填写本次付款金额"
    : !/^\d+(?:\.\d{1,2})?$/.test(amountYuan.trim()) || !Number.isSafeInteger(amountFen) || amountFen <= 0
      ? "请输入大于零、最多两位小数的金额"
      : amountFen > left
        ? `超出未付余额 ${money(left)}`
        : "";
  const tradeErr = method && method !== "cash" && !tradeNo.trim() ? "非现金付款请填写交易流水号" : "";
  const reviewKey = JSON.stringify([orgId, contractId, method, amountFen, tradeNo, payeeOrg?.account_tail]);
  const loading = ((canChoose || lockedOrg) && contract.isPending) || (toOrg && org.isPending);
  const failed = ((canChoose || lockedOrg) && contract.isError) || (toOrg && org.isError);
  const missingAccount = toOrg && method && method !== "cash" && payeeOrg && !payeeOrg.account_tail;
  const blocked = !can("pay.record") || ambiguous || loading || failed || !!needsChoice || !selected ||
    !!(amountErr || tradeErr || missingAccount) || (needsReview && reviewed !== reviewKey);

  /**
   * 登记成功后自动出结算凭证（票面用返回值，不用手上这份缓存）：`payment_add` 回的是
   * 写库后重新读出来的那一行，已付与付款状态都是刚登记完的——照旧数据印，票面上「已付」
   * 还是登记前那个数。票种是**结算凭证**（整单，不是付款小票），且每次登记都出：
   * 分次付款时每笔都有一张纸，农户每拿一笔钱都握得住凭据。
   */
  const printVoucher = (paid: Settlement) => {
    // 站点关掉自动出凭证就不出纸；详情页「打印凭证」是手动路，不受这枚开关影响
    if (!autoPrintVoucher) return;
    // 没有出票权就压根不该出纸（页头那枚「打印凭证」同样是禁用的）
    if (!can("print")) return;
    if (!station) {
      toast.warning("结算凭证没能出纸：站点信息还没载入，请到「结算台账」按单号补打一张");
      return;
    }
    void printReceipt({
      scenario: "settlement_voucher",
      docNo: paid.settle_no,
      // 这一单在「登记付款」这条路上的首次出票，不是补打
      isReprint: false,
      context: { station, names, settlement: paid },
    });
  };

  const pay = useMutation({
    mutationFn: () =>
      api.recordPayment({
        settle_no: settleNo,
        amount_fen: amountFen,
        method: method as PaymentMethod,
        operator_id: actorId(),
        trade_no: tradeNo.trim() || null,
        account: payAccount,
        confirm_terminated: needsReview && reviewed === reviewKey,
        expected_account_tail: toOrg && method !== "cash" ? payeeOrg?.account_tail ?? null : null,
        remark: remark.trim() || null,
        target: { original_choice: original, party_id: orgId ?? settlement.party_id, contract_id: contractId ?? null, reason: remark.trim() || undefined },
      }),
    onSuccess: (s) => {
      if (!s) {
        toast.error("登记失败：未找到该结算单");
        return;
      }
      toast.success(`已登记付款 ${money(amountFen)}（${methodLabel(method)}）`);
      setRemark("");
      setChoice(null);
      setReviewed("");
      setAmountYuan("");
      setTradeNo("");
      setMethod("");
      setAttachOverride(null);
      for (const key of [
        ["settlement", settleNo],
        ["settlement-of-order"],
        ["order"],
        ["settlements"],
        ["payments"],
        ["credits"],
        ["dashboard"],
        ["orders"],
        ["audits"], ["payment-method-dist"], ["disbursement-orgs"], ["disbursement-org"],
        ["disbursement-org-pending"], ["disbursement-org-batches"], ["disbursement-org-contracts"],
      ]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      printVoucher(s);
      onPaid?.(s);
    },
    // 真库闸门回的是人话（"本次付款 X 元超出未付余额 Y 元"、"本结算单已撤销"），原样送到眼前
    onError: (e) => toast.error(e instanceof Error && e.message ? e.message : "登记失败，请重试"),
  });

  return (
    <div className="flex flex-col gap-3">
      <section className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm">
        <div className="flex items-center justify-between gap-2">
          <b>本单收款方</b>
          <span className="text-xs text-muted-foreground">尚欠 {money(left)}</span>
        </div>
        {ambiguous ? <p className="text-destructive">原收款记录不完整，请先核对历史单据。</p>
          : failed ? <Button variant="outline" size="sm" onClick={() => { void contract.refetch(); if (orgId) void org.refetch(); }}>读取失败，重新核对</Button>
          : loading ? <p>正在核对收款信息…</p>
          : lostContract ? <Button variant="outline" onClick={() => { setChoice("self"); setMethod(""); setTradeNo(""); }}>协议已失效，改付本人</Button>
          : canChoose && signed ? (
            <div className="space-y-2" role="group" aria-label="选择本单收款方">
              <div className="grid grid-cols-2 gap-2">
                {([
                  { id: "self", icon: UserIcon, title: "本人领取", name: settlement.party_name },
                  { id: signed.id, icon: LandmarkIcon, title: "组织代发", name: signed.org_name },
                ] as const).map((o) => {
                  const Icon = o.icon;
                  const active = choice === o.id;
                  return (
                    <button key={o.id} type="button" aria-pressed={active} disabled={pay.isPending}
                      onClick={() => { setChoice(o.id); setRemark(""); setAttachOverride(null); setMethod(""); setTradeNo(""); }}
                      className={`relative flex items-center gap-2.5 rounded-xl border p-2.5 text-left transition-all ${
                        active
                          ? "border-primary bg-primary/[0.06] shadow-sm ring-1 ring-primary/20"
                          : "border-input bg-background hover:border-primary/40 hover:bg-muted/50"
                      } ${pay.isPending ? "cursor-not-allowed opacity-60" : ""}`}>
                      <span className={`flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors ${
                        active ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"
                      }`}>
                        <Icon className="size-[18px]" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className={`block text-sm font-semibold leading-tight ${active ? "text-primary" : ""}`}>{o.title}</span>
                        <span className="mt-0.5 block truncate text-xs text-muted-foreground">{o.name}</span>
                      </span>
                      <span className={`absolute right-2 top-2 flex size-4 items-center justify-center rounded-full border transition-all ${
                        active ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background"
                      }`}>
                        {active && <CheckIcon className="size-3" strokeWidth={3} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-muted-foreground">只对本单生效。首次付款后，余款将付给同一收款方。</p>
            </div>
          ) : <p>{lockedOrg ? "组织代发" : "本人领取"} · <b>{recipient}</b></p>}
        {!ambiguous && !failed && !loading && !lockedOrg && !canChoose && settlement.paid_fen > 0 && (
          <p className="text-xs text-muted-foreground">本单已部分付款，余款继续付给本人。</p>
        )}
        {canChoose && !signed && !loading && !failed && (
          <p className="text-xs text-muted-foreground">该农户今天没有生效中的代发协议。</p>
        )}
        {toOrg && !loading && !failed && (
          <div className="space-y-1 text-xs text-muted-foreground">
            <p>售粮人 {settlement.party_name} · 确认后记为粮站已付给代发单位</p>
            {payeeOrg && method !== "cash" && <p>户名 {payeeOrg.bank_account_name || payeeOrg.name} · {payeeOrg.bank_name || "开户行未登记"} · {payeeOrg.account_tail ? "尾号 " + payeeOrg.account_tail : "未登记账号"}</p>}
            {missingAccount && <p className="text-destructive">请先补全组织收款账户。</p>}
          </div>
        )}
      </section>
      {!loading && !failed && !ambiguous && !needsChoice && (
        <>
          <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
            支付渠道
            <PaymentMethodCascader
              rows={methods}
              allowAgency={false}
              value={method}
              onChange={(v) => { setMethod(v); setTradeNo(""); setReviewed(""); }}
              disabled={pay.isPending}
              invalid={method === ""}
              exclude={["credit_writeoff"]}
            />
          </Label>
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>本次金额（元）</span>
            <KeypadInput
              aria-label="本次付款金额"
              aria-invalid={amountErr ? true : undefined}
              value={amountYuan}
              onChangeValue={setAmountYuan}
              keys={digitKeys({ decimalPoint: true })}
              columns={6}
              maxLength={12}
              toggleLabel="数字"
              inputMode="decimal"
              autoComplete="off"
              placeholder={String(left / 100)}
              inputClassName="tnum text-base"
            />
            {!!amountErr && <span className="text-destructive">{amountErr}</span>}
            <Button
              type="button"
              variant="outline"
              className="h-8 self-stretch text-sm"
              onClick={() => setAmountYuan(String(left / 100))}
            >
              全额付清 {money(left)}
            </Button>
            <span className="text-[11px]">
              尚欠 <span className="tnum">{money(left)}</span>（{rmbUpper(left)}），改小即为分次付款。
            </span>
          </div>
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>交易流水号 / 凭证号</span>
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
          </div>
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>备注（选填）</span>
            <Input
              aria-label="付款备注"
              value={remark}
              onChange={(e) => setRemark(e.target.value)}
              maxLength={60}
              autoComplete="off"
              placeholder="随手记一句，如“尾款”“代付某某”等，仅本笔留档"
              disabled={pay.isPending}
            />
          </div>
          {isTransfer && profileAccount && !orgDesignatedForAccount && (
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>收款账户（来自农户档案）</span>
              <Button
                type="button"
                variant={attachAccount ? "default" : "outline"}
                className="h-9 justify-between text-sm"
                onClick={() => setAttachOverride(!attachAccount)}
              >
                <span className="truncate">
                  {party?.bank_name?.trim() || "银行"} ····{accountTail}
                  {accountHolder ? `（${accountHolder}）` : ""}
                </span>
                {attachAccount && <CheckIcon className="size-4 shrink-0" />}
              </Button>
              <span className="text-[11px]">
                {attachAccount
                  ? "这笔转账将记到该账户；不需要就点掉。"
                  : "未选用档案账户，这笔转账不记收款账号。"}
              </span>
            </div>
          )}
          {needsReview && (
            <label className="flex items-start gap-2 rounded-md bg-destructive/10 p-2 text-xs text-destructive">
              <input type="checkbox" checked={reviewed === reviewKey} disabled={!!(amountErr || tradeErr) || !selected}
                onChange={(e) => setReviewed(e.target.checked ? reviewKey : "")} />
              {contractId ? "原协议已失效或已换签" : "历史单缺少签约依据"}。我已复核本笔款项，确认仍付给原单位「{recipient}」。
            </label>
          )}
          {method && !amountErr && <p className="text-xs">付给 <b>{recipient}</b> · {methodLabel(method)} · {money(amountFen)}</p>}
          <Button size="sm" disabled={blocked || pay.isPending} onClick={() => pay.mutate()}>
            <BanknoteIcon />
            {pay.isPending ? "提交中…" : "确认登记" + (amountErr ? "" : " " + money(amountFen))}
          </Button>
        </>
      )}
      <p className="text-xs text-muted-foreground">
        {autoPrintVoucher
          ? "每次登记付款都会自动打一张结算凭证：凭证联交售粮人，存根联财务留存。没出纸会弹预览框，手动补打即可。"
          : "站点已关闭自动打印结算凭证：登记后不出纸，需要凭据时到结算单详情点「打印凭证」手动出票。"}
      </p>
      {printFallback}
    </div>
  );
}
