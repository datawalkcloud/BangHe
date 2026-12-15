/**
 * 挂账补付表单（02 §F5.2「凭结算凭证核销」那一步的落点）。
 *
 * 为什么单独成文件：同一件事如今有两个现场入口——「结算台账」里点开结算单详情的右栏卡片，
 * 与磅房工作台扫票面码 / 第③刷命中"钱算过、没付完"时弹出的补付框。两处收的都是
 * 同一个表单。全额未付时可选择直接付款（含选某个代收方式付款——登记即支付成功，
 * 记流水、转 paid，不再先挂"待代付"）；直付统一调用 `api.recordPayment`：金额不得
 * 超出未付余额、非现金必带交易流水号（代收方式无外部流水号，豁免）、每登记一笔都
 * 追加一条流水（绝不覆盖已付数）、且每次成功都出一张结算凭证给客户当收款依据。
 * 分两处写迟早一边收得进去、一边收不进去，而差的那一笔只能靠红冲收拾。
 *
 * 前端的校验只是让人少跑一步；库里 `settlements.rs::record_payment` 同样拦超额、
 * 拦已撤销，命令层回的是中文短句，吐司原样上屏。
 *
 * **付款方式刻意不预选**（与 `SettleForm` 同一条道理）：默认停在「现金」上等于替出纳认了
 * 一笔付款渠道，十单有九单照默认走，月底「付款方式分布」就全是现金、那个统计再没人敢信。
 * 已经归入代收方式的单例外：付款方式已经钉在该代收码上，界面不再给选、只能补齐金额与流水号。
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BanknoteIcon, CheckIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { PaymentMethod } from "@/lib/constants";
import { money, rmbUpper } from "@/lib/format";
import { unpaidFen } from "@/lib/settle-gate";
import { usePaymentMethods, usePaymentMethodLabel, useStaffNames, useStation, useSetting } from "@/hooks/useLookups";
import { actorId, useSession } from "@/store/session";
import { PaymentMethodCascader } from "@/components/settlement/PaymentMethodCascader";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { KeypadInput, alnumKeys, digitKeys } from "@/components/ui/keypad";
import { useSilentReceiptPrint } from "@/components/print/receipt/useSilentPrint";
import type { Settlement } from "@/mock/types";

export function PayForm({ settlement, onPaid }: { settlement: Settlement; onPaid?: (paid: Settlement) => void }) {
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
  /** 已归入代收方式：付款方式钉死在该代收码上，这里不再让人重选渠道 */
  const assignedAgency = settlement.agency_method_code ?? "";
  const { data: methods = [] } = usePaymentMethods();
  const allowAgency =
    !assignedAgency && settlement.payment_status === "unpaid" && settlement.paid_fen === 0 && left > 0;

  const [amountYuan, setAmountYuan] = useState("");
  /** 空串＝还没选，与 `SettleForm` 同一条口径（见文件头） */
  const [method, setMethod] = useState<PaymentMethod | "">("");
  const selected = assignedAgency ? undefined : methods.find((m) => m.code === method);
  /** 选了个代收方式＝「转入」动作（不记流水）；否则＝登记付款 */
  const agencyPayee = selected?.kind === "agency" ? selected.through_party_name : undefined;
  const isAssign = !!agencyPayee;
  const payMethod = assignedAgency || method;
  const [tradeNo, setTradeNo] = useState("");
  /**
   * 转账付款的收款账户：从农户档案带出（现场「认识字但不会打字」，19 位卡号不该再手录一遍）。
   * 只在付款方式为「银行转账」(内置 code `bank`) 且档案里维护了账号时出现；档案没账号 / 其它
   * 付款方式一律不出现，行为与改动前完全一致（opt-in）。默认选中带出的那一个，可点掉——
   * 点掉即这笔不写收款账户，退化成原来的只填流水号。选中值随 `recordPayment` 落 `account_enc`。
   */
  const { data: party } = useQuery({
    queryKey: ["party", settlement.party_id],
    queryFn: () => api.getParty(settlement.party_id),
    enabled: !assignedAgency,
  });
  const isTransfer = method === "bank";
  const profileAccount = party?.bank_account?.trim() ?? "";
  const accountTail = profileAccount.length > 4 ? profileAccount.slice(-4) : profileAccount;
  const accountHolder = party?.bank_account_name?.trim() || party?.name || "";
  /** null＝还没手动决定（转账且有档案账号时默认带上）；true/false＝点过那枚选择器 */
  const [attachOverride, setAttachOverride] = useState<boolean | null>(null);
  const attachAccount = isTransfer && !!profileAccount && (attachOverride ?? true);
  const payAccount = attachAccount ? profileAccount : null;
  /** 直连打印失败时 hook 给出的兜底预览框，没发起过出票就是 null，不占 DOM */
  const { print: printReceipt, preview: printFallback } = useSilentReceiptPrint();

  const amountFen = Math.round((Number(amountYuan) || 0) * 100);
  // 校验错误按字段归位：红框 + 紧贴控件的红字，不在表单下方聚合清单
  const amountErr = amountYuan.trim() === ""
    ? "请填写本次付款金额"
    : !Number.isFinite(amountFen) || amountFen <= 0
      ? "金额必须是大于 0 的数字"
      : amountFen > left
        ? `超出未付余额 ${money(left)}`
        : "";
  // 代收方式没有外部交易流水号可填（钱记到代收主体的应付台账），不要求流水号
  const tradeErr = !isAssign && payMethod && payMethod !== "cash" && tradeNo.trim() === "" ? "非现金付款请填写交易流水号" : "";
  const blocked = (!assignedAgency && !selected) || !!(amountErr || tradeErr);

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
    // 代收方式同样走登记付款：记一条流水、状态直接转已付——不再先挂"待代付"等核销
    mutationFn: () =>
      api.recordPayment({
        settle_no: settleNo,
        amount_fen: amountFen,
        method: payMethod as PaymentMethod,
        operator_id: actorId(),
        trade_no: tradeNo.trim() || null,
        account: payAccount,
      }),
    onSuccess: (s) => {
      if (!s) {
        toast.error("登记失败：未找到该结算单");
        return;
      }
      toast.success(`已登记付款 ${money(amountFen)}（${methodLabel(payMethod)}）`);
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
        ["audits"],
      ]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      printVoucher(s);
      onPaid?.(s);
    },
    // 真库闸门回的是人话（"本次付款 X 元超出未付余额 Y 元"、"本结算单已撤销"），原样送到眼前
    onError: (e) => toast.error(e instanceof Error && e.message ? e.message : "登记失败，请重试"),
  });

  if (assignedAgency) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-sm">
          本单由 <b>{settlement.payee_name}</b> 代收（{methodLabel(assignedAgency)}），登记付款即核销给该代收主体。
        </p>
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
            尚欠 <span className="tnum">{money(left)}</span>（{rmbUpper(left)}）。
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
        <Button size="sm" disabled={blocked || pay.isPending} onClick={() => pay.mutate()}>
          <BanknoteIcon />
          {pay.isPending ? "提交中…" : "确认付款"}
        </Button>
        {printFallback}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
        付款方式
        <PaymentMethodCascader
          rows={methods}
          allowAgency={allowAgency}
          value={method}
          onChange={setMethod}
          disabled={pay.isPending}
          invalid={!assignedAgency && method === ""}
          exclude={["credit_writeoff"]}
        />
      </Label>
      {agencyPayee ? (
        <div className="flex flex-col gap-3">
          <div className="rounded-md bg-primary/10 p-3 text-sm">
            <b>
              {agencyPayee}代收 · 尚欠 {money(left)}
            </b>
            <p className="mt-1 text-xs">
              按该代收方式登记付款（可全额也可改小分次付），登记后即记为支付成功并打结算凭证，不再走"待代付→核销"两步。
            </p>
          </div>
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
          </div>
        </div>
      ) : (
        <>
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
          {isTransfer && profileAccount && (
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
        </>
      )}
      <Button size="sm" disabled={blocked || pay.isPending} onClick={() => pay.mutate()}>
        <BanknoteIcon />
        {pay.isPending ? "提交中…" : "确认付款"}
      </Button>
      <p className="text-xs text-muted-foreground">
        {autoPrintVoucher
          ? "每次登记付款都会自动打一张结算凭证：凭证联交售粮人，存根联财务留存。没出纸会弹预览框，手动补打即可。"
          : "站点已关闭自动打印结算凭证：登记后不出纸，需要凭据时到结算单详情点「打印凭证」手动出票。"}
      </p>
      {printFallback}
    </div>
  );
}
