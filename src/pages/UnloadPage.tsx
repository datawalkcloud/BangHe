import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { QuickDetailLink } from "@/components/business/quickDetail";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { can } from "@/store/session";
import { money, orDash, price, ton, todayISO, shiftDay } from "@/lib/format";
import { usePaymentMethods } from "@/hooks/useLookups";
import { PaymentMethodPicker } from "@/components/settlement/PaymentMethodPicker";
import { PayerAccountPicker, usePayerAccount } from "@/components/settlement/PayerAccountPicker";
import {
  FEE_PAY_STATUS, FEE_PROVIDER_TYPE, FEE_RATE_SOURCE, FEE_STATUS, FEE_DOC_KIND_ORDER, feeScopeHas,
  type FeeDocKind, type FeeProvider, type FeeProviderType, type FeeRate, type FeeRecord, type FeeRecordFilters,
} from "@/lib/fee-types";
import { PAGE_CARD, PageHeader, EmptyState, CallOut } from "@/components/business/layout";
import { StatCard, StatCardGrid } from "@/components/business/StatCard";
import { ToneBadge } from "@/components/business/badges";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { Choose, ALL } from "@/components/business/Choose";
import { FeeItemsTab } from "@/components/business/UnloadConfigPanel";
import { cn } from "cn";

type Tab = "records" | "summary" | "payments" | "providers" | "rates" | "items";
type HeaderAction = { label: string; onClick: () => void; disabled?: boolean };

const TABS: Array<{ k: Tab; label: string }> = [
  { k: "records", label: "费用明细" },
  { k: "summary", label: "按对象汇总" },
  { k: "payments", label: "付款记录" },
  { k: "providers", label: "收款对象" },
  { k: "rates", label: "费率规则" },
  { k: "items", label: "费用项目" },
];

const PAGE_SIZE = 50;

/** 0071 记录级一口价：金额与重量无关，rate_fen 即本单总价（元/车次项目不算） */
const isRecordFixed = (r: FeeRecord) => r.calc_mode === "fixed" && r.rate_source === "override";

/** 台账单号按单据类型跳对应详情抽屉（加工单抽屉按数字 id 打开） */
function feeDocLink(r: FeeRecord) {
  return <QuickDetailLink
    type={r.doc_kind === "inbound" ? "order" : r.doc_kind === "processing" ? "processing" : "outbound"}
    id={r.doc_kind === "processing" ? r.doc_id : r.doc_no}
    className="tnum font-medium"
  >{r.doc_no}</QuickDetailLink>;
}

const DOC_KIND_LABEL: Record<FeeRecord["doc_kind"], string> = { inbound: "入库", outbound: "出库", processing: "加工" };

