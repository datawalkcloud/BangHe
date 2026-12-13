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
import { useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ScanLineIcon, WalletIcon, BanknoteIcon } from "lucide-react";
import { api } from "@/lib/api";
import { SETTLEMENT_SCAN_LIMIT } from "@/lib/reports-native";
import type { Settlement } from "@/mock/types";
import { PAYMENT_STATUS } from "@/lib/constants";
import { dateTime, money, rmbUpper, weight } from "@/lib/format";
import { searchKeyword } from "@/lib/ticket-code";
import { usePaymentMethodLabel, useSetting, useStaffNames } from "@/hooks/useLookups";
import { ALL, Choose } from "@/components/business/Choose";
import { DataTable, type Column } from "@/components/ui/data-table";
import { PaymentStatusBadge, ToneBadge } from "@/components/business/badges";
import { PAGE_CARD, CallOut, EmptyState, PageHeader } from "@/components/business/layout";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { detailColumn } from "@/components/business/quickDetail";
import { AgencyDialog } from "@/components/settlement/AgencyDialog";
import { BatchPayDialog } from "@/components/settlement/BatchPayDialog";
import { StatCard, StatCardGrid } from "@/components/business/StatCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** 结算单的付款状态不含 not_required，所以这里不用 PaymentStatus 全集 */
type SettlePayStatus = "unpaid" | "partial" | "paid";

export function SettlementsPage() {
  const navigate = useNavigate();
  const names = useStaffNames();
  const methodLabel = usePaymentMethodLabel();
  const allowCredit = useSetting("settlement_allow_part_pay").bool;

  const [status, setStatus] = useState<SettlePayStatus | "all">("all");
  const [kw, setKw] = useState("");
  const [applied, setApplied] = useState("");
  const [batchOpen, setBatchOpen] = useState(false);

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
      api.listSettlements({ paymentStatus: status === "all" ? undefined : status, keyword: applied, limit: SETTLEMENT_SCAN_LIMIT }),
  });
  const { data: pool = [] } = useQuery({
    queryKey: ["pending-settlements"],
    queryFn: () => api.pendingSettlements(),
    refetchInterval: 30_000,
  });
  const { data: credits = [] } = useQuery({ queryKey: ["credits"], queryFn: () => api.credits() });

  const totals = useMemo(() => {
    // 列表合计走服务端同源数据：这里 rows 已是筛选后的全集（mock 一次返回不分页）
    const statable = (s: Settlement) => s.status === "normal";
    const list = rows.filter(statable);
    return {
      payable: list.reduce((n, s) => n + s.payable_fen, 0),
      paid: list.reduce((n, s) => n + s.paid_fen, 0),
      unpaid: list.reduce((n, s) => n + (s.payable_fen - s.paid_fen), 0),
      settle_01kg: list.reduce((n, s) => n + s.total_settle_01kg, 0),
      orders: list.reduce((n, s) => n + s.order_count, 0),
    };
  }, [rows]);

  // 撞上服务端取回上限 = 库里还有没读回来的结算单，上面的金额只能算部分和（同 /system/shift 的 capped 口径）
  const capped = rows.length >= SETTLEMENT_SCAN_LIMIT;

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
      { key: "method", header: "付款方式", cell: (s) => (s.main_method ? methodLabel(s.main_method) : "—") },
      { key: "route", header: "付款路径", cell: (s) => s.agency_method_code ? <span title={s.agency_no ?? "待归集"}>代收付 · {s.payee_name}</span> : "直付" },
      { key: "status", header: "付款状态", cell: (s) => s.agency_method_code ? <ToneBadge tone={s.payment_status === "paid" ? "success" : "warning"}>{s.payment_status === "paid" ? "已代付" : s.agency_no ? "待汇款" : "待归集"}</ToneBadge> : <PaymentStatusBadge status={s.payment_status} />, sortValue: (s) => s.payment_status },
      {
        key: "signed",
        header: "签收",
        cell: (s) =>
          s.signed_by_party === 1 ? (
            <span className="text-xs">售粮人已签</span>
          ) : (
            <ToneBadge tone="warning">未签收</ToneBadge>
          ),
      },
      { key: "settler", header: "结算人", cell: (s) => <span className="text-xs">{names(s.settler_id)}</span> },
      { key: "at", header: "结算时间", cell: (s) => <span className="tnum text-xs">{dateTime(s.settled_at)}</span>, sortValue: (s) => s.settled_at },
      detailColumn("settlement", (s) => s.settle_no),
    ],
    [names, totals],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="结算台账"
        description={`共 ${rows.length} 张结算单 · ${capped ? "（部分和）" : ""}应付 ${money(totals.payable)} · 未付 ${money(totals.unpaid)}`}
        actions={
          <>
            <AgencyDialog />
            <Button size="sm" variant="outline" onClick={() => setBatchOpen(true)}>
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
              }}
            >
              重置
            </Button>
          </div>

          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(s) => s.settle_no}
            loading={isPending}
            rowHref={(s) => `/settlements/${s.settle_no}`}
            rowClassName={(s) => (s.status === "revoked" ? "text-muted-foreground line-through decoration-1" : undefined)}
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
                </span>
              )
            }
          />
        </div>
      </div>

      {/* 批量付款：先定人再列票，整批事务核销（详见 BatchPayDialog 头注） */}
      <BatchPayDialog open={batchOpen} onClose={() => setBatchOpen(false)} />
    </div>
  );
}

function cnNumber(v: number): string {
  return v > 0 ? "tnum font-medium text-warning" : "tnum text-muted-foreground";
}
