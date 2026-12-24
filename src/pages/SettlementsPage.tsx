/**
 * 结算台账（05 §3 `/settlements`）。
 *
 * 结算单是"一张付款凭据对应若干磅单"的载体，也是挂账的落点：
 * 当场付清的单在这里立刻是 paid，挂账的单在这里停着等出纳核销。
 *
 * 这一页**不生产结算单**：结算在磅房工作台完成（客户凭码单上的二维码扫一下，或刷第③卡，
 * 就地弹结算框算钱），台账只负责查、对、以及把挂账的揪出来。顶部把「待结算池」单独列出，因为
 * to_settle 状态的磅单如果当天不清，第二天就变成"粮已经进仓、钱还没算"的悬空数，是站长最该看见的东西。
 */
import { useCallback, useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { BanknoteIcon, ScanLineIcon, WalletIcon } from "lucide-react";
import { api } from "@/lib/api";
import { SETTLEMENT_SCAN_LIMIT } from "@/lib/reports-native";
import type { Settlement } from "@/mock/types";
import { PAYMENT_STATUS } from "@/lib/constants";
import { dateTime, money, rmbUpper, weight } from "@/lib/format";
import { searchKeyword } from "@/lib/ticket-code";
import { useSession } from "@/store/session";
import { toOrg, unpaidFen } from "@/lib/settle-gate";
import { useMethodFilterOptions, usePaymentMethodLabel, useSetting, useStaffNames } from "@/hooks/useLookups";
import { ALL, Choose } from "@/components/business/Choose";
import { DataTable, type Column } from "@/components/ui/data-table";
import { PaymentStatusBadge, ToneBadge } from "@/components/business/badges";
import { PAGE_CARD, CallOut, EmptyState, PageHeader } from "@/components/business/layout";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { useQuickDetail } from "@/components/business/quickDetail";
import { BatchPayDialog } from "@/components/settlement/BatchPayDialog";
import { PayForm } from "@/components/settlement/PayForm";
import { StatCard, StatCardGrid } from "@/components/business/StatCard";
import { Button } from "@/components/ui/button";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

/** 结算单的付款状态不含 not_required，所以这里不用 PaymentStatus 全集 */
type SettlePayStatus = "unpaid" | "partial" | "paid";

export function SettlementsPage() {
  const navigate = useNavigate();
  const names = useStaffNames();
  const methodLabel = usePaymentMethodLabel();
  /** 筛选候选：直付 + 存量代收（含停用），历史票按 agency_method_code ?? main_method 归集 */
  const methodOptions = useMethodFilterOptions();
  const allowCredit = useSetting("settlement_allow_part_pay").bool;

  const [status, setStatus] = useState<SettlePayStatus | "all">("all");
  const [kw, setKw] = useState("");
  const [applied, setApplied] = useState("");
  /** 业务日期边界（ YYYY-MM-DD，空 = 不限）——与后端 date_from / date_to 同口径，改动即查 */
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  /** 付款方式（code）：匹配结算单的实际归集口径 agency_method_code ?? main_method */
  const [method, setMethod] = useState("");
  const [batchOpen, setBatchOpen] = useState(false);
  /** 从台账勾选带进批量付款弹窗的预选（同一售粮人 + 票号集合） */
  const [batchPreset, setBatchPreset] = useState<{ partyId: number; settleNos: Set<string> } | null>(null);
  /** 跨人勾选的模态确认框：票数与售粮人数，确认后照样进批量付款弹窗 */
  const [crossConfirm, setCrossConfirm] = useState<{ tickets: number; parties: number } | null>(null);
  /** 行内单笔付款弹窗：装的是列表行上的结算单缓存，PayForm 登记后自行刷新缓存 */
  const [payOne, setPayOne] = useState<Settlement | null>(null);

  /**
   * 提交关键字：本版的结算凭证已经不打码了（02 §F1.4：磅房只认磅单码，且码就是单号本体），
   * 手上那张**老凭证**里的载荷多着 `13` 两位，库里 `settle_no` 没有——带上它就一条查不到。
   * 剥完把框里的字一起换成真正去查的那一串。
   */
  const applyKeyword = () => {
    const k = searchKeyword(kw);
    setKw(k);
    setApplied(k);
  };

  const { data: rows = [], isPending } = useQuery({
    queryKey: ["settlements", status, applied],
    queryFn: () =>
      api.listSettlements({
        paymentStatus: status === "all" ? undefined : status,
        keyword: applied,
        limit: SETTLEMENT_SCAN_LIMIT,
      }),
  });
  // 结算时间边界按 settled_at（登记那一刻）过滤，前端补一刀：台账页说「结算日期」指的是
  // 什么时候结的账，不是过磅的 business_date——11 月过磅、12 月补结的单按业务日期筛会
  // "看得见挂账却筛不出来"（实测 12-07~12-13 走 business_date 为 0 条，走 settled_at 才对）。
  // 列表已在取回上限内全量，客户端过滤不丢行。
  const visibleRows = useMemo(
    () =>
      rows.filter((s) => {
        if (method && (s.main_method ?? s.agency_method_code) !== method) return false;
        const d = s.settled_at.slice(0, 10);
        if (dateFrom && d < dateFrom) return false;
        if (dateTo && d > dateTo) return false;
        return true;
      }),
    [rows, method, dateFrom, dateTo],
  );
  const { data: pool = [] } = useQuery({
    queryKey: ["pending-settlements"],
    queryFn: () => api.pendingSettlements(),
    refetchInterval: 30_000,
  });
  const { data: credits = [] } = useQuery({ queryKey: ["credits"], queryFn: () => api.credits() });

  const totals = useMemo(() => {
    // 列表合计走服务端同源数据：rows 已是筛选后的全集（mock 一次返回不分页）
    const statable = (s: Settlement) => s.status === "normal";
    const list = visibleRows.filter(statable);
    return {
      payable: list.reduce((n, s) => n + s.payable_fen, 0),
      paid: list.reduce((n, s) => n + s.paid_fen, 0),
      unpaid: list.reduce((n, s) => n + (s.payable_fen - s.paid_fen), 0),
      settle_01kg: list.reduce((n, s) => n + s.total_settle_01kg, 0),
      orders: list.reduce((n, s) => n + s.order_count, 0),
    };
  }, [visibleRows]);

  // 撞上服务端取回上限 = 库里还有没读回来的结算单，上面的金额只能算部分和（同 /system/shift 的 capped 口径）
  const capped = rows.length >= SETTLEMENT_SCAN_LIMIT;

  // ---- 勾选汇总付款 -------------------------------------------------------------
  /** 这张票可勾进批量付款：未撤销、未结清、还没归入代收付——代付票在「付款挂账」核销，payBatch 也拒收。
   *  必须 useCallback 钉死引用：它同时喂 DataTable 的 enableRowSelection 与 columns/pickedRows 的依赖，
   *  每次渲染换新函数会让表格选项整包失效，勾一下就全表重算——那正是勾选发卡的来源。 */
  const mayRecord = useSession((s) => s.can("pay.record"));
  const canPay = useCallback((s: Settlement) => s.status === "normal" && !toOrg(s) && unpaidFen(s) > 0, []);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** 勾选集合∩可付票：不可付的票即使被表头全选带上，也不进本次付款 */
  const pickedRows = useMemo(() => visibleRows.filter((s) => selected.has(s.settle_no) && canPay(s)), [visibleRows, selected, canPay]);
  const pickedTotal = useMemo(() => pickedRows.reduce((n, s) => n + unpaidFen(s), 0), [pickedRows]);

  function openBatchFromSelection() {
    if (pickedRows.length === 0) return;
    const parties = new Set(pickedRows.map((s) => s.party_id));
    const start = () => {
      setBatchPreset({ partyId: pickedRows[0].party_id, settleNos: new Set(pickedRows.map((s) => s.settle_no)) });
      setBatchOpen(true);
    };
    if (parties.size > 1) {
      // 跨人不再硬拦，但用模态框让人看清再确认：合并进同一张汇总付款单是财务上看得见的动作
      setCrossConfirm({ tickets: pickedRows.length, parties: parties.size });
      return;
    }
    start();
  }

  const overdue = credits.filter((c) => c.overdue_days > 0);
  const poolOrders = pool.reduce((n, g) => n + g.rows.length, 0);
  const poolFen = pool.reduce(
    (n, g) => n + g.rows.reduce((m, o) => m + (o.payable_amount_fen ?? 0), 0),
    0,
  );

  const columns = useMemo<Column<Settlement>[]>(
    () => [
      {
        key: "settle_no",
        header: "结算单号",
        cell: (s) => <span className="tnum font-medium">{s.settle_no}</span>,
        sortValue: (s) => s.settle_no,
      },
      { key: "party", header: "售粮人", cell: (s) => s.party_name, sortValue: (s) => s.party_name },
      {
        key: "period",
        header: "覆盖期间",
        cell: (s) => (
          <span className="tnum text-xs">
            {s.period_from} ~ {s.period_to}
          </span>
        ),
      },
      { key: "count", header: "磅单数", align: "right", cell: (s) => <span className="tnum">{s.order_count}</span>, sortValue: (s) => s.order_count },
      {
        key: "settle",
        header: "结算重量",
        align: "right",
        cell: (s) => <span className="tnum">{weight(s.total_settle_01kg)}</span>,
        sortValue: (s) => s.total_settle_01kg,
        footer: (list) => <span className="tnum">{weight(list.reduce((n, s) => n + s.total_settle_01kg, 0))}</span>,
      },
      {
        key: "goods",
        header: "粮款",
        align: "right",
        cell: (s) => <span className="tnum">{money(s.total_goods_fen)}</span>,
        footer: (list) => <span className="tnum">{money(list.reduce((n, s) => n + s.total_goods_fen, 0))}</span>,
      },
      {
        key: "payable",
        header: "应付",
        align: "right",
        cell: (s) => <span className="tnum font-medium">{money(s.payable_fen)}</span>,
        sortValue: (s) => s.payable_fen,
        footer: () => <span className="tnum">{money(totals.payable)}</span>,
      },
      {
        key: "paid",
        header: "已付",
        align: "right",
        cell: (s) => <span className="tnum">{money(s.paid_fen)}</span>,
        footer: () => <span className="tnum">{money(totals.paid)}</span>,
      },
      {
        key: "unpaid",
        header: "未付",
        align: "right",
        cell: (s) => {
          const v = s.payable_fen - s.paid_fen;
          return <span className={cnNumber(v)}>{v > 0 ? money(v) : "—"}</span>;
        },
        sortValue: (s) => s.payable_fen - s.paid_fen,
        footer: () => <span className="tnum">{money(totals.unpaid)}</span>,
      },
      { key: "method", header: "付款方式", cell: (s) => methodLabel(s.main_method ?? s.agency_method_code) },
      /**
       * 付款路径两问分两列（规划文档 §对现有实现的调整 末行）：钱进谁的账户 = 收款方，
       * 走哪个渠道 = 上面那列。历史单据还原不出渠道时如实说"渠道未记录"，不猜。
       */
      { key: "route", header: "收款方", cell: (s) => (toOrg(s) ? <span>代发 · {s.payee_name}</span> : <span>{s.payee_choice === "unset" ? "付款时再定" : s.payee_name || s.party_name}</span>) },
      { key: "status", header: "付款状态", cell: (s) => toOrg(s) ? <ToneBadge tone={s.payment_status === "paid" ? "success" : "warning"}>{s.payment_status === "paid" ? "已代付" : "待代付"}</ToneBadge> : <PaymentStatusBadge status={s.payment_status} />, sortValue: (s) => s.payment_status },
      // 「签收」列暂不在系统展示——签字流程当前不走系统，故整列隐藏。
      { key: "settler", header: "结算人", cell: (s) => <span className="text-xs">{names(s.settler_id)}</span> },
      { key: "at", header: "结算时间", cell: (s) => <span className="tnum text-xs">{dateTime(s.settled_at)}</span>, sortValue: (s) => s.settled_at },
      {
        // 操作列固定钉在右缘：付款 + 详情。可付的票就地登记付款（PayForm 与详情页/工作台补付框共用一份校验与出票口径）；
        // 组织单可逐票付款，按人批付仍排除组织单。
        key: "__actions",
        header: "操作",
        align: "right",
        pinRight: true,
        cell: (s) => (
          <div className="flex items-center justify-end gap-1">
            {mayRecord && s.status === "normal" && unpaidFen(s) > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-xs"
                onClick={(e) => {
                  e.stopPropagation();
                  setPayOne(s);
                }}
              >
                <BanknoteIcon />
                付款
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-xs"
              onClick={(e) => {
                e.stopPropagation();
                useQuickDetail.getState().open("settlement", s.settle_no);
              }}
            >
              详情
            </Button>
          </div>
        ),
      },
    ],
    [names, totals, methodLabel, mayRecord],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="结算中心"
        description={`共 ${visibleRows.length} 张结算单 · ${capped ? "（部分和）" : ""}应付 ${money(totals.payable)} · 未付 ${money(totals.unpaid)}`}
        actions={
          <>
            <Button size="sm" variant="outline" onClick={() => { setBatchPreset(null); setBatchOpen(true); }}>
              <BanknoteIcon />
              批量付款
            </Button>
            <Button size="sm" variant="outline" render={<Link to="/payments" />}>
              <WalletIcon />
              付款与挂账
            </Button>
            <Button size="sm" render={<Link to="/workstation" />}>
              <ScanLineIcon />
              去工作台结算
            </Button>
          </>
        }
      />

      <div className={PAGE_CARD}>
        <div className="flex flex-col gap-4">
          <StatCardGrid>
            <StatCard label="筛选后应付合计" value={money(totals.payable, false)} unit="元" hint={rmbUpper(totals.payable)} />
            <StatCard label="已付合计" value={money(totals.paid, false)} unit="元" tone="success" />
            <StatCard
              label="未付合计"
              value={money(totals.unpaid, false)}
              unit="元"
              tone={totals.unpaid > 0 ? "warning" : "success"}
              hint={allowCredit ? "允许挂账" : "已关闭挂账"}
            />
            <StatCard label="覆盖磅单" value={String(totals.orders)} unit="张" hint={`结算重量 ${weight(totals.settle_01kg)}`} />
          </StatCardGrid>

          {overdue.length > 0 && (
            <CallOut tone="danger" title={`${overdue.length} 张挂账已逾期`}>
              最长逾期 {overdue[0].overdue_days} 天（{overdue[0].settlement.payee_name}，未付 {money(overdue[0].unpaid_fen)}）。
              请到付款挂账页逐笔核销。
              <Link to="/payments" className="ml-1 underline underline-offset-2">
                前往处理
              </Link>
            </CallOut>
          )}

          {poolOrders > 0 && (
            <CallOut
              tone="warning"
              title={`待结算磅单 ${poolOrders} 张（约 ${money(poolFen)}）`}
              action={
                <Button size="xs" variant="outline" onClick={() => void navigate({ to: "/workstation" })}>
                  去结算
                </Button>
              }
            >
              {pool
                .slice(0, 4)
                .map((g) => `${g.party.name} ${g.rows.length} 张`)
                .join("、")
                .concat(pool.length > 4 ? ` 等 ${pool.length} 人` : "")}
              。当天必须结完，否则日对账不平。
            </CallOut>
          )}

          <div className="filter-bar flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <InlineField label="付款状态" className="w-44">
              <Choose
                aria-label="付款状态"
                className={bareControl}
                value={status === "all" ? ALL : status}
                onChange={(v) => setStatus(v === ALL ? "all" : (v as SettlePayStatus))}
                options={[
                  { value: ALL, label: "全部" },
                  ...(Object.keys(PAYMENT_STATUS) as SettlePayStatus[]).map((k) => ({ value: k, label: PAYMENT_STATUS[k].label })),
                ]}
              />
            </InlineField>
            <InlineField label="付款方式" className="w-44">
              <Choose
                aria-label="付款方式"
                className={bareControl}
                value={method}
                onChange={setMethod}
                options={[{ value: "", label: "全部" }, ...methodOptions.map((o) => ({ value: o.value, label: o.label }))]}
              />
            </InlineField>
            <InlineField label="结算时间" className="w-80">
              <DateRangePicker
                value={{ from: dateFrom, to: dateTo }}
                onChange={(f, t) => {
                  setDateFrom(f);
                  setDateTo(t);
                }}
                className={bareControl}
              />
            </InlineField>
            <InlineField label="关键字" className="min-w-[18rem] flex-1">
              <Input
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") applyKeyword();
                }}
                placeholder="结算单号 / 售粮人，回车查询"
                className={bareControl}
              />
            </InlineField>
            <Button size="sm" onClick={applyKeyword}>
              查询
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setKw("");
                setApplied("");
                setStatus("all");
                setDateFrom("");
                setDateTo("");
                setMethod("");
                setSelected(new Set());
              }}
            >
              重置
            </Button>
            <span className="ml-auto" />
            <Button
              size="sm"
              variant="outline"
              disabled={pickedRows.length === 0}
              onClick={openBatchFromSelection}
              title={pickedRows.length > 0 ? `对 ${pickedRows[0].party_name} 汇总付款 ${money(pickedTotal)}` : "先勾选未付清、未撤销、非代收付的票"}
            >
              <BanknoteIcon />
              勾选付款{pickedRows.length > 0 ? `（${pickedRows.length} 张 · ${money(pickedTotal)}）` : ""}
            </Button>
          </div>

          <DataTable
            columns={columns}
            rows={visibleRows}
            rowKey={(s) => s.settle_no}
            loading={isPending}
            rowHref={(s) => `/settlements/${s.settle_no}`}
            rowClassName={(s) => (s.status === "revoked" ? "text-muted-foreground line-through decoration-1" : undefined)}
            selected={selected}
            onSelectedChange={setSelected}
            isRowSelectable={canPay}
            empty={
              <EmptyState
                title="没有符合条件的结算单"
                description="结算单在磅房工作台生成；换个状态或清空关键字再查一次。"
              />
            }
            toolbar={
              capped ? (
                <span className="text-xs text-warning">
                  单次最多取回 {SETTLEMENT_SCAN_LIMIT} 条，上方合计只是部分和；请按付款状态或关键字分段筛后再核对。
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">
                  合计行是当前筛选结果的全集之和，不是本页 50 条之和；已撤销的单仍会列出。
                  勾选同一位售粮人的未付票可就地汇总付款（已付清 / 已撤销 / 代收付的票不可勾）。
                </span>
              )
            }
          />
        </div>
      </div>

      {/* 跨人勾选的模态确认：合并进同一张汇总付款单是看得见的财务动作，看清再放行 */}
      <Dialog open={!!crossConfirm} onOpenChange={(v) => !v && setCrossConfirm(null)}>
        <DialogContent className="max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold">跨人汇总付款确认</DialogTitle>
          </DialogHeader>
          <p className="text-sm">
            勾选的 {crossConfirm?.tickets ?? 0} 张票跨了 {crossConfirm?.parties ?? 0} 位售粮人，确认后将合并进同一张汇总付款单核销。
          </p>
          <p className="text-xs text-muted-foreground">付款流水仍逐票归属各自的售粮人；如需分开开单，请按人分批勾选。</p>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setCrossConfirm(null)}>
              取消
            </Button>
            <Button
              size="sm"
              onClick={() => {
                const rows = pickedRows;
                setCrossConfirm(null);
                if (rows.length === 0) return;
                setBatchPreset({ partyId: rows[0].party_id, settleNos: new Set(rows.map((s) => s.settle_no)) });
                setBatchOpen(true);
              }}
            >
              仍要汇总付款
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 批量付款：先定人再列票，整批事务核销（详见 BatchPayDialog 头注）；
          勾选付款经 preset 带入人与票，弹窗内仍可改勾 */}
      <BatchPayDialog open={batchOpen} onClose={() => setBatchOpen(false)} preset={batchPreset} />

      {/* 行内单笔付款：同一份 PayForm（与详情页右栏、工作台补付框共用），登记成功即关 */}
      <Dialog open={!!payOne} onOpenChange={(v) => !v && setPayOne(null)}>
        <DialogContent className="max-h-[90vh] max-w-[440px] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-sm font-semibold">登记付款 {payOne?.settle_no ?? ""}</DialogTitle>
          </DialogHeader>
          {payOne && <PayForm settlement={payOne} onPaid={() => setPayOne(null)} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function cnNumber(v: number): string {
  return v > 0 ? "tnum font-medium text-warning" : "tnum text-muted-foreground";
}
