/**
 * 库存账（02 §M11、03 §9.23、§9.46–§9.48）：结存矩阵 + 出入库流水 + 调拨/盘点/损耗。
 *
 * 五个视图是一件事的五面，放在一页里、共用同一套仓房/品种筛选（统一入口 `/stock`，
 * 左侧菜单不加项——设计稿「库存台账最终布局」）：
 *  · **结存**回答「这个仓这个品种还剩多少、还能出多少」，行尾就地发起 调拨/盘点/损耗；
 *  · **流水**回答「这个数是怎么来的」——每格都能下钻到自己那几条原始记录；
 *  · **调拨记录**（0061）回答「粮在仓房之间怎么挪的」——一张单一行，红冲留全痕；
 *  · **库存盘点**（0062）回答「这个仓实际还剩多少」——只记差额，账平也留单；
 *  · **损耗管理**（0062）回答「哪次作业减少了多少」——一条出仓，不碰钱。
 *
 * 三条口径在界面上必须说清楚（都来自 `stock.rs`，这里不重算）：
 *  1. 结存 = Σ入 − Σ出，按 **仓房 × 品种**；货位不参与结存。
 *  2. 入库只认**已结算**的数量；已卸磅未结算的另出一列「待入账」，不在结存里。
 *  3. 结存可以为负（超库存出库不拦车），负数行标红；调拨/盘点/损耗的确认则是硬闸。
 *  「更多」里的新建入口只在 结存/流水/调拨 三个标签出现；盘点、损耗标签页头直接放
 *  各自的「新建」按钮，避免重复入口（设计稿 §库存台账最终布局）。
 */
import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { DownloadIcon, MoreHorizontalIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { csvName } from "@/lib/csv";
import { exportCsvFile } from "@/lib/export-csv";
import { dateTime, money, orDash, ton, tonPrecise, todayISO } from "@/lib/format";
import { useVarieties, useWarehouses } from "@/hooks/useLookups";
import { can } from "@/store/session";
import { ALL, Choose } from "@/components/business/Choose";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Skeleton } from "@/components/ui/skeleton";
import { PAGE_CARD, EmptyState, PageHeader } from "@/components/business/layout";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { ToneBadge } from "@/components/business/badges";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "cn";
import { TransferCreateDialog, TransferDetailSheet, TransferReverseDialog, type TransferPreset } from "@/components/stock/TransferDialogs";
import { CountCreateDialog, CountDetailSheet, CountReverseDialog, countResultOf, type CountPreset } from "@/components/stock/CountDialogs";
import { LossCreateDialog, LossDetailSheet, LossReverseDialog, type LossPreset } from "@/components/stock/LossDialogs";
import { ProcessingDetailSheet } from "@/components/processing/ProcessingDetailSheet";
import { STOCK_COUNT_RESULT, STOCK_COUNT_STATUS, STOCK_LOSS_STATUS, STOCK_LOSS_TYPE, STOCK_TRANSFER_STATUS, type StockCountResult, type StockLossType } from "@/lib/constants";
import type { MovementFilters, StockBalanceRow, StockCountFilters, StockLossFilters, StockMovementRow, StockTransferRow, StockCountRow, StockLossRow } from "@/mock/types";

type Tab = "balance" | "ledger" | "transfer" | "count" | "loss";

const TABS: { key: Tab; label: string }[] = [
  { key: "balance", label: "结存" },
  { key: "ledger", label: "流水" },
  { key: "transfer", label: "调拨记录" },
  { key: "count", label: "库存盘点" },
  { key: "loss", label: "损耗管理" },
];

const monthFrom = () => todayISO().slice(0, 8) + "01";

/** 记录列表一页 100 条（§2.3「分页展示」，复查 §6：不许拿 2000 截断当全部） */
const RECORDS_PAGE_SIZE = 100;

function Pager({ page, total, onPage }: { page: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / RECORDS_PAGE_SIZE));
  if (total <= RECORDS_PAGE_SIZE) return null;
  return (
    <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
      <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        上一页
      </Button>
      <span className="tnum">第 {page} / {pages} 页 · 共 {total} 条</span>
      <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        下一页
      </Button>
    </div>
  );
}

/**
 * 流水行的业务标签（复查 §6）：定名看**原业务**——红冲行自身方向是反的
 * （盘亏的红冲行 kind=in，若按本行显示就成了「盘盈」），必须用指回的原行方向判定。
 * §3.1：列表与 CSV 区分调入、调出、盘盈、盘亏、损耗及其红冲。
 */
function moveBizLabel(m: StockMovementRow): string | null {
  const orig = m.reversal_of_kind ?? m.kind; // 红冲行按原行方向定名
  const rev = m.reversal_of_id != null ? "红冲" : "";
  if (m.count_no != null) return `${orig === "in" ? "盘盈" : "盘亏"}${rev}`;
  if (m.loss_no != null) return rev ? "损耗红冲" : "损耗";
  if (m.transfer_no != null) return `${orig === "out" ? "调出" : "调入"}${rev}`;
  if (m.processing_no != null) return `${orig === "out" ? "加工领料" : "加工产出"}${rev}`;
  return null;
}