export function UnloadPage() {
  const [tab, setTab] = useState<Tab>("records");
  const [action, setAction] = useState<HeaderAction | null>(null);
  const bindAction = useCallback((a: HeaderAction | null) => setAction(a), []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="人工费用"
        description="卸货费、拉货司机费、加工人工费等统一由费用项目驱动；入库、出库与加工共用一套登记、付款与台账，登记即生效"
        tabs={
          <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="gap-0">
            <TabsList className="mb-1 h-auto max-w-full flex-wrap justify-start">
              {TABS.map((t) => (
                <TabsTrigger key={t.k} value={t.k} className="flex-none text-sm">{t.label}</TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
        actions={
          action ? (
            <Button size="sm" disabled={action.disabled} onClick={action.onClick}>
              <PlusIcon />
              {action.label}
            </Button>
          ) : null
        }
      />
      <div className={cn(PAGE_CARD, "space-y-3")}>
        {tab === "records" && <RecordsTab />}
        {tab === "summary" && <SummaryTab />}
        {tab === "payments" && <PaymentsTab bindAction={bindAction} />}
        {tab === "providers" && <ProvidersTab bindAction={bindAction} />}
        {tab === "rates" && <RatesTab bindAction={bindAction} />}
        {tab === "items" && <FeeItemsTab bindAction={bindAction} />}
      </div>
    </div>
  );
}

function MonthRange({ from, to, onChange }: { from: string; to: string; onChange: (f: string, t: string) => void }) {
  return (
    <InlineField label="业务日期" className="w-64">
      <DateRangePicker aria-label="业务日期" value={{ from, to }} onChange={onChange} className={bareControl} allowClear />
    </InlineField>
  );
}

function Pager({ page, total, onPage }: { page: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (total <= PAGE_SIZE) return null;
  return (
    <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
      <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</Button>
      <span className="tnum">第 {page} / {pages} 页 · 共 {total} 条</span>
      <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页</Button>
    </div>
  );
}

/* ------------------------------------------------------------------ 费用明细 */

function RecordsTab() {
  const today = todayISO();
  const [from, setFrom] = useState(shiftDay(today, -30));
  const [to, setTo] = useState(today);
  const [itemId, setItemId] = useState<string>(ALL);
  const [providerId, setProviderId] = useState<string>(ALL);
  const [docKind, setDocKind] = useState<string>(ALL);
  const [status, setStatus] = useState<string>(ALL);
  const [payState, setPayState] = useState<string>(ALL);
  const [page, setPage] = useState(1);
  const itemsQ = useQuery({ queryKey: ["fees", "items", "all"], queryFn: () => api.feeItemList() });
  const providersQ = useQuery({ queryKey: ["fees", "providers", "all"], queryFn: () => api.feeProviderList() });
  const ratesQ = useQuery({ queryKey: ["fees", "rates", "all"], queryFn: () => api.feeRateList({}) });
  const tierNames = new Map<number, string>();
  for (const r of ratesQ.data ?? []) {
    if (r.tier_name || r.tier_code) tierNames.set(r.id, r.tier_name || r.tier_code);
  }
  const filters: FeeRecordFilters = {
    date_from: from || null, date_to: to || null,
    fee_item_id: itemId === ALL ? null : Number(itemId),
    provider_id: providerId === ALL ? null : Number(providerId),
    doc_kind: docKind === ALL ? null : (docKind as FeeRecordFilters["doc_kind"]),
    status: status === ALL ? null : (status as FeeRecord["status"]),
    payment_status: payState === ALL ? null : (payState as "unpaid" | "partial" | "paid"),
    page, page_size: PAGE_SIZE,
  };
  const q = useQuery({ queryKey: ["fees", "records", filters], queryFn: () => api.feeRecordList(filters) });
  const s = q.data?.summary;
  const mayPay = can("fee.pay");
  // 台账里直接授权改本单单价：走的仍是 fee_assign（后端同时校验 fee.assign + fee.rate_override，且只允许未结算单据的记录）
  const mayOverride = can("fee.assign") && can("fee.rate_override");
  // 勾选批量标记付款：选择集按记录 id 存；跨页选择只认当前页已加载的行（提示语讲清楚）
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [payTarget, setPayTarget] = useState<FeeRecord[] | null>(null);
  const [rateTarget, setRateTarget] = useState<FeeRecord | null>(null);
  const [detailRecord, setDetailRecord] = useState<FeeRecord | null>(null);
  const rows = q.data?.rows ?? [];
  const pickBatch = () => {
    const chosen = rows.filter((r) => selected.has(String(r.id)));
    if (chosen.length === 0) { toast.error("所选记录不在当前页，请重新勾选后再批量标记"); return; }
    const bad = chosen.find((r) => r.status !== "recorded" || r.unpaid_fen <= 0);
    if (bad) { toast.error(`「${bad.doc_no}」${bad.status !== "recorded" ? "为免收或已作废" : bad.amount_fen <= 0 ? "尚未结算、没有应付金额" : "没有未付余额"}，不能纳入批量付款；请取消勾选后单独处理`); return; }
    const pid = chosen[0].provider_id;
    if (chosen.some((r) => r.provider_id !== pid)) { toast.error("批量标记付款要求所选记录属于同一收款对象；跨对象请按对象分别登记"); return; }
    setPayTarget(chosen);
  };

  const columns: Column<FeeRecord>[] = [
    { key: "date", header: "业务日", cell: (r) => <span className="tnum">{r.business_date}</span> },
    { key: "doc_no", header: "单号", cell: feeDocLink },
    { key: "doc_kind", header: "单据", cell: (r) => DOC_KIND_LABEL[r.doc_kind] ?? r.doc_kind },
    { key: "item", header: "费用项目", cell: (r) => r.fee_item_name },
    {
      key: "tier", header: "价格档", cell: (r) => {
        if (!r.rate_key) return <span className="text-muted-foreground">—</span>;
        const m = /^r:(\d+)$/.exec(r.rate_key);
        return m ? tierNames.get(Number(m[1])) ?? `档 #${m[1]}` : `默认 ${r.rate_fen != null ? (r.rate_fen / 100).toFixed(2) : "—"}`;
      },
    },
    { key: "provider", header: "收款对象", cell: (r) => r.is_exempt === 1 ? <ToneBadge tone="neutral">免收</ToneBadge> : orDash(r.provider_name) },
    { key: "weight", header: "计费重量", align: "right", cell: (r) => r.weight_01kg == null ? "—" : <span className="tnum">{ton(r.weight_01kg)}</span> },
    { key: "rate", header: "单价", align: "right", cell: (r) => r.rate_fen == null ? "—" : isRecordFixed(r) ? <span className="tnum">一口价</span> : <span className="tnum">{price(r.rate_fen)}</span> },
    { key: "amount", header: "费用", align: "right", cell: (r) => <span className="tnum">{money(r.amount_fen)}</span> },
    { key: "payer", header: "承担方", cell: (r) => r.payer === "counterparty" ? "对方承担" : r.payer === "station" ? "粮站承担" : "—" },
    { key: "paid", header: "已付", align: "right", cell: (r) => <span className="tnum">{money(r.paid_fen)}</span> },
    { key: "unpaid", header: "未付", align: "right", cell: (r) => <span className={cn("tnum", r.unpaid_fen > 0 && "font-medium text-warning")}>{money(r.unpaid_fen)}</span> },
    {
      // 状态列与付款状态合并：金额已落定的行直接显示付款口径（这才是台账要盯的信号），
      // 未结算/免收/作废显示各自状态；登记即生效，不再有「待确认/已确认」。
      key: "state", header: "状态", cell: (r) => (
        r.status === "voided" ? <ToneBadge tone="danger">已作废</ToneBadge>
          : r.status === "exempt" ? <ToneBadge tone="neutral">免收</ToneBadge>
            : r.amount_fen > 0 ? (
              <ToneBadge tone={r.payment_status === "paid" ? "success" : r.payment_status === "partial" ? "info" : "warning"}>{FEE_PAY_STATUS[r.payment_status]}</ToneBadge>
            ) : <ToneBadge tone="neutral">待结算</ToneBadge>
      ),
    },
    {
      key: "act", header: "操作", align: "right" as const, cell: (r: FeeRecord) => {
        const payBtn = mayPay && r.status === "recorded" && r.unpaid_fen > 0 && r.provider_id != null
          ? <Button size="xs" variant="outline" onClick={() => setPayTarget([r])}>标记付款</Button>
          : null;
        // 改单价只对本单结算/完工前的记录开放（金额未落定＝单据还开着；落定后服务端硬锁）
        const rateBtn = mayOverride && r.status === "recorded" && r.amount_fen === 0 && r.provider_id != null
          ? <Button size="xs" variant="ghost" onClick={() => setRateTarget(r)}>{isRecordFixed(r) ? "改一口价" : "改单价"}</Button>
          : null;
        const detailBtn = <Button size="xs" variant="ghost" onClick={() => setDetailRecord(r)}>详情</Button>;
        return <div className="flex justify-end gap-1">{payBtn}{rateBtn}{detailBtn}</div>;
      },
    },
  ];

  return (
    <>
      <div className="filter-bar flex flex-wrap items-end gap-x-2.5 gap-y-2">
        <MonthRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); setPage(1); }} />
        <InlineField label="费用项目" className="w-40">
          <Choose aria-label="费用项目" className={bareControl} value={itemId} onChange={(v) => { setItemId(v); setPage(1); }}
            options={[{ value: ALL, label: "全部" }, ...(itemsQ.data ?? []).map((i) => ({ value: String(i.id), label: i.name }))]} />
        </InlineField>
        <InlineField label="收款对象" className="w-44">
          <Choose aria-label="收款对象" className={bareControl} value={providerId} onChange={(v) => { setProviderId(v); setPage(1); }}
            options={[{ value: ALL, label: "全部" }, ...(providersQ.data ?? []).map((p) => ({ value: String(p.id), label: `${p.code} ${p.name}` }))]} />
        </InlineField>
        <InlineField label="单据" className="w-32">
          <Choose aria-label="单据" className={bareControl} value={docKind} onChange={(v) => { setDocKind(v); setPage(1); }}
            options={[{ value: ALL, label: "全部" }, { value: "inbound", label: "入库" }, { value: "outbound", label: "出库" }, { value: "processing", label: "加工" }]} />
        </InlineField>
        <InlineField label="状态" className="w-32">
          <Choose aria-label="状态" className={bareControl} value={status} onChange={(v) => { setStatus(v); setPage(1); }}
            options={[{ value: ALL, label: "全部" }, ...(Object.keys(FEE_STATUS) as Array<FeeRecord["status"]>).map((k) => ({ value: k, label: FEE_STATUS[k] }))]} />
        </InlineField>
        <InlineField label="付款状态" className="w-32">
          <Choose aria-label="付款状态" className={bareControl} value={payState} onChange={(v) => { setPayState(v); setPage(1); }}
            options={[{ value: ALL, label: "全部" }, ...(Object.keys(FEE_PAY_STATUS) as Array<keyof typeof FEE_PAY_STATUS>).map((k) => ({ value: k, label: FEE_PAY_STATUS[k] }))]} />
        </InlineField>
      </div>

      {s && (
        <StatCardGrid>
          <StatCard label="费用笔数" value={String(s.car_count)} unit="笔" />
          <StatCard label="计费重量" value={ton(s.weight_01kg)} unit="吨" />
          <StatCard label="费用合计" value={money(s.amount_fen, false)} unit="元" />
          <StatCard label="对方代扣" value={money(s.deduction_fen, false)} unit="元" />
          <StatCard label="已付" value={money(s.paid_fen, false)} unit="元" />
          <StatCard label="未付" value={money(s.unpaid_fen, false)} unit="元" tone={s.unpaid_fen > 0 ? "warning" : "success"} />
        </StatCardGrid>
      )}

      {mayPay && selected.size > 0 && (
        <div className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">已勾选 {selected.size} 笔（跨页勾选只认本页已加载的行）</span>
          <Button size="sm" onClick={pickBatch}>
            <PlusIcon />
            批量标记付款
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>清除选择</Button>
        </div>
      )}
      <DataTable columns={columns} rows={rows} rowKey={(r) => String(r.id)} loading={q.isLoading} hidePager
        selected={mayPay ? selected : undefined}
        onSelectedChange={mayPay ? setSelected : undefined}
        empty={<EmptyState title="暂无费用明细" description="当前筛选范围内没有费用记录；可调整日期或筛选条件。" />} />
      <Pager page={page} total={q.data?.total ?? 0} onPage={setPage} />
      {mayOverride && (
        <p className="text-xs text-muted-foreground">「改单价」仅对结算/完工前的记录开放（授权改价须填原因）；金额落定后随单据锁定，台账内不可再改。</p>
      )}
      {payTarget && (
        <FeeQuickPayDialog
          records={payTarget}
          onClose={() => setPayTarget(null)}
          onPaid={() => setSelected(new Set())}
        />
      )}
      {rateTarget && <FeeRateOverrideDialog record={rateTarget} onClose={() => setRateTarget(null)} />}
      {detailRecord && <FeeRecordDetailDialog record={detailRecord} onClose={() => setDetailRecord(null)} />}
    </>
  );
}

/* -------------------------------------------------- 费用记录详情（台账内速查，不跳页） */
function FeeRecordDetailDialog({ record, onClose }: { record: FeeRecord; onClose: () => void }) {
  const ratesQ = useQuery({ queryKey: ["fees", "rates", "all"], queryFn: () => api.feeRateList({}) });
  const tierName = (() => {
    const m = /^r:(\d+)$/.exec(record.rate_key);
    if (!m) return record.rate_key ? `默认 ${record.rate_fen != null ? (record.rate_fen / 100).toFixed(2) : "—"}` : "—";
    const hit = (ratesQ.data ?? []).find((r) => r.id === Number(m[1]));
    return hit ? (hit.tier_name || hit.tier_code || `档 #${m[1]}`) : `档 #${m[1]}`;
  })();
  const rows: Array<[string, ReactNode]> = [
    ["单据", DOC_KIND_LABEL[record.doc_kind] ?? record.doc_kind],
    ["业务日期", <span className="tnum">{record.business_date}</span>],
    ["车牌", orDash(record.vehicle_no)],
    ["商品", orDash(record.variety_name)],
    ["费用项目", record.fee_item_name],
    ["价格档", tierName],
    ["收款对象", record.is_exempt === 1 ? "免收" : orDash(record.provider_name)],
    ["承担方", record.payer === "counterparty" ? "对方承担" : record.payer === "station" ? "粮站承担" : "—"],
    ["计费重量", record.weight_01kg == null ? "—" : <span className="tnum">{ton(record.weight_01kg)} 吨</span>],
    ["单价", record.rate_fen == null ? "—" : isRecordFixed(record)
      ? <span className="tnum">一口价 {price(record.rate_fen)}</span>
      : <span className="tnum">{price(record.rate_fen)} / {record.weight_basis === "settlement" ? "吨（结算重）" : record.weight_basis === "net" ? "吨（净重）" : "次"}</span>],
    ["取价来源", record.rate_source ? FEE_RATE_SOURCE[record.rate_source] : "—"],
    ["费用金额", <span className="tnum font-medium">{money(record.amount_fen)}</span>],
    ["对方代扣", <span className="tnum">{money(record.deduction_fen)}</span>],
    ["已付 / 未付", <span className="tnum">{money(record.paid_fen)} / {money(record.unpaid_fen)}</span>],
    ["付款状态", record.status === "recorded" && record.amount_fen > 0
      ? <ToneBadge tone={record.payment_status === "paid" ? "success" : record.payment_status === "partial" ? "info" : "warning"}>{FEE_PAY_STATUS[record.payment_status]}</ToneBadge>
      : record.status === "recorded" ? "待结算" : "—"],
    ["改价原因", orDash(record.override_reason)],
    ["备注", orDash(record.remark)],
  ];
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>费用详情</DialogTitle>
          <DialogDescription>
            {feeDocLink(record)}
            <span className="text-muted-foreground"> · 点击单号在右侧抽屉查看磅单 / 出库单 / 加工单详情（与进货、销售、加工台账同一组件）</span>
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          {rows.map(([label, value], i) => (
            <div key={`${label}-${i}`} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-0.5 break-words">{value}</dd>
            </div>
          ))}
        </dl>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* -------------------------------------------------- 台账内授权改本单单价
 * 不新开记账口径：仍走 fee_assign 同一服务端闸门（单据须开放、金额未随结算/完工落定、
 * 入库出库带版本乐观锁、fee.assign＋fee.rate_override 双权限、改价必填原因）。
 * 加工单同项目可能有多个价格档，按「项目×档」逐条改（rate_key 指明目标行）。 */
function FeeRateOverrideDialog({ record, onClose }: { record: FeeRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const ratesQ = useQuery({ queryKey: ["fees", "rates", "all"], queryFn: () => api.feeRateList({}) });
  const fixed = isRecordFixed(record);
  const isProc = record.doc_kind === "processing";
  const tierLabel = (() => {
    const m = /^r:(\d+)$/.exec(record.rate_key);
    if (m) return (ratesQ.data ?? []).find((r) => r.id === Number(m[1]))?.tier_name || `档 #${m[1]}`;
    return record.rate_key ? "默认档" : null;
  })();
  const [rateYuan, setRateYuan] = useState<number | null>(record.rate_fen != null ? record.rate_fen / 100 : null);
  const [reason, setReason] = useState(record.override_reason ?? "");
  const amountFen = Math.round((rateYuan ?? 0) * 100);
  const reasonOk = reason.trim().length > 0;
  const save = useMutation({
    mutationFn: () => api.feeAssign({
      doc_kind: record.doc_kind, doc_id: record.doc_id, fee_item_id: record.fee_item_id,
      expected_version: record.version, provider_id: record.provider_id,
      ...(isProc ? { rate_key: record.rate_key } : {}),
      ...(fixed
        ? { fixed_amount_fen: amountFen, override_reason: reason.trim() }
        : { override_rate_fen: amountFen, override_reason: reason.trim() }),
    }),
    onSuccess: () => {
      toast.success(`${record.doc_no} · ${record.fee_item_name}${tierLabel ? ` · ${tierLabel}` : ""} 单价已改为 ${price(amountFen)}`);
      qc.invalidateQueries({ queryKey: ["fees"] });
      qc.invalidateQueries({ queryKey: ["processing-list"] });
      qc.invalidateQueries({ queryKey: ["processing-detail"] });
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{fixed ? "修改本单一口价" : "修改本单单价"}</DialogTitle>
          <DialogDescription>
            {record.doc_no} · {record.fee_item_name}{isProc && tierLabel ? ` · ${tierLabel}` : ""} · {record.provider_name ?? "—"}
            {fixed ? " · 一车不论重量按此总价" : record.weight_01kg != null ? ` · 计费重量 ${ton(record.weight_01kg)} 吨` : ""}；{isProc ? "完工过账前生效" : "结算前生效"}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>{fixed ? "本单一口价（元）" : `单价（${record.weight_basis === "settlement" ? "元/吨·结算重" : record.weight_basis === "net" ? "元/吨·净重" : "按项目计价单位"}）`}</Label>
            <Input type="number" min={0.01} step="0.01" value={rateYuan ?? ""} onChange={(e) => setRateYuan(e.target.value === "" ? null : Number(e.target.value))} autoFocus />
          </div>
          <div className="space-y-1.5">
            <Label>{fixed ? "一口价原因（必填）" : "改价原因（必填）"}</Label>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="如「班组临时加价，凭站长口头授权」" />
          </div>
          {(!Number.isFinite(amountFen) || amountFen <= 0) && rateYuan != null && (
            <p className="text-xs text-destructive">{fixed ? "一口价总额必须大于 0" : "单价必须大于 0"}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button disabled={!reasonOk || amountFen <= 0 || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? "保存中…" : fixed ? "确认一口价" : "确认改价"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* -------------------------------------------------- 快速标记付款（单笔 / 批量共用）
 * 不另开一条记账口径：走的仍是「付款单 + 逐笔核销明细」——与付款记录页的登记付款同一
 * 服务端闸门（同对象、direct 资金渠道、预览分配 expected_allocations 复核余额）。
 * 请求号开窗生成一次：失败/响应丢失后原样重试由服务端按 request_id 幂等取回。 */
function FeeQuickPayDialog({ records, onClose, onPaid }: { records: FeeRecord[]; onClose: () => void; onPaid: () => void }) {
  const qc = useQueryClient();
  const providerId = records[0].provider_id ?? 0;
  const providerName = records[0].provider_name ?? "—";
  const unpaidTotal = records.reduce((s, r) => s + r.unpaid_fen, 0);
  const ids = records.map((r) => r.id);
  const [amountYuan, setAmountYuan] = useState<number | null>(unpaidTotal / 100);
  const [method, setMethod] = useState("");
  const [tradeNo, setTradeNo] = useState("");
  const [remark, setRemark] = useState("");
  const { data: methods = [] } = usePaymentMethods();
  const payAcct = usePayerAccount(method);
  const requestId = useRef(crypto.randomUUID()).current;
  const amountFen = Math.round((amountYuan ?? 0) * 100);
  const over = amountFen > unpaidTotal;
  const previewQ = useQuery({
    queryKey: ["fees", "pay-preview", providerId, ids.join(","), amountFen],
    queryFn: () => api.feePayPreview({ provider_id: providerId, record_ids: ids, amount_fen: amountFen }),
    enabled: amountFen > 0 && !over,
    retry: 0,
  });
  const preview = previewQ.data ?? null;
  const pay = useMutation({
    mutationFn: () => api.feePay({
      request_id: requestId, provider_id: providerId,
      record_ids: (preview?.lines ?? []).map((l) => l.record_id),
      amount_fen: preview?.amount_fen ?? 0, method,
      payer_account_id: payAcct.payerId,
      trade_no: tradeNo.trim() || null,
      remark: remark.trim() || null,
      expected_allocations: (preview?.lines ?? []).map((l) => ({ record_id: l.record_id, expected_unpaid_fen: l.unpaid_fen, expected_pay_fen: l.pay_amount_fen })),
    }),
    onSuccess: (p) => {
      toast.success(`已登记付款 ${p.payment.pay_no}，核销 ${p.details.length} 笔`);
      qc.invalidateQueries({ queryKey: ["fees"] });
      onPaid();
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const blocked = !method || amountFen <= 0 || over || previewQ.isPending || !preview || (payAcct.needed && payAcct.payerId == null) || payAcct.invalid;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>标记费用付款</DialogTitle>
          <DialogDescription>
            收款对象 {providerName} · {records.length} 笔 · 未付合计 {money(unpaidTotal)}
            {records.length > 1 ? "；按业务日先后逐笔核销" : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>本次付款（元）</Label>
              <Input type="number" min={0.01} step="0.01" value={amountYuan ?? ""} onChange={(e) => setAmountYuan(e.target.value === "" ? null : Number(e.target.value))} />
            </div>
            <div className="space-y-1.5">
              <Label>支付渠道</Label>
              <PaymentMethodPicker rows={methods} value={method} onChange={setMethod} exclude={["credit_writeoff"]} />
            </div>
          </div>
          {payAcct.needed && (
            <PayerAccountPicker accounts={payAcct.accounts} value={payAcct.payerId} onChange={payAcct.setPayerId} invalid={payAcct.invalid} disabled={pay.isPending} />
          )}
          <div className="space-y-1.5">
            <Label>交易流水号 / 凭证号（选填）</Label>
            <Input value={tradeNo} onChange={(e) => setTradeNo(e.target.value)} placeholder="银行转账、扫码付款可填" className="tnum" />
          </div>
          <div className="space-y-1.5">
            <Label>备注（选填）</Label>
            <Input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="如「现金日结，凭据见收据本」" />
          </div>
          {over && <p className="text-xs text-destructive">本次付款超过所选记录的未付合计 {money(unpaidTotal)}，请改小金额</p>}
          {!over && amountFen > 0 && previewQ.isError && (
            <p className="text-xs text-destructive">核销预览读取失败：{previewQ.error instanceof Error ? previewQ.error.message : "请重试"}</p>
          )}
          {preview && (
            <div className="space-y-1 rounded border p-2 text-xs">
              <p className="font-medium">核销预览（共 {money(preview.total_allocated_fen)}）</p>
              {preview.lines.map((l) => (
                <p key={l.record_id} className="flex justify-between text-muted-foreground">
                  <span>{l.doc_no} · {l.fee_item_name}</span>
                  <span className="tnum">{money(l.pay_amount_fen)} / 未付 {money(l.unpaid_fen)}</span>
                </p>
              ))}
              {preview.lines.length === 0 && <p className="text-muted-foreground">没有可核销的未付记录</p>}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>取消</Button>
          <Button disabled={blocked || pay.isPending} onClick={() => pay.mutate()}>
            {pay.isPending ? "登记中…" : `确认付款${amountFen > 0 && !over ? ` ${money(amountFen)}` : ""}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ 按对象汇总 */

function SummaryTab() {
  const q = useQuery({ queryKey: ["fees", "provider-summary"], queryFn: () => api.feeProviderSummary({}) });
  const rows = q.data ?? [];
  const columns: Column<(typeof rows)[number]>[] = [
    { key: "name", header: "收款对象", cell: (r) => <span className="font-medium">{r.provider_name}</span> },
    { key: "enabled", header: "档案状态", cell: (r) => <ToneBadge tone={r.provider_enabled ? "success" : "neutral"}>{r.provider_enabled ? "启用" : "停用"}</ToneBadge> },
    { key: "car", header: "笔数", align: "right", cell: (r) => <span className="tnum">{r.car_count}</span> },
    { key: "weight", header: "吨数", align: "right", cell: (r) => <span className="tnum">{ton(r.weight_01kg)}</span> },
    { key: "amount", header: "应付费用", align: "right", cell: (r) => <span className="tnum">{money(r.amount_fen)}</span> },
    { key: "paid", header: "已付", align: "right", cell: (r) => <span className="tnum">{money(r.paid_fen)}</span> },
    { key: "unpaid", header: "未付", align: "right", cell: (r) => <span className={cn("tnum", r.unpaid_fen > 0 && "font-medium text-warning")}>{money(r.unpaid_fen)}</span> },
  ];
  return (
    <>
      <p className="text-xs text-muted-foreground">按收款对象汇总已登记的费用记录；免收与已作废不计入，未结算单据金额结算后计入。</p>
      <DataTable columns={columns} rows={rows} rowKey={(r) => r.provider_id} loading={q.isLoading}
        empty={<EmptyState title="暂无费用记录" description="登记人工费用并完成结算后，这里会按收款对象汇总。" />} />
    </>
  );
}

/* ------------------------------------------------------------------ 付款记录 */

function PaymentsTab({ bindAction }: { bindAction: (a: HeaderAction | null) => void }) {
  const qc = useQueryClient();
  const mayPay = can("fee.pay");
  const mayRevoke = can("fee.revoke");
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [providerFilter, setProviderFilter] = useState(ALL);
  const [statusFilter, setStatusFilter] = useState(ALL);
  const providersQ = useQuery({ queryKey: ["fees", "providers", "active"], queryFn: () => api.feeProviderList({ enabled: 1 }) });
  const providersAllQ = useQuery({ queryKey: ["fees", "providers", "all"], queryFn: () => api.feeProviderList() });
  const listQ = useQuery({
    queryKey: ["fees", "payments", from, to, providerFilter, statusFilter],
    queryFn: () => api.feePaymentList({
      date_from: from || null, date_to: to || null,
      provider_id: providerFilter === ALL ? null : Number(providerFilter),
      status: statusFilter === ALL ? null : statusFilter,
    }),
  });
  const [providerId, setProviderId] = useState("");
  const [amount, setAmount] = useState<number | null>(null);
  const [method, setMethod] = useState("cash");
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.feePayPreview>> | null>(null);
  const unpaidQ = useQuery({
    queryKey: ["fees", "records", "unpaid", providerId],
    queryFn: () => api.feeRecordList({ provider_id: Number(providerId), unpaid_only: true, status: "recorded", page_size: 500 }),
    enabled: !!providerId,
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["fees"] });
    setOpen(false); setPreview(null); setProviderId(""); setAmount(null);
  };
  const doPreview = useMutation({
    mutationFn: () => api.feePayPreview({ provider_id: Number(providerId), record_ids: (unpaidQ.data?.rows ?? []).map((r) => r.id), amount_fen: Math.round((amount ?? 0) * 100) }),
    onSuccess: setPreview,
    onError: (e: Error) => toast.error(e.message),
  });
  const doPay = useMutation({
    mutationFn: () => api.feePay({
      request_id: crypto.randomUUID(), provider_id: Number(providerId),
      record_ids: (preview?.lines ?? []).map((l) => l.record_id),
      amount_fen: preview?.amount_fen ?? 0, method,
      expected_allocations: (preview?.lines ?? []).map((l) => ({ record_id: l.record_id, expected_unpaid_fen: l.unpaid_fen, expected_pay_fen: l.pay_amount_fen })),
    }),
    onSuccess: () => { toast.success("付款已登记"); refresh(); },
    onError: (e: Error) => toast.error(e.message),
  });
  const revoke = useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) => api.feePaymentRevoke(id, reason),
    onSuccess: () => { toast.success("已撤销"); qc.invalidateQueries({ queryKey: ["fees"] }); },
    onError: (e: Error) => toast.error(e.message),
  });

  useEffect(() => {
    bindAction({ label: "登记付款", onClick: () => setOpen(true), disabled: !mayPay });
    return () => bindAction(null);
  }, [bindAction, mayPay]);

  const rows = listQ.data?.rows ?? [];
  const summary = listQ.data?.summary;
  const columns: Column<(typeof rows)[number]>[] = [
    { key: "pay_no", header: "付款单号", cell: (r) => <span className="tnum font-medium">{r.pay_no}</span> },
    { key: "provider", header: "收款对象", cell: (r) => r.provider_name },
    { key: "amount", header: "金额", align: "right", cell: (r) => <span className="tnum">{money(r.amount_fen)}</span> },
    { key: "method", header: "方式", cell: (r) => r.method_name || r.method },
    { key: "paid_at", header: "付款时间", cell: (r) => <span className="tnum">{r.paid_at.slice(0, 16).replace("T", " ")}</span> },
    { key: "detail", header: "核销笔数", align: "right", cell: (r) => <span className="tnum">{r.detail_count}</span> },
    { key: "status", header: "状态", cell: (r) => <ToneBadge tone={r.status === "normal" ? "success" : "neutral"}>{r.status === "normal" ? "正常" : "已撤销"}</ToneBadge> },
    {
      key: "act", header: "操作", align: "right", cell: (r) => r.status === "normal" && mayRevoke ? (
        <Button size="xs" variant="ghost" className="text-destructive" onClick={() => {
          const reason = window.prompt("撤销原因（不少于 4 个字，须注明「登记错误」或「已退款」及凭据）");
          if (reason) revoke.mutate({ id: r.id, reason });
        }}>撤销</Button>
      ) : <span className="text-muted-foreground">—</span>,
    },
  ];

  return (
    <>
      <div className="filter-bar flex flex-wrap items-end gap-x-2.5 gap-y-2">
        <MonthRange from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
        <InlineField label="收款对象" className="w-44">
          <Choose aria-label="收款对象" className={bareControl} value={providerFilter} onChange={setProviderFilter}
            options={[{ value: ALL, label: "全部" }, ...(providersAllQ.data ?? []).map((p) => ({ value: String(p.id), label: `${p.code} ${p.name}` }))]} />
        </InlineField>
        <InlineField label="状态" className="w-32">
          <Choose aria-label="状态" className={bareControl} value={statusFilter} onChange={setStatusFilter}
            options={[{ value: ALL, label: "全部" }, { value: "normal", label: "正常" }, { value: "revoked", label: "已撤销" }]} />
        </InlineField>
      </div>
      {summary && (
        <StatCardGrid>
          <StatCard label="期间付款" value={money(summary.paid_fen, false)} unit="元" />
          <StatCard label="今日付款" value={money(summary.today_paid_fen, false)} unit="元" />
          <StatCard label="本月付款" value={money(summary.month_paid_fen, false)} unit="元" />
          <StatCard label="全部未付" value={money(summary.unpaid_all_fen, false)} unit="元" tone={summary.unpaid_all_fen > 0 ? "warning" : "success"} />
        </StatCardGrid>
      )}
      <DataTable columns={columns} rows={rows} rowKey={(r) => r.id} loading={listQ.isLoading}
        empty={<EmptyState title="暂无付款记录" description="按收款对象合并待付费用登记付款后，这里会显示流水与核销笔数。" />} />
      {!mayPay && <CallOut tone="info" title="当前岗位只读">登记人工费用付款需要「人工费用付款（fee.pay）」权限，撤销需要「fee.revoke」。</CallOut>}

      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setPreview(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>登记人工费用付款</DialogTitle>
            <DialogDescription>按收款对象合并待付记录，提交前先预览分配；按业务日先后逐笔核销。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2 space-y-1.5">
                <Label>收款对象</Label>
                <Choose value={providerId} onChange={(v) => { setProviderId(v); setPreview(null); }}
                  options={[{ value: "", label: "请选择" }, ...(providersQ.data ?? []).map((p) => ({ value: String(p.id), label: `${p.code} ${p.name}` }))]} />
                {providerId && <p className="text-xs text-muted-foreground">待付 {unpaidQ.data?.rows.length ?? 0} 笔，未付合计 {money((unpaidQ.data?.rows ?? []).reduce((s, r) => s + r.unpaid_fen, 0))}</p>}
              </div>
              <div className="space-y-1.5"><Label>本次付款（元）</Label><Input type="number" min={0} step="0.01" value={amount ?? ""} onChange={(e) => setAmount(e.target.value === "" ? null : Number(e.target.value))} /></div>
              <div className="space-y-1.5"><Label>付款方式代码</Label><Input value={method} onChange={(e) => setMethod(e.target.value)} placeholder="cash" /></div>
            </div>
            {preview && (
              <div className="space-y-1 rounded border p-2 text-xs">
                <p className="font-medium">核销预览（{preview.provider_name}，共 {money(preview.total_allocated_fen)}）</p>
                {preview.lines.map((l) => (
                  <p key={l.record_id} className="flex justify-between text-muted-foreground">
                    <span>{l.doc_no} · {l.fee_item_name}</span>
                    <span className="tnum">{money(l.pay_amount_fen)} / 未付 {money(l.unpaid_fen)}</span>
                  </p>
                ))}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>取消</Button>
            <Button variant="secondary" disabled={!providerId || !amount || doPreview.isPending} onClick={() => doPreview.mutate()}>预览分配</Button>
            <Button disabled={!preview || doPay.isPending} onClick={() => doPay.mutate()}>确认付款</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/* ------------------------------------------------------------------ 收款对象 */

function ProvidersTab({ bindAction }: { bindAction: (a: HeaderAction | null) => void }) {
  const qc = useQueryClient();
  const editable = can("fee.manage");
  const q = useQuery({ queryKey: ["fees", "providers", "all"], queryFn: () => api.feeProviderList() });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<Partial<FeeProvider> & { provider_type: FeeProviderType; enabled: 0 | 1 }>({ provider_type: "person", enabled: 1, code: "", name: "" });

  useEffect(() => {
    bindAction({ label: "新增收款对象", disabled: !editable, onClick: () => { setForm({ provider_type: "person", enabled: 1, code: "", name: "", contact_name: "", phone: "", remark: "" }); setOpen(true); } });
    return () => bindAction(null);
  }, [bindAction, editable]);

  const save = useMutation({
    mutationFn: () => api.feeProviderSave({
      id: form.id, code: (form.code ?? "").trim(), name: (form.name ?? "").trim(), provider_type: form.provider_type,
      contact_name: form.contact_name ?? null, phone: form.phone ?? null, enabled: form.enabled, remark: form.remark ?? null,
      expected_updated_at: form.updated_at,
    }),
    onSuccess: () => { toast.success("收款对象已保存"); qc.invalidateQueries({ queryKey: ["fees"] }); setOpen(false); },
    onError: (e: Error) => toast.error(e.message),
  });
  const columns: Column<FeeProvider>[] = [
    { key: "code", header: "编号", cell: (r) => <span className="tnum">{r.code}</span> },
    { key: "name", header: "名称", cell: (r) => <span className="font-medium">{r.name}</span> },
    { key: "type", header: "类型", cell: (r) => FEE_PROVIDER_TYPE[r.provider_type] },
    { key: "contact", header: "联系人", cell: (r) => orDash(r.contact_name) },
    { key: "phone", header: "电话", cell: (r) => <span className="tnum">{orDash(r.phone)}</span> },
    { key: "enabled", header: "状态", cell: (r) => <ToneBadge tone={r.enabled === 1 ? "success" : "neutral"}>{r.enabled === 1 ? "启用" : "停用"}</ToneBadge> },
    { key: "act", header: "操作", align: "right", cell: (r) => <Button size="xs" variant="ghost" disabled={!editable} onClick={() => { setForm(r); setOpen(true); }}>编辑</Button> },
  ];
  return (
    <>
      <p className="text-xs text-muted-foreground">工人、班组、司机、车队、公司统一在这里维护；停用只挡新单，存量欠款仍可结算付款。</p>
      {!editable && <CallOut tone="info" title="当前岗位只读">维护收款对象需要「人工费用管理（fee.manage）」权限。</CallOut>}
      <DataTable columns={columns} rows={q.data ?? []} rowKey={(r) => r.id} loading={q.isLoading}
        empty={<EmptyState title="还没有收款对象" description="新增工人、班组、司机/车队或公司后即可在费用登记中选择。" />} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{form.id ? "编辑收款对象" : "新增收款对象"}</DialogTitle>
            <DialogDescription>个人、班组、司机/车队或公司都统一在这里维护。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5"><Label>编号</Label><Input value={form.code ?? ""} onChange={(e) => setForm({ ...form, code: e.target.value })} /></div>
              <div className="space-y-1.5"><Label>名称</Label><Input value={form.name ?? ""} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
              <div className="space-y-1.5"><Label>类型</Label><Choose<FeeProviderType> value={form.provider_type} onChange={(v) => setForm({ ...form, provider_type: v })} options={(Object.keys(FEE_PROVIDER_TYPE) as FeeProviderType[]).map((k) => ({ value: k, label: FEE_PROVIDER_TYPE[k] }))} /></div>
              <div className="space-y-1.5"><Label>状态</Label><Choose value={form.enabled === 1 ? "1" : "0"} onChange={(v) => setForm({ ...form, enabled: v === "1" ? 1 : 0 })} options={[{ value: "1", label: "启用" }, { value: "0", label: "停用" }]} /></div>
              <div className="space-y-1.5"><Label>联系人</Label><Input value={form.contact_name ?? ""} onChange={(e) => setForm({ ...form, contact_name: e.target.value })} /></div>
              <div className="space-y-1.5"><Label>电话</Label><Input value={form.phone ?? ""} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></div>
            </div>
            <div className="space-y-1.5"><Label>备注</Label><Input value={form.remark ?? ""} onChange={(e) => setForm({ ...form, remark: e.target.value })} /></div>
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>取消</Button><Button disabled={save.isPending || !(form.name ?? "").trim() || !(form.code ?? "").trim()} onClick={() => save.mutate()}>保存</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/* ------------------------------------------------------------------ 费率规则 */

function RatesTab({ bindAction }: { bindAction: (a: HeaderAction | null) => void }) {
  const qc = useQueryClient();
  const editable = can("fee.manage");
  const itemsQ = useQuery({ queryKey: ["fees", "items", "all"], queryFn: () => api.feeItemList() });
  const providersQ = useQuery({ queryKey: ["fees", "providers", "all"], queryFn: () => api.feeProviderList() });
  const ratesQ = useQuery({ queryKey: ["fees", "rates"], queryFn: () => api.feeRateList({}) });
  const varietiesQ = useQuery({ queryKey: ["varieties"], queryFn: () => api.varieties() });
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<{ id?: number; fee_item_id: string; doc_kind: string; variety_id: string; provider_id: string; tier_code: string; tier_name: string; rateYuan: number | null; enabled: 0 | 1; remark: string; updated_at?: string }>({ fee_item_id: "", doc_kind: "", variety_id: "", provider_id: "", tier_code: "", tier_name: "", rateYuan: null, enabled: 1, remark: "" });

  useEffect(() => {
    bindAction({
      label: "新增费率规则",
      disabled: !editable,
      onClick: () => {
        setForm({ fee_item_id: String(itemsQ.data?.[0]?.id ?? ""), doc_kind: "", variety_id: "", provider_id: "", tier_code: "", tier_name: "", rateYuan: null, enabled: 1, remark: "" });
        setOpen(true);
      },
    });
    return () => bindAction(null);
  }, [bindAction, editable, itemsQ.data]);

  const itemScope = itemsQ.data?.find((i) => String(i.id) === form.fee_item_id)?.doc_scope ?? "";
  const scopeKinds = FEE_DOC_KIND_ORDER.filter((k) => feeScopeHas(itemScope, k));
  const docKindOptions = [
    { value: "", label: "不限", disabled: scopeKinds.length < 2 },
    { value: "inbound", label: "入库", disabled: !feeScopeHas(itemScope, "inbound") },
    { value: "outbound", label: "出库", disabled: !feeScopeHas(itemScope, "outbound") },
    { value: "processing", label: "加工", disabled: !feeScopeHas(itemScope, "processing") },
  ];

  const save = useMutation({
    mutationFn: () => api.feeRateSave({
      id: form.id, fee_item_id: Number(form.fee_item_id), doc_kind: form.doc_kind as "" | "inbound" | "outbound" | "processing",
      variety_id: form.variety_id ? Number(form.variety_id) : null, provider_id: form.provider_id ? Number(form.provider_id) : null,
      tier_code: form.doc_kind === "processing" ? form.tier_code.trim() : null,
      tier_name: form.doc_kind === "processing" ? form.tier_name.trim() : null,
      rate_fen: Math.round((form.rateYuan ?? 0) * 100), enabled: form.enabled, remark: form.remark || null, expected_updated_at: form.updated_at ?? null,
    }),
    onSuccess: () => { toast.success("费率规则已保存"); qc.invalidateQueries({ queryKey: ["fees"] }); setOpen(false); },
    onError: (e: Error) => toast.error(e.message),
  });
  const columns: Column<FeeRate>[] = [
    { key: "item", header: "费用项目", cell: (r) => r.fee_item_name },
    { key: "doc", header: "方向", cell: (r) => DOC_KIND_LABEL[r.doc_kind as FeeRecord["doc_kind"]] ?? "不限" },
    { key: "tier", header: "价格档", cell: (r) => r.tier_name || r.tier_code || <span className="text-muted-foreground">—</span> },
    { key: "variety", header: "商品", cell: (r) => r.variety_name ?? "全部商品" },
    { key: "provider", header: "适用对象", cell: (r) => r.provider_name ?? "通用价" },
    { key: "rate", header: "单价", align: "right", cell: (r) => <span className="tnum">{(r.rate_fen / 100).toFixed(2)} 元</span> },
    { key: "enabled", header: "状态", cell: (r) => <ToneBadge tone={r.enabled === 1 ? "success" : "neutral"}>{r.enabled === 1 ? "启用" : "停用"}</ToneBadge> },
    {
      key: "act", header: "操作", align: "right", cell: (r) => (
        <Button size="xs" variant="ghost" disabled={!editable} onClick={() => {
          setForm({ id: r.id, fee_item_id: String(r.fee_item_id), doc_kind: r.doc_kind, variety_id: r.variety_id == null ? "" : String(r.variety_id), provider_id: r.provider_id == null ? "" : String(r.provider_id), tier_code: r.tier_code ?? "", tier_name: r.tier_name ?? "", rateYuan: r.rate_fen / 100, enabled: r.enabled, remark: r.remark ?? "", updated_at: r.updated_at });
          setOpen(true);
        }}>编辑</Button>
      ),
    },
  ];
  return (
    <>
      <p className="text-xs text-muted-foreground">取价顺序：本单改价 → 对象专属价 → 商品通用价 → 全部商品通用价 → 费用项目默认价。入库/出库启用规则按「费用项目 + 方向 + 商品 + 对象」唯一；加工人工费按「费用项目 + 商品 + 对象 + 价格档」唯一，同一项目可并存多档（如 18 元/吨、22 元/吨）。</p>
      {!editable && <CallOut tone="info" title="当前岗位只读">维护费率规则需要「人工费用管理（fee.manage）」权限。</CallOut>}
      <DataTable columns={columns} rows={ratesQ.data ?? []} rowKey={(r) => r.id} loading={ratesQ.isLoading}
        empty={<EmptyState title="还没有费率规则" description="未命中费率规则时使用费用项目默认单价；也可以在这里按商品/收款对象设置专属价。" />} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{form.id ? "编辑费率规则" : "新增费率规则"}</DialogTitle>
            <DialogDescription>费用项目、方向、商品、适用对象与价格档共同决定适用规则；单价单位为元。</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5"><Label>费用项目</Label><Choose value={form.fee_item_id} onChange={(v) => {
                const scope = itemsQ.data?.find((i) => String(i.id) === v)?.doc_scope ?? "";
                const kinds = FEE_DOC_KIND_ORDER.filter((k) => feeScopeHas(scope, k));
                const keep = form.doc_kind === "" ? kinds.length >= 2 : kinds.includes(form.doc_kind as FeeDocKind);
                setForm({ ...form, fee_item_id: v, doc_kind: keep ? form.doc_kind : (kinds[0] ?? "") });
              }} options={(itemsQ.data ?? []).map((i) => ({ value: String(i.id), label: i.name }))} /></div>
              <div className="space-y-1.5"><Label>方向</Label><Choose value={form.doc_kind} onChange={(v) => setForm({ ...form, doc_kind: v })} options={docKindOptions} /></div>
              <div className="space-y-1.5"><Label>商品</Label><Choose value={form.variety_id} onChange={(v) => setForm({ ...form, variety_id: v })} options={[{ value: "", label: "全部商品" }, ...(varietiesQ.data ?? []).map((v: { id: number; name: string }) => ({ value: String(v.id), label: v.name }))]} /></div>
              <div className="space-y-1.5"><Label>适用对象</Label><Choose value={form.provider_id} onChange={(v) => setForm({ ...form, provider_id: v })} options={[{ value: "", label: "通用价" }, ...(providersQ.data ?? []).map((p) => ({ value: String(p.id), label: p.name }))]} /></div>
              {form.doc_kind === "processing" ? (
                <>
                  <div className="space-y-1.5"><Label>价格档编码（必填，站内唯一）</Label><Input value={form.tier_code} onChange={(e) => setForm({ ...form, tier_code: e.target.value })} placeholder="如 tier_18 / tier_22" /></div>
                  <div className="space-y-1.5"><Label>价格档名称</Label><Input value={form.tier_name} onChange={(e) => setForm({ ...form, tier_name: e.target.value })} placeholder="如 18元/吨档" /></div>
                </>
              ) : null}
              <div className="space-y-1.5"><Label>单价（元）</Label><Input type="number" min={0} step="0.01" value={form.rateYuan ?? ""} onChange={(e) => setForm({ ...form, rateYuan: e.target.value === "" ? null : Number(e.target.value) })} /></div>
              <div className="space-y-1.5"><Label>状态</Label><Choose value={form.enabled === 1 ? "1" : "0"} onChange={(v) => setForm({ ...form, enabled: v === "1" ? 1 : 0 })} options={[{ value: "1", label: "启用" }, { value: "0", label: "停用" }]} /></div>
            </div>
            <div className="space-y-1.5"><Label>备注</Label><Input value={form.remark} onChange={(e) => setForm({ ...form, remark: e.target.value })} /></div>
          </div>
          <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>取消</Button><Button disabled={save.isPending || !form.fee_item_id || !form.rateYuan || (form.doc_kind === "processing" && !form.tier_code.trim())} onClick={() => save.mutate()}>保存</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
