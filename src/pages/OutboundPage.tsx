/**
 * 出库单中心（05 §3 `/outbound`，02 §M11）。
 *
 * 与磅单中心同一套界面纪律，两处刻意一致：
 *  1. **合计与行同一条筛选**（`summary` 由后端与列表同一趟扫描算出，见 03 §9 索引说明）。
 *     分屏对不上数是最难发现的那种错，所以这里不接受前端自己再 reduce 一遍。
 *  2. **超库存的行整行淡黄底 + 「超库存」徽章**：颜色不是唯一提示，
 *     黑白打印与色弱场景徽章文字仍在（05 §6.2）。这句话是服务端复算后写进
 *     `stock_warning` 的，列表只是把它露出来，不在前端重算一遍判据。
 *
 * 净重有两条来源（0029）：制单时手填，或到详情页的「地磅称重」里现取（毛 − 皮）。
 * 这一页本身不给实时读数——那是磅房工作台③称重区的形状；出库单要的是"这张单称过没有、
 * 谁称的、第几次"，所以这里只把**重量来源**摊成一列。出库码单打印仍在下一批。
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DownloadIcon, PlusIcon, SearchIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import {
  OUTBOUND_KIND, OUTBOUND_STATUS, PAYMENT_STATUS, WEIGHT_SOURCE,
  type OutboundKind, type OutboundStatus,
} from "@/lib/constants";
import { toKg, toYuanPerKg } from "@/lib/format";
import { money, orDash, price, ton, todayISO, weight } from "@/lib/format";
import { csvName } from "@/lib/csv";
import { exportCsvFile } from "@/lib/export-csv";
import { useHotkey } from "@/hooks/useHotkey";
import { searchKeyword } from "@/lib/ticket-code";
import { useWarehouses } from "@/hooks/useLookups";
import { actorId, useSession } from "@/store/session";
import { ALL, Choose } from "@/components/business/Choose";
import { DataTable, type Column } from "@/components/ui/data-table";
import { PaymentStatusBadge, ToneBadge, WeightSourceBadge } from "@/components/business/badges";
import { useQuickDetail } from "@/components/business/quickDetail";
import { PAGE_CARD, EmptyState, PageHeader } from "@/components/business/layout";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { OutboundFormDialog } from "@/components/outbound/OutboundFormDialog";
import { CloseOutboundDialog } from "@/components/outbound/CloseOutboundDialog";
import type { OutboundFilters, OutboundOrder } from "@/mock/types";

const DEFAULT_FILTERS: OutboundFilters = {
  date_from: todayISO().slice(0, 8) + "01",
  date_to: todayISO(),
  status: "all",
  kind: "all",
  warehouse_id: null,
  keyword: "",
  page_size: 2000,
};

export function OutboundPage() {
  const qc = useQueryClient();
  const can = useSession((s) => s.can);
  const { data: warehouses = [] } = useWarehouses();

  const [filters, setFilters] = useState<OutboundFilters>(DEFAULT_FILTERS);
  const [kw, setKw] = useState("");
  const [form, setForm] = useState<{ open: boolean; editing: OutboundOrder | null }>({ open: false, editing: null });
  /**
   * 待删除的草稿行：行尾那颗「删除」把自己那一行塞进来，确认框与详情页的作废红冲共用一张
   * （`CloseOutboundDialog` 的 delete 模式）。判据在服务端，这里只给入口。
   */
  const [delRow, setDelRow] = useState<OutboundOrder | null>(null);

  const query = useQuery({
    queryKey: ["outbound", filters],
    queryFn: () => api.listOutbound(filters),
  });
  const rows = query.data?.rows ?? [];
  const summary = query.data?.summary;
  const patch = (p: Partial<OutboundFilters>) => setFilters((f) => ({ ...f, ...p }));

  /**
   * 提交关键字：本版的码就是票上那行单号，这一层兜的是手上的老纸（载荷比号多两位）
   * 与枪的回车后缀、全角数字（判据在 `lib/ticket-code::searchKeyword`）。
   * 剥完之后把框里的字一起换成真正去查的那一串，所见即所查；手打的领出方、车牌原样不动。
   */
  const applyKeyword = () => {
    const k = searchKeyword(kw);
    setKw(k);
    patch({ keyword: k });
  };

  const complete = useMutation({
    mutationFn: (no: string) => api.completeOutbound({ order_no: no, operator_id: actorId() }),
    onSuccess: (row) => {
      // 完成出库会留下库存流水并可能带一句超库存警示——警示要看得见，故用 warning 不用 success
      if (row.stock_warning) toast.warning(row.stock_warning, { duration: 9000 });
      else toast.success(`${row.order_no} 已出库，库存已扣 ${ton(row.net_weight_01kg)}`);
      qc.invalidateQueries({ queryKey: ["outbound"] });
      qc.invalidateQueries({ queryKey: ["stock-balance"] });
      qc.invalidateQueries({ queryKey: ["stock-movements"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const columns = useMemo<Column<OutboundOrder>[]>(
    () => [
      { key: "order_no", header: "单号", cell: (r) => <span className="tnum font-medium">{r.order_no}</span>, sortValue: (r) => r.order_no },
      { key: "business_date", header: "业务日期", cell: (r) => <span className="tnum">{r.business_date}</span>, sortValue: (r) => r.business_date },
      { key: "kind", header: "类型", cell: (r) => OUTBOUND_KIND[r.kind].label, sortValue: (r) => r.kind },
      {
        key: "party",
        header: "客户 / 领用方",
        cell: (r) => <span className="font-medium">{orDash(r.party_name ?? r.counterparty_label)}</span>,
        sortValue: (r) => r.party_name ?? r.counterparty_label ?? "",
      },
      { key: "variety", header: "品种 / 等级", cell: (r) => `${orDash(r.variety_name)}${r.grade ? ` · ${r.grade}` : ""}` },
      { key: "wh", header: "出仓仓房", cell: (r) => orDash(r.slot_label ? `${r.warehouse_name} / ${r.slot_label}` : r.warehouse_name) },
      {
        key: "net",
        header: "出库净重",
        align: "right",
        cell: (r) => (
          <span className="tnum">
            {r.net_weight_01kg == null ? "—" : weight(r.net_weight_01kg)}
            {r.sale_mode === "piece" && r.piece_count != null ? (
              <span className="ml-1 text-[10px] text-muted-foreground">
                {r.piece_count} {r.bag_type_name ? "袋" : "件"}
                {r.bag_type_name ? ` · ${r.bag_type_name}` : ""}
              </span>
            ) : null}
          </span>
        ),
        sortValue: (r) => r.net_weight_01kg,
        footer: (rs) => <span className="tnum">{ton(rs.reduce((s, r) => s + (r.net_weight_01kg ?? 0), 0))}</span>,
      },
      {
        key: "source",
        header: "重量来源",
        cell: (r) => <WeightSourceBadge source={r.weight_source} />,
        title: "「地磅」＝在详情页「地磅称重」里取的读数；「手录」＝人工填写，会标在单上",
      },
      {
        key: "price",
        header: "单价",
        align: "right",
        // 按件/按袋档（0066/0067）印 元/件[袋] × 件[袋]数，按公斤价与称重档维持 元/公斤
        cell: (r) => (
          <span className="tnum">
            {r.sale_mode === "piece" && r.price_fen_per_piece != null
              ? `${money(r.price_fen_per_piece)}/${r.bag_type_name ? "袋" : "件"}${r.piece_count != null ? ` × ${r.piece_count}` : ""}`
              : price(r.price_fen_per_ton)}
          </span>
        ),
        sortValue: (r) => r.price_fen_per_piece ?? r.price_fen_per_ton,
      },
      {
        key: "goods",
        header: "货款",
        align: "right",
        cell: (r) => <span className="tnum">{r.goods_amount_fen == null ? "—" : money(r.goods_amount_fen)}</span>,
        sortValue: (r) => r.goods_amount_fen,
        footer: (rs) => <span className="tnum">{money(rs.reduce((s, r) => s + (r.goods_amount_fen ?? 0), 0))}</span>,
      },
      {
        // 人工费用（0064 费用引擎按 outbound+单据 id 汇总）：与进货台账同一套口径与样式
        key: "fee",
        header: "人工费用",
        align: "right",
        cell: (r) => {
          const total = r.fee_total_fen ?? 0;
          const pending = r.fee_pending_count ?? 0;
          if (total <= 0 && pending === 0) return <span className="tnum text-muted-foreground">—</span>;
          return (
            <span className="tnum" title={r.fee_detail || undefined}>
              {total > 0 && money(total)}
              {pending > 0 && <span className={total > 0 ? "ml-1 text-[10px] text-warning" : "text-[10px] text-warning"}>待确认{pending}</span>}
            </span>
          );
        },
        sortValue: (r) => r.fee_total_fen ?? 0,
        footer: (rs) => <span className="tnum">{money(rs.reduce((s, r) => s + (r.fee_total_fen ?? 0), 0))}</span>,
      },
      { key: "status", header: "状态", cell: (r) => <ToneBadge tone={OUTBOUND_STATUS[r.status].tone}>{OUTBOUND_STATUS[r.status].label}</ToneBadge>, sortValue: (r) => r.status },
      { key: "payment", header: "收款", cell: (r) => r.kind === "sale" && r.status === "done" ? <PaymentStatusBadge collection status={r.payment_status} /> : "—" },
      {
        key: "actions",
        header: "操作",
        align: "right",
        /**
         * 钉死末列，与磅单中心同一条口径（05 §6.3）：行不响应单击，「详情」又是每一行都要点的，
         * 跟着横向滚动条走等于逼人每看一行先拖一次。
         */
        pinRight: true,
        cell: (r) => (
          <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
            {r.status === "draft" && (
              <>
                <Button size="xs" variant="ghost" className="text-xs" disabled={!can("outbound.create")} onClick={() => setForm({ open: true, editing: r })}>
                  修改
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-xs"
                  disabled={!can("outbound.create") || complete.isPending}
                  onClick={() => complete.mutate(r.order_no)}
                >
                  {r.kind === "sale" ? "完成销售" : "完成出库"}
                </Button>
                {/*
                  真删这张草稿（02 §F11.8）：与制单同岗，判据（上过磅不许删、非草稿不许删）在 Rust。
                  上过磅的行点了会被服务端原句退回——列表这一列本来就不显示读数，
                  与其在这里再算一遍判据，不如把那句人话露出来。
                */}
                <Button
                  size="xs"
                  variant="ghost"
                  className="text-xs text-muted-foreground hover:text-destructive"
                  disabled={!can("outbound.create")}
                  title="真删这张草稿：只删没上过磅的，删掉后纸上不留字、单号也不回收"
                  onClick={() => setDelRow(r)}
                >
                  删除
                </Button>
              </>
            )}
            {/* 超库存的行整行染琥珀（见 rowClassName），这里只补一句字，别让提示只剩颜色 */}
            {r.stock_warning ? <span className="text-xs text-muted-foreground">见警示</span> : null}
            <Button
              size="xs"
              variant="ghost"
              className="text-xs"
              onClick={() => useQuickDetail.getState().open("outbound", r.order_no)}
            >
              详情
            </Button>
          </div>
        ),
      },
    ],
    [can, complete],
  );

  async function exportCsv() {
    if (rows.length === 0) {
      toast.error("当前筛选结果为空，没有可导出的单");
      return;
    }
    // 列顺序与列表一致，人工费用列与后端 OutboundOrder 的派生字段同源（已确认合计 + 逐项明细）
    const headers = [
      "单号", "业务日期", "类型", "客户/领用方", "品种", "等级", "出仓仓房", "货位",
      "出库净重kg", "件/袋数", "单件/袋重量kg", "袋型", "重量来源", "单价",
      "货款元", "人工费用元", "人工费用明细", "状态", "收款状态", "车牌", "司机", "备注",
    ];
    const data = rows.map((r) => [
      r.order_no,
      r.business_date,
      OUTBOUND_KIND[r.kind].label,
      r.party_name ?? r.counterparty_label ?? "",
      r.variety_name ?? "",
      r.grade ?? "",
      r.warehouse_name,
      r.slot_label ?? "",
      r.net_weight_01kg == null ? "" : toKg(r.net_weight_01kg),
      r.piece_count ?? "",
      r.piece_weight_01kg == null ? "" : toKg(r.piece_weight_01kg),
      r.bag_type_name ?? "",
      WEIGHT_SOURCE[r.weight_source]?.label ?? r.weight_source,
      r.sale_mode === "piece" && r.price_fen_per_piece != null
        ? `${(r.price_fen_per_piece / 100).toFixed(2)}元/${r.bag_type_name ? "袋" : "件"}`
        : r.price_fen_per_ton == null
          ? ""
          : `${toYuanPerKg(r.price_fen_per_ton)}元/公斤`,
      r.goods_amount_fen == null ? "" : r.goods_amount_fen / 100,
      (r.fee_total_fen ?? 0) / 100,
      r.fee_detail ?? "",
      OUTBOUND_STATUS[r.status].label,
      r.kind === "sale" && r.status === "done" ? PAYMENT_STATUS[r.payment_status]?.label ?? "" : "",
      r.vehicle_no ?? "",
      r.driver_name ?? "",
      r.remark ?? "",
    ]);
    await exportCsvFile({
      filename: csvName(`销售台账_${filters.date_from ?? ""}_${filters.date_to ?? ""}`),
      headers,
      rows: data,
    });
  }

  useHotkey("ctrl+e", exportCsv, { allowInInput: true });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="销售台账"
        description={`共 ${query.data?.total ?? 0} 张 · 已出库 ${ton(summary?.net_01kg ?? 0)} · 销售额 ${money(summary?.goods_fen ?? 0)}`}
        actions={
          <>
            <Button size="sm" variant="outline" onClick={exportCsv} disabled={rows.length === 0}>
              <DownloadIcon />
              导出（Ctrl+E）
            </Button>
            <Button size="sm" disabled={!can("outbound.create")} onClick={() => setForm({ open: true, editing: null })}>
              <PlusIcon />
              新建销售单
            </Button>
          </>
        }
      />

      <div className={PAGE_CARD}>
        <div className="flex flex-col gap-3">
          <div className="filter-bar flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <InlineField label="业务日期" className="w-80">
              <DateRangePicker
                value={{ from: filters.date_from ?? "", to: filters.date_to ?? "" }}
                onChange={(f, t) => patch({ date_from: f, date_to: t })}
                className={bareControl}
              />
            </InlineField>
            <InlineField label="类型" className="w-40">
              <Choose
                aria-label="单据类型"
                className={bareControl}
                value={filters.kind ?? "all"}
                onChange={(v) => patch({ kind: v as OutboundKind | "all" })}
                options={[
                  { value: "all", label: "全部" },
                  ...(Object.keys(OUTBOUND_KIND) as OutboundKind[]).map((k) => ({ value: k, label: OUTBOUND_KIND[k].label })),
                ]}
              />
            </InlineField>
            <InlineField label="状态" className="w-40">
              <Choose
                aria-label="状态"
                className={bareControl}
                value={filters.status ?? "all"}
                onChange={(v) => patch({ status: v as OutboundStatus | "all" })}
                options={[
                  { value: "all", label: "全部" },
                  ...(Object.keys(OUTBOUND_STATUS) as OutboundStatus[]).map((k) => ({ value: k, label: OUTBOUND_STATUS[k].label })),
                ]}
              />
            </InlineField>
            <InlineField label="仓房" className="w-48">
              <Choose
                aria-label="仓房"
                className={bareControl}
                value={filters.warehouse_id == null ? ALL : String(filters.warehouse_id)}
                onChange={(v) => patch({ warehouse_id: v === ALL ? null : Number(v) })}
                options={[
                  { value: ALL, label: "全部" },
                  ...warehouses.map((w) => ({ value: String(w.id), label: `${w.code} ${w.name}` })),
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
                placeholder="单号 / 客户 / 领用方 / 车牌，回车查询"
                className={bareControl}
              />
            </InlineField>
            <Button size="sm" onClick={applyKeyword}>
              <SearchIcon />
              查询
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setKw("");
                setFilters({ ...DEFAULT_FILTERS, date_from: filters.date_from, date_to: filters.date_to });
              }}
            >
              重置
            </Button>
          </div>

          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            loading={query.isLoading}
            rowHref={(r) => `/outbound/${r.order_no}`}
            empty={<EmptyState title="当前条件下没有单据" description={`制单需要「${can("outbound.create") ? "值仓 / 站长 / 磅员 / 登记员" : "值仓或站长"}」岗位；净重可手填，也可到详情页过地磅现取。`} />}
            rowClassName={(r) => (r.stock_warning ? "bg-amber-50/70 dark:bg-amber-950/20" : undefined)}
          />
        </div>
      </div>

      <OutboundFormDialog open={form.open} onOpenChange={(v) => setForm((s) => ({ ...s, open: v }))} editing={form.editing} />
      <CloseOutboundDialog
        open={delRow != null}
        onOpenChange={(v) => {
          if (!v) setDelRow(null);
        }}
        order={delRow}
        mode="delete"
        onDone={() => setDelRow(null)}
      />
    </div>
  );
}