export function StockPage() {
  const [tab, setTab] = useState<Tab>("balance");
  const { data: warehouses = [] } = useWarehouses();
  const { data: varieties = [] } = useVarieties();

  const [wh, setWh] = useState<number | null>(null);
  const [variety, setVariety] = useState<number | null>(null);
  const [movFilters, setMovFilters] = useState<MovementFilters>({
    kind: "all",
    date_from: monthFrom(),
    date_to: todayISO(),
    page_size: 2000,
  });
  const [trFilters, setTrFilters] = useState<{ date_from: string; date_to: string }>({ date_from: monthFrom(), date_to: todayISO() });
  const [trPage, setTrPage] = useState(1);
  const [cntPage, setCntPage] = useState(1);
  const [losPage, setLosPage] = useState(1);
  const [cntFilters, setCntFilters] = useState<Omit<StockCountFilters, "warehouse_id" | "variety_id">>({
    date_from: monthFrom(),
    date_to: todayISO(),
    result: "all",
    status: "all",
  });
  const [losFilters, setLosFilters] = useState<Omit<StockLossFilters, "warehouse_id" | "variety_id">>({
    date_from: monthFrom(),
    date_to: todayISO(),
    loss_type: "all",
    status: "all",
  });

  // 调拨弹窗状态
  const [createOpen, setCreateOpen] = useState(false);
  const [preset, setPreset] = useState<TransferPreset | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [reverseTarget, setReverseTarget] = useState<StockTransferRow | null>(null);
  // 盘点弹窗状态
  const [countCreateOpen, setCountCreateOpen] = useState(false);
  const [countPreset, setCountPreset] = useState<CountPreset | null>(null);
  const [countDetailId, setCountDetailId] = useState<number | null>(null);
  const [countDetailOpen, setCountDetailOpen] = useState(false);
  const [countReverseTarget, setCountReverseTarget] = useState<StockCountRow | null>(null);
  // 损耗弹窗状态
  const [lossCreateOpen, setLossCreateOpen] = useState(false);
  const [lossPreset, setLossPreset] = useState<LossPreset | null>(null);
  const [lossDetailId, setLossDetailId] = useState<number | null>(null);
  const [lossDetailOpen, setLossDetailOpen] = useState(false);
  const [lossReverseTarget, setLossReverseTarget] = useState<StockLossRow | null>(null);
  // 加工流水点开加工单详情（0065）：右侧抽屉，与调拨/盘点/损耗详情同一交互
  const [procDetailId, setProcDetailId] = useState<number | null>(null);
  const [procDetailOpen, setProcDetailOpen] = useState(false);

  const balanceQ = useQuery({ queryKey: ["stock-balance"], queryFn: () => api.stockBalance() });
  const movementsQ = useQuery({
    queryKey: ["stock-movements", wh, variety, movFilters],
    queryFn: () => api.stockMovements({ ...movFilters, warehouse_id: wh, variety_id: variety }),
  });
  const transfersQ = useQuery({
    queryKey: ["stock-transfers", wh, variety, trFilters, trPage],
    queryFn: () =>
      api.stockTransferList({
        warehouse_id: wh,
        variety_id: variety,
        date_from: trFilters.date_from,
        date_to: trFilters.date_to,
        page: trPage,
        page_size: RECORDS_PAGE_SIZE,
      }),
    enabled: tab === "transfer",
  });
  const countsQ = useQuery({
    queryKey: ["stock-counts", wh, variety, cntFilters, cntPage],
    queryFn: () => api.stockCountList({ warehouse_id: wh, variety_id: variety, ...cntFilters, page: cntPage, page_size: RECORDS_PAGE_SIZE }),
    enabled: tab === "count",
  });
  const lossesQ = useQuery({
    queryKey: ["stock-losses", wh, variety, losFilters, losPage],
    queryFn: () => api.stockLossList({ warehouse_id: wh, variety_id: variety, ...losFilters, page: losPage, page_size: RECORDS_PAGE_SIZE }),
    enabled: tab === "loss",
  });

  function openCreate(p: TransferPreset | null) {
    setPreset(p);
    setCreateOpen(true);
  }
  function openDetail(id: number | null) {
    setDetailId(id);
    setDetailOpen(true);
  }
  function openCountCreate(p: CountPreset | null) {
    setCountPreset(p);
    setCountCreateOpen(true);
  }
  function openCountDetail(id: number | null) {
    setCountDetailId(id);
    setCountDetailOpen(true);
  }
  function openLossCreate(p: LossPreset | null) {
    setLossPreset(p);
    setLossCreateOpen(true);
  }
  function openLossDetail(id: number | null) {
    setLossDetailId(id);
    setLossDetailOpen(true);
  }
  /** 损耗弹窗里的「查看近期流水」入口（§7.2）：带上当前仓/品种切到流水标签 */
  function openLedgerFromLoss(w: number | null, v: number | null) {
    setLossCreateOpen(false);
    setWh(w);
    setVariety(v);
    setTab("ledger");
  }
  /** 流水行点单号：按业务来源进对应的详情抽屉（§3.1 关联靠外键，不解析备注） */
  function openMoveDetail(m: StockMovementRow) {
    if (m.count_id != null) return openCountDetail(m.count_id);
    if (m.loss_id != null) return openLossDetail(m.loss_id);
    if (m.transfer_id != null) return openDetail(m.transfer_id);
  }

  /* ------------------------------------------------------------------ 结存 */

  const rows = balanceQ.data ?? [];
  /** 按仓房分组展示；每格结存 = Σ入 − Σ出，与下方流水同一判据 */
  const grouped = useMemo(() => {
    const map = new Map<number, { name: string; code: string; cells: StockBalanceRow[] }>();
    for (const r of rows) {
      const g = map.get(r.warehouse_id) ?? { name: r.warehouse_name, code: r.warehouse_code, cells: [] };
      g.cells.push(r);
      map.set(r.warehouse_id, g);
    }
    return [...map.values()].sort((a, b) => a.code.localeCompare(b.code));
  }, [rows]);
  const totalBalance = rows.reduce((s, r) => s + r.balance_01kg, 0);
  const negative = rows.filter((r) => r.balance_01kg < 0);

  /** 行内调拨的禁用原因：结存≤0、仓房停用、品种停用、未指定品种。给出人话，禁用但说得出为什么。 */
  function transferDisabledReason(r: StockBalanceRow): string | null {
    const whRow = warehouses.find((w) => w.id === r.warehouse_id);
    if (whRow && whRow.is_active !== 1) return "仓房已停用";
    if (r.variety_id == null) return "未指定品种的期初量不得挪给某一品种";
    const vRow = varieties.find((v) => v.id === r.variety_id);
    if (vRow && vRow.is_active !== 1) return "品种已停用";
    if (r.balance_01kg <= 0) return "结存不大于零，无粮可调";
    return null;
  }
  /** 盘点比调拨宽：零库存、负结存都允许（§6.1）；只有档案停用与未定品种拦。 */
  function countDisabledReason(r: StockBalanceRow): string | null {
    const whRow = warehouses.find((w) => w.id === r.warehouse_id);
    if (whRow && whRow.is_active !== 1) return "仓房已停用";
    if (r.variety_id == null) return "未指定品种的期初量请先核实归属再盘点";
    const vRow = varieties.find((v) => v.id === r.variety_id);
    if (vRow && vRow.is_active !== 1) return "品种已停用";
    return null;
  }
  /** 损耗只扣已入账库存：零库存禁止报损（§布局「零库存允许盘点，禁止调出或报损」）。 */
  function lossDisabledReason(r: StockBalanceRow): string | null {
    const base = countDisabledReason(r);
    if (base) return base;
    if (r.balance_01kg <= 0) return "结存不大于零，不能报损（如需核实请先盘点）";
    return null;
  }

  /* ------------------------------------------------------------------ 流水 */

  const moves = movementsQ.data?.rows ?? [];
  const moveColumns = useMemo<Column<StockMovementRow>[]>(
    () => [
      { key: "at", header: "记账时间", cell: (r) => <span className="tnum text-xs">{dateTime(r.operated_at)}</span>, sortValue: (r) => r.operated_at },
      { key: "date", header: "业务日期", cell: (r) => <span className="tnum">{r.business_date}</span>, sortValue: (r) => r.business_date },
      {
        key: "kind",
        header: "方向",
        // 本行增减方向（入仓/出仓）＋原业务标识并列：红冲行「方向」是反的，名字看原业务
        cell: (r) => {
          const label = moveBizLabel(r);
          return (
            <span className="inline-flex items-center gap-1">
              <span className={cn("font-medium", r.kind === "in" ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400")}>
                {r.kind === "in" ? "入仓" : r.kind === "out" ? "出仓" : r.kind}
              </span>
              {label ? <span className="text-[10px] text-muted-foreground">{label}</span> : null}
            </span>
          );
        },
        sortValue: (r) => r.kind,
      },
      {
        key: "doc",
        header: "凭据单据",
        cell: (r) =>
          r.count_no || r.loss_no ? (
            <button type="button" className="tnum underline-offset-2 hover:underline" onClick={() => openMoveDetail(r)}>
              {r.count_no ?? r.loss_no}
            </button>
          ) : r.processing_no ? (
            <button type="button" className="tnum underline-offset-2 hover:underline" onClick={() => { setProcDetailId(r.processing_id); setProcDetailOpen(true); }}>
              {r.processing_no}
            </button>
          ) : r.transfer_no ? (
            <button
              type="button"
              className="tnum underline-offset-2 hover:underline"
              onClick={() => openDetail(r.transfer_id)}
            >
              {r.transfer_no}
            </button>
          ) : r.outbound_no ? (
            <Link to="/outbound/$no" params={{ no: r.outbound_no }} className="tnum underline-offset-2 hover:underline">
              {r.outbound_no}
            </Link>
          ) : r.order_no ? (
            <Link to="/orders/$orderNo" params={{ orderNo: r.order_no }} className="tnum underline-offset-2 hover:underline">
              {r.order_no}
            </Link>
          ) : (
            "—"
          ),
      },
      { key: "party", header: "往来单位", cell: (r) => orDash(r.party_name) },
      { key: "variety", header: "品种 / 等级", cell: (r) => `${orDash(r.variety_name)}${r.grade ? ` · ${r.grade}` : ""}` },
      { key: "wh", header: "仓房", cell: (r) => orDash(r.warehouse_name) },
      {
        key: "qty",
        header: "变动量",
        align: "right",
        cell: (r) => (
          <span className={cn("tnum font-medium", r.signed_01kg < 0 && "text-destructive")}>
            {r.signed_01kg > 0 ? "+" : ""}
            {tonPrecise(r.signed_01kg)}
          </span>
        ),
        sortValue: (r) => r.signed_01kg,
        footer: (rs) => <span className="tnum">{ton(rs.reduce((s, r) => s + r.signed_01kg, 0))}</span>,
      },
      {
        key: "amount",
        header: "金额",
        align: "right",
        cell: (r) => <span className="tnum">{r.amount_fen == null ? "—" : money(r.amount_fen)}</span>,
        sortValue: (r) => r.amount_fen,
      },
      { key: "operator", header: "经办", cell: (r) => orDash(r.operator_name) },
      {
        key: "remark",
        header: "备注",
        cell: (r) => (
          <span className="text-xs text-muted-foreground">
            {r.reversal_of_id ? <ToneBadge tone="warning" className="mr-1 h-4 text-[10px]">红冲</ToneBadge> : null}
            {orDash(r.remark)}
          </span>
        ),
      },
    ],
    [],
  );

  async function exportCsv() {
    try {
      // 导出走全量分页拉取（复查 §6：一屏 2000 条不是全部）——循环到 total 收齐为止
      let collected: StockMovementRow[] = [];
      let page = 1;
      for (;;) {
        const p = await api.stockMovements({ ...movFilters, warehouse_id: wh, variety_id: variety, page, page_size: 2000 });
        collected = collected.concat(p.rows);
        if (p.rows.length === 0 || collected.length >= p.total) break;
        page += 1;
        if (page > 50) {
          toast.error("流水超过 10 万条，导出中止——请缩小日期范围分次导出");
          return;
        }
      }
      if (collected.length === 0) {
        toast.error("当前筛选结果为空，没有可导出的行");
        return;
      }
      const headers = ["记账时间", "业务日期", "本次方向", "业务类型", "凭据单据", "往来单位", "品种", "等级", "仓房", "变动量吨", "金额元", "经办", "备注"];
      const data = collected.map((r) => [
        dateTime(r.operated_at),
        r.business_date,
        r.kind === "in" ? "入仓" : r.kind === "out" ? "出仓" : r.kind,
        // 业务类型按原业务定名（含红冲后缀）；本次增减方向在上一列，两者分列（复查 §6）
        moveBizLabel(r) ?? "",
        r.count_no ?? r.loss_no ?? r.transfer_no ?? r.processing_no ?? r.outbound_no ?? r.order_no ?? "",
        r.party_name ?? "",
        r.variety_name ?? "",
        r.grade ?? "",
        r.warehouse_name ?? "",
        (r.signed_01kg / 10000).toFixed(4),
        r.amount_fen == null ? "" : (r.amount_fen / 100).toFixed(2),
        r.operator_name,
        r.remark ?? "",
      ]);
      await exportCsvFile({ filename: csvName(`库存流水_${movFilters.date_from ?? ""}_${movFilters.date_to ?? ""}`), headers, rows: data });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "导出失败");
    }
  }

  /* -------------------------------------------------------------- 调拨记录 */

  const transferRows = transfersQ.data?.rows ?? [];
  const transferColumns = useMemo<Column<StockTransferRow>[]>(
    () => [
      { key: "date", header: "调拨日期", cell: (r) => <span className="tnum">{r.business_date}</span>, sortValue: (r) => r.business_date },
      {
        key: "no",
        header: "单号",
        cell: (r) => (
          <button type="button" className="tnum underline-offset-2 hover:underline" onClick={() => openDetail(r.id)}>
            {r.transfer_no}
          </button>
        ),
      },
      { key: "variety", header: "品种", cell: (r) => r.variety_name },
      { key: "from", header: "调出仓", cell: (r) => r.from_warehouse_name },
      { key: "to", header: "调入仓", cell: (r) => r.to_warehouse_name },
      { key: "weight", header: "重量", align: "right", cell: (r) => <span className="tnum">{tonPrecise(r.weight_01kg)}</span>, sortValue: (r) => r.weight_01kg },
      { key: "operator", header: "经办人", cell: (r) => r.operator_name },
      {
        key: "status",
        header: "状态",
        cell: (r) => (
          <ToneBadge tone={r.status === "done" ? "success" : "warning"}>
            {STOCK_TRANSFER_STATUS[r.status]?.label ?? r.status}
          </ToneBadge>
        ),
      },
      {
        key: "ops",
        header: "操作",
        cell: (r) => (
          <span className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => openDetail(r.id)}>
              详情
            </Button>
            {r.status === "done" && can("stock.transfer.reverse") ? (
              <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setReverseTarget(r)}>
                红冲
              </Button>
            ) : null}
          </span>
        ),
      },
    ],
    [],
  );

  /* -------------------------------------------------------------- 库存盘点 */

  const countRows = countsQ.data?.rows ?? [];
  const countColumns = useMemo<Column<StockCountRow>[]>(
    () => [
      { key: "date", header: "盘点日期", cell: (r) => <span className="tnum">{r.business_date}</span>, sortValue: (r) => r.business_date },
      {
        key: "no",
        header: "单号",
        cell: (r) => (
          <button type="button" className="tnum underline-offset-2 hover:underline" onClick={() => openCountDetail(r.id)}>
            {r.count_no}
          </button>
        ),
      },
      { key: "wh", header: "仓房", cell: (r) => r.warehouse_name },
      { key: "variety", header: "品种", cell: (r) => r.variety_name },
      { key: "book", header: "账面", align: "right", cell: (r) => <span className="tnum">{tonPrecise(r.book_01kg)}</span>, sortValue: (r) => r.book_01kg },
      { key: "counted", header: "实盘", align: "right", cell: (r) => <span className="tnum">{tonPrecise(r.counted_01kg)}</span>, sortValue: (r) => r.counted_01kg },
      {
        key: "diff",
        header: "盘盈 / 盘亏",
        align: "right",
        cell: (r) =>
          r.diff_01kg === 0 ? (
            <span className="text-xs text-muted-foreground">账平</span>
          ) : (
            <span className={cn("tnum font-medium", r.diff_01kg < 0 ? "text-destructive" : "text-emerald-700 dark:text-emerald-400")}>
              {r.diff_01kg > 0 ? `+${tonPrecise(r.diff_01kg)}` : tonPrecise(r.diff_01kg)}
            </span>
          ),
        sortValue: (r) => r.diff_01kg,
      },
      { key: "operator", header: "经办人", cell: (r) => r.operator_name },
      {
        key: "status",
        header: "状态",
        cell: (r) => (
          <span className="inline-flex gap-1">
            <ToneBadge tone={STOCK_COUNT_RESULT[countResultOf(r.diff_01kg)].tone}>{STOCK_COUNT_RESULT[countResultOf(r.diff_01kg)].label}</ToneBadge>
            <ToneBadge tone={r.status === "done" ? "success" : "warning"}>{STOCK_COUNT_STATUS[r.status]?.label ?? r.status}</ToneBadge>
          </span>
        ),
      },
      {
        key: "ops",
        header: "操作",
        cell: (r) => (
          <span className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => openCountDetail(r.id)}>
              详情
            </Button>
            {r.status === "done" && can("stock.count.reverse") ? (
              <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setCountReverseTarget(r)}>
                红冲
              </Button>
            ) : null}
          </span>
        ),
      },
    ],
    [],
  );

  /* -------------------------------------------------------------- 损耗管理 */

  const lossRows = lossesQ.data?.rows ?? [];
  const lossColumns = useMemo<Column<StockLossRow>[]>(
    () => [
      { key: "date", header: "业务日期", cell: (r) => <span className="tnum">{r.business_date}</span>, sortValue: (r) => r.business_date },
      {
        key: "no",
        header: "单号",
        cell: (r) => (
          <button type="button" className="tnum underline-offset-2 hover:underline" onClick={() => openLossDetail(r.id)}>
            {r.loss_no}
          </button>
        ),
      },
      { key: "wh", header: "仓房", cell: (r) => r.warehouse_name },
      { key: "variety", header: "品种", cell: (r) => r.variety_name },
      { key: "type", header: "类型", cell: (r) => STOCK_LOSS_TYPE[r.loss_type]?.label ?? r.loss_type },
      { key: "loss", header: "损耗量", align: "right", cell: (r) => <span className="tnum">{tonPrecise(r.loss_01kg)}</span>, sortValue: (r) => r.loss_01kg },
      {
        key: "rate",
        header: "损耗率",
        align: "right",
        // 直接录入时没有作业前重量——损耗率显示「—」，不拿全仓库存替代（§7.1）
        cell: (r) => (r.calc_mode === "before_after" && r.before_weight_01kg ? <span className="tnum">{((r.loss_01kg / r.before_weight_01kg) * 100).toFixed(2)} %</span> : <span className="text-muted-foreground">—</span>),
      },
      { key: "operator", header: "经办人", cell: (r) => r.operator_name },
      {
        key: "status",
        header: "状态",
        cell: (r) => (
          <ToneBadge tone={r.status === "done" ? "success" : "warning"}>{STOCK_LOSS_STATUS[r.status]?.label ?? r.status}</ToneBadge>
        ),
      },
      {
        key: "ops",
        header: "操作",
        cell: (r) => (
          <span className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => openLossDetail(r.id)}>
              详情
            </Button>
            {r.status === "done" && can("stock.loss.reverse") ? (
              <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setLossReverseTarget(r)}>
                红冲
              </Button>
            ) : null}
          </span>
        ),
      },
    ],
    [],
  );

  const canCreate = can("stock.transfer.create");
  const canCreateCount = can("stock.count.create");
  const canCreateLoss = can("stock.loss.create");

  /* 结存行动作：md 以上平铺（调拨/盘点/损耗 + 看流水），窄屏把写动作收进「更多」、看流水常驻 */
  function balanceRowActions(r: StockBalanceRow) {
    const trReason = transferDisabledReason(r);
    const cnReason = countDisabledReason(r);
    const lsReason = lossDisabledReason(r);
    const wide = (
      <span className="hidden gap-1 md:flex">
        {canCreate ? (
          <Button size="sm" variant="ghost" disabled={trReason != null} title={trReason ?? undefined} onClick={() => openCreate({ warehouse_id: r.warehouse_id, variety_id: r.variety_id ?? -1 })}>
            调拨
          </Button>
        ) : null}
        {canCreateCount ? (
          <Button size="sm" variant="ghost" disabled={cnReason != null} title={cnReason ?? undefined} onClick={() => openCountCreate({ warehouse_id: r.warehouse_id, variety_id: r.variety_id ?? -1 })}>
            盘点
          </Button>
        ) : null}
        {canCreateLoss ? (
          <Button size="sm" variant="ghost" disabled={lsReason != null} title={lsReason ?? undefined} onClick={() => openLossCreate({ warehouse_id: r.warehouse_id, variety_id: r.variety_id ?? -1 })}>
            损耗
          </Button>
        ) : null}
      </span>
    );
    const narrow = canCreate || canCreateCount || canCreateLoss ? (
      <span className="flex md:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="sm" variant="ghost" aria-label="更多操作" />}>
            <MoreHorizontalIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canCreate ? (
              <DropdownMenuItem disabled={trReason != null} title={trReason ?? undefined} onClick={() => openCreate({ warehouse_id: r.warehouse_id, variety_id: r.variety_id ?? -1 })}>
                调拨
              </DropdownMenuItem>
            ) : null}
            {canCreateCount ? (
              <DropdownMenuItem disabled={cnReason != null} title={cnReason ?? undefined} onClick={() => openCountCreate({ warehouse_id: r.warehouse_id, variety_id: r.variety_id ?? -1 })}>
                盘点
              </DropdownMenuItem>
            ) : null}
            {canCreateLoss ? (
              <DropdownMenuItem disabled={lsReason != null} title={lsReason ?? undefined} onClick={() => openLossCreate({ warehouse_id: r.warehouse_id, variety_id: r.variety_id ?? -1 })}>
                损耗
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    ) : null;
    return (
      <>
        {wide}
        {narrow}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setWh(r.warehouse_id);
            setVariety(r.variety_id);
            setTab("ledger");
          }}
        >
          看流水
        </Button>
      </>
    );
  }

  const description = () => {
    if (tab === "balance") {
      return balanceQ.isPending ? "正在读结存…" : `全站在库 ${ton(totalBalance)}${negative.length ? ` · ${negative.length} 格为负（超库存出库未拦）` : ""}`;
    }
    if (tab === "ledger") {
      const p = movementsQ.data;
      const total = p?.total ?? 0;
      // 净变动读服务端全量合计（与 total 同一条筛选），不再拿首页行自加——超过 2000 条时两者差着一本账（复查 §6）
      return `共 ${total} 条流水 · 当前筛选净变动 ${p ? ton(p.net_01kg) : "—"}${total > (p?.rows.length ?? 0) ? " · 列表仅显示最新 2000 条，导出为全量" : ""}`;
    }
    if (tab === "transfer") {
      return transfersQ.isPending ? "正在读调拨记录…" : `共 ${transfersQ.data?.total ?? 0} 张调拨单`;
    }
    if (tab === "count") {
      const p = countsQ.data;
      return countsQ.isPending ? "正在读盘点记录…" : `共 ${p?.total ?? 0} 张盘点单 · 有效盘盈 ${ton(p?.gain_01kg ?? 0)} · 有效盘亏 ${ton(p?.loss_01kg ?? 0)}`;
    }
    const p = lossesQ.data;
    return lossesQ.isPending ? "正在读损耗记录…" : `共 ${p?.total ?? 0} 张损耗单 · 有效损耗合计 ${ton(p?.loss_sum_01kg ?? 0)}`;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="库存台账"
        description={description()}
        tabs={
          <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="gap-0">
            <TabsList className="mb-1 h-auto max-w-full flex-wrap justify-start">
              {TABS.map((t) => (
                <TabsTrigger key={t.key} value={t.key} className="flex-none text-sm">
                  {t.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
        actions={
          <>
            {tab === "ledger" ? (
              <Button size="sm" variant="outline" onClick={exportCsv} disabled={moves.length === 0}>
                <DownloadIcon />
                导出
              </Button>
            ) : null}
            {canCreate ? (
              <Button size="sm" onClick={() => openCreate(null)}>
                ＋ 新建调拨单
              </Button>
            ) : null}
            {/* 盘点/损耗入口：结存/流水/调拨 三个标签放「更多」，两个业务标签页头直接给按钮（§布局） */}
            {(tab === "balance" || tab === "ledger" || tab === "transfer") && (canCreateCount || canCreateLoss) ? (
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button size="sm" variant="outline" aria-label="更多" />}>
                  更多
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {canCreateCount ? <DropdownMenuItem onClick={() => openCountCreate(null)}>＋ 新建盘点单</DropdownMenuItem> : null}
                  {canCreateLoss ? <DropdownMenuItem onClick={() => openLossCreate(null)}>＋ 新建损耗单</DropdownMenuItem> : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            {tab === "count" && canCreateCount ? (
              <Button size="sm" onClick={() => openCountCreate(null)}>
                ＋ 新建盘点单
              </Button>
            ) : null}
            {tab === "loss" && canCreateLoss ? (
              <Button size="sm" onClick={() => openLossCreate(null)}>
                ＋ 新建损耗单
              </Button>
            ) : null}
          </>
        }
      />

      <div className={PAGE_CARD}>
        {/* 五个视图共用这一排仓房 + 品种筛选：从结存某一格下钻到流水/调拨/盘点/损耗，靠的就是同一组条件 */}
        <div className="filter-bar mb-3 flex flex-wrap items-center gap-x-2.5 gap-y-2">
          <InlineField label="仓房" className="w-48">
            <Choose
              aria-label="仓房"
              className={bareControl}
              value={wh == null ? ALL : String(wh)}
              onChange={(v) => {
                setWh(v === ALL ? null : Number(v));
                setTrPage(1);
                setCntPage(1);
                setLosPage(1);
              }}
              options={[{ value: ALL, label: "全部" }, ...warehouses.map((w) => ({ value: String(w.id), label: `${w.code} ${w.name}` }))]}
            />
          </InlineField>
          <InlineField label="品种" className="w-40">
            <Choose
              aria-label="品种"
              className={bareControl}
              value={variety == null ? ALL : String(variety)}
              onChange={(v) => {
                setVariety(v === ALL ? null : Number(v));
                setTrPage(1);
                setCntPage(1);
                setLosPage(1);
              }}
              options={[{ value: ALL, label: "全部" }, ...varieties.map((v) => ({ value: String(v.id), label: v.name }))]}
            />
          </InlineField>
          {tab === "ledger" ? (
            <>
              <InlineField label="方向" className="w-36">
                <Choose
                  aria-label="方向"
                  className={bareControl}
                  value={movFilters.kind ?? "all"}
                  onChange={(v) => setMovFilters((f) => ({ ...f, kind: v as MovementFilters["kind"] }))}
                  options={[
                    { value: "all", label: "全部" },
                    { value: "in", label: "入仓" },
                    { value: "out", label: "出仓" },
                  ]}
                />
              </InlineField>
              <InlineField label="业务日期" className="w-80">
                <DateRangePicker
                  value={{ from: movFilters.date_from ?? "", to: movFilters.date_to ?? "" }}
                  onChange={(f, t) => setMovFilters((x) => ({ ...x, date_from: f, date_to: t }))}
                  className={bareControl}
                />
              </InlineField>
            </>
          ) : null}
          {tab === "transfer" ? (
            <InlineField label="调拨日期" className="w-80">
              <DateRangePicker
                value={{ from: trFilters.date_from, to: trFilters.date_to }}
                onChange={(f, t) => {
                  setTrFilters({ date_from: f, date_to: t });
                  setTrPage(1);
                }}
                className={bareControl}
              />
            </InlineField>
          ) : null}
          {tab === "count" ? (
            <>
              <InlineField label="盘点日期" className="w-80">
                <DateRangePicker
                  value={{ from: cntFilters.date_from ?? "", to: cntFilters.date_to ?? "" }}
                  onChange={(f, t) => {
                    setCntFilters((x) => ({ ...x, date_from: f, date_to: t }));
                    setCntPage(1);
                  }}
                  className={bareControl}
                />
              </InlineField>
              <InlineField label="结果" className="w-36">
                <Choose
                  aria-label="结果"
                  className={bareControl}
                  value={cntFilters.result ?? "all"}
                  onChange={(v) => {
                    setCntFilters((x) => ({ ...x, result: v as StockCountResult | "all" }));
                    setCntPage(1);
                  }}
                  options={[
                    { value: "all", label: "全部" },
                    { value: "gain", label: "盘盈" },
                    { value: "loss", label: "盘亏" },
                    { value: "flat", label: "账实相符" },
                  ]}
                />
              </InlineField>
              <InlineField label="状态" className="w-32">
                <Choose
                  aria-label="状态"
                  className={bareControl}
                  value={cntFilters.status ?? "all"}
                  onChange={(v) => {
                    setCntFilters((x) => ({ ...x, status: v as StockCountFilters["status"] }));
                    setCntPage(1);
                  }}
                  options={[
                    { value: "all", label: "全部" },
                    { value: "done", label: "有效" },
                    { value: "reversed", label: "已红冲" },
                  ]}
                />
              </InlineField>
            </>
          ) : null}
          {tab === "loss" ? (
            <>
              <InlineField label="业务日期" className="w-80">
                <DateRangePicker
                  value={{ from: losFilters.date_from ?? "", to: losFilters.date_to ?? "" }}
                  onChange={(f, t) => {
                    setLosFilters((x) => ({ ...x, date_from: f, date_to: t }));
                    setLosPage(1);
                  }}
                  className={bareControl}
                />
              </InlineField>
              <InlineField label="类型" className="w-40">
                <Choose
                  aria-label="类型"
                  className={bareControl}
                  value={losFilters.loss_type ?? "all"}
                  onChange={(v) => {
                    setLosFilters((x) => ({ ...x, loss_type: v as StockLossType | "all" }));
                    setLosPage(1);
                  }}
                  options={[
                    { value: "all", label: "全部" },
                    ...(Object.keys(STOCK_LOSS_TYPE) as StockLossType[]).map((k) => ({ value: k, label: STOCK_LOSS_TYPE[k].label })),
                  ]}
                />
              </InlineField>
              <InlineField label="状态" className="w-32">
                <Choose
                  aria-label="状态"
                  className={bareControl}
                  value={losFilters.status ?? "all"}
                  onChange={(v) => {
                    setLosFilters((x) => ({ ...x, status: v as StockLossFilters["status"] }));
                    setLosPage(1);
                  }}
                  options={[
                    { value: "all", label: "全部" },
                    { value: "done", label: "有效" },
                    { value: "reversed", label: "已红冲" },
                  ]}
                />
              </InlineField>
            </>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setWh(null);
              setVariety(null);
              setTrPage(1);
              setCntPage(1);
              setLosPage(1);
            }}
          >
            清除筛选
          </Button>
        </div>

        {tab === "balance" ? (
          <div className="flex flex-col gap-4">
            {/* 结存没回来之前 grouped 必然是空数组，直接进空态等于对着 15 吨的库说"还没有任何库存"；
                查询出错时（retry: 0）更是会一直停在这句话上。空态只在结果真的到手之后才有资格说话。 */}
            {balanceQ.isPending ? (
              <Skeleton className="h-32 w-full" />
            ) : grouped.length === 0 ? (
              <EmptyState
                title="还没有任何库存流水"
                description="过磅结算并登记入仓去向、或完成销售单、登记出库单后，这里会自动出现流水。"
              />
            ) : null}
            {grouped.map((g) => (
              <Card key={g.code} size="sm" className="gap-0 p-0">
                <CardHeader className="bg-muted/30 px-3 py-2">
                  <CardTitle className="text-sm font-medium">
                    {g.code} · {g.name}
                  </CardTitle>
                  <CardAction>
                    <span className="tnum text-xs text-muted-foreground">
                      在库 {ton(g.cells.reduce((s, c) => s + c.balance_01kg, 0))} · {g.cells.length} 个品种
                    </span>
                  </CardAction>
                </CardHeader>
                <CardContent className="p-0">
                <DataTable
                  columns={[
                    { key: "variety", header: "品种", cell: (r) => orDash(r.variety_name ?? (r.variety_id == null ? "未定品种" : null)) },
                    { key: "grade", header: "等级口径", cell: () => <span className="text-xs text-muted-foreground">按品种汇总，不分等级</span> },
                    { key: "in", header: "累计入仓", align: "right", cell: (r) => <span className="tnum">{ton(r.in_01kg)}</span>, sortValue: (r) => r.in_01kg },
                    { key: "out", header: "累计出仓", align: "right", cell: (r) => <span className="tnum">{ton(r.out_01kg)}</span>, sortValue: (r) => r.out_01kg },
                    {
                      key: "balance",
                      header: "账面结存",
                      align: "right",
                      cell: (r) => (
                        <span className={cn("tnum font-medium", r.balance_01kg < 0 && "text-destructive")}>
                          {ton(r.balance_01kg)}
                          {r.balance_01kg < 0 ? <span className="ml-1 text-[10px] font-normal">超库存</span> : null}
                        </span>
                      ),
                      sortValue: (r) => r.balance_01kg,
                      title: "Σ入 − Σ出；入库只认已结算的结算重量",
                    },
                    {
                      key: "pending",
                      header: "待入账",
                      align: "right",
                      cell: (r) =>
                        r.pending_in_01kg > 0 ? (
                          <span className="tnum text-amber-700 dark:text-amber-400" title="已卸磅、净重已知但尚未结算，不计入结存">
                            {ton(r.pending_in_01kg)}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        ),
                      sortValue: (r) => r.pending_in_01kg,
                    },
                    { key: "last", header: "最后动仓", cell: (r) => <span className="text-xs text-muted-foreground">{r.last_move_at ? dateTime(r.last_move_at) : "—"}</span> },
                    { key: "drill", header: "操作", cell: (r) => balanceRowActions(r) },
                  ]}
                  rows={g.cells}
                  rowKey={(r) => `${r.warehouse_id}-${r.variety_id ?? 0}`}
                  dense
                  loading={balanceQ.isLoading}
                />
                </CardContent>
              </Card>
            ))}
            <p className="text-xs text-muted-foreground">
              结存不含未结算入仓量，已卸磅未结算部分见「待入账」；货位不计入结存；红冲不改历史流水；调拨两仓等量、只动库存账；盘点只记差额、账平也留单；损耗按作业逐笔扣减、不碰钱。
            </p>
          </div>
        ) : tab === "ledger" ? (
          <DataTable
            columns={moveColumns}
            rows={moves}
            rowKey={(r) => `${r.kind}-${r.id}`}
            loading={movementsQ.isLoading}
            empty={<p className="py-8 text-center text-sm text-muted-foreground">这一段时间没有动仓记录</p>}
          />
        ) : tab === "transfer" ? (
          <div>
            <DataTable
              columns={transferColumns}
              rows={transferRows}
              rowKey={(r) => r.id}
              loading={transfersQ.isLoading}
              empty={<p className="py-8 text-center text-sm text-muted-foreground">这一段时间没有调拨记录</p>}
            />
            <Pager page={trPage} total={transfersQ.data?.total ?? 0} onPage={setTrPage} />
          </div>
        ) : tab === "count" ? (
          <div>
            <DataTable
              columns={countColumns}
              rows={countRows}
              rowKey={(r) => r.id}
              loading={countsQ.isLoading}
              empty={<p className="py-8 text-center text-sm text-muted-foreground">这一段时间没有盘点记录；零库存也允许盘点</p>}
            />
            <Pager page={cntPage} total={countsQ.data?.total ?? 0} onPage={setCntPage} />
          </div>
        ) : (
          <div>
            <DataTable
              columns={lossColumns}
              rows={lossRows}
              rowKey={(r) => r.id}
              loading={lossesQ.isLoading}
              empty={<p className="py-8 text-center text-sm text-muted-foreground">这一段时间没有损耗记录</p>}
            />
            <Pager page={losPage} total={lossesQ.data?.total ?? 0} onPage={setLosPage} />
          </div>
        )}
      </div>

      <TransferCreateDialog open={createOpen} onOpenChange={setCreateOpen} preset={preset} />
      <TransferDetailSheet open={detailOpen} onOpenChange={setDetailOpen} transferId={detailId} />
      <TransferReverseDialog open={reverseTarget != null} onOpenChange={(o) => !o && setReverseTarget(null)} transfer={reverseTarget} />
      <CountCreateDialog open={countCreateOpen} onOpenChange={setCountCreateOpen} preset={countPreset} />
      <CountDetailSheet
        open={countDetailOpen}
        onOpenChange={setCountDetailOpen}
        countId={countDetailId}
        onReverse={(row) => {
          setCountDetailOpen(false);
          setCountReverseTarget(row);
        }}
      />
      <CountReverseDialog open={countReverseTarget != null} onOpenChange={(o) => !o && setCountReverseTarget(null)} count={countReverseTarget} />
      <LossCreateDialog open={lossCreateOpen} onOpenChange={setLossCreateOpen} preset={lossPreset} onOpenLedger={openLedgerFromLoss} />
      <LossDetailSheet
        open={lossDetailOpen}
        onOpenChange={setLossDetailOpen}
        lossId={lossDetailId}
        onReverse={(row) => {
          setLossDetailOpen(false);
          setLossReverseTarget(row);
        }}
      />
      <LossReverseDialog open={lossReverseTarget != null} onOpenChange={(o) => !o && setLossReverseTarget(null)} loss={lossReverseTarget} />
      <ProcessingDetailSheet procId={procDetailId} open={procDetailOpen} onOpenChange={setProcDetailOpen} />
    </div>
  );
}
