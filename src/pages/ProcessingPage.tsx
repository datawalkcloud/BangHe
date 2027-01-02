// 生产加工台账（docs/design/briefs/加工业务-开发设计与验收.md，迁移 0065）。
//
// 交互骨架抄库存台账的既有分节：筛选条 + DataTable + 操作列按状态与权限出钮。
// 上午开草稿、下午过账是车间常态，所以列表行上「编辑 / 完工过账 / 作废 / 红冲」直达；
// 「保存并完工」也留在制单弹窗里，一次填完的单不必两头点。
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DownloadIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
} from "lucide-react";
import { toast } from "sonner";
import { EmptyState, PAGE_CARD, PageHeader } from "@/components/business/layout";
import { StatCard, StatCardGrid } from "@/components/business/StatCard";
import { ToneBadge } from "@/components/business/badges";
import { QuickDetailLink } from "@/components/business/quickDetail";
import { Choose } from "@/components/business/Choose";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { DataTable, type Column } from "@/components/ui/data-table";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PROCESSING_STATUS } from "@/lib/constants";
import { can } from "@/store/session";
import { api } from "@/lib/api";
import type { ProcessingFilters, ProcessingOrderRow, ProcessingPage } from "@/mock/types";
import { dateTime, money, todayISO, ton } from "@/lib/format";
import { csvName } from "@/lib/csv";
import { exportCsvFile } from "@/lib/export-csv";
import {
  ProcessingFormDialog,
  type ProcessingFormTarget,
} from "@/components/processing/ProcessingFormDialog";
import {
  ProcessingConfirmDialog,
  ProcessingReverseDialog,
  ProcessingVoidDialog,
} from "@/components/processing/ProcessingActionDialogs";
import { ProcessingDetailSheet } from "@/components/processing/ProcessingDetailSheet";
import { cn } from "cn";

const PAGE_SIZE = 50;
const monthFrom = () => todayISO().slice(0, 8) + "01";

const STATUS_FILTERS = [{ value: "all", label: "全部状态" }, ...Object.entries(PROCESSING_STATUS).map(([value, m]) => ({ value, label: m.label }))];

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

export function ProcessingPage() {
  const qc = useQueryClient();
  const [filters, setFilters] = useState<ProcessingFilters>({
    date_from: monthFrom(),
    date_to: todayISO(),
    status: "all",
    keyword: "",
    page: 1,
    page_size: PAGE_SIZE,
  });
  const [busy, setBusy] = useState(false);

  const [formTarget, setFormTarget] = useState<ProcessingFormTarget | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [voidId, setVoidId] = useState<number | null>(null);
  const [reverseId, setReverseId] = useState<number | null>(null);

  const mayManage = can("processing.manage");
  const mayReverse = can("processing.reverse");

  const pageQ = useQuery({
    queryKey: ["processing-list", filters],
    queryFn: () => api.processingList(filters),
  });

  // 照此单再开：先取整单详情再进「复制」表单——重量清空但仓/商品/角色结构原样带过去
  const copyQ = useMutation({
    mutationFn: async (id: number) => {
      const d = await api.processingDetail(id);
      if (!d) throw new Error("加工单不存在，请刷新后重试");
      return d;
    },
    onSuccess: (d) => {
      setFormTarget({ mode: "copy", detail: d });
      setFormOpen(true);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  function patch(next: Partial<ProcessingFilters>) {
    setFilters((f) => ({ ...f, ...next, page: next.page ?? 1 }));
  }

  async function onExport() {
    setBusy(true);
    try {
      // 导出走全量分页拉取，与库存流水同一纪律：一屏不是全部
      let collected: ProcessingOrderRow[] = [];
      let page = 1;
      for (;;) {
        const p = await api.processingList({ ...filters, page, page_size: 500 });
        collected = collected.concat(p.rows);
        if (p.rows.length === 0 || collected.length >= p.total) break;
        page += 1;
        if (page > 200) {
          toast.error("加工单超过 10 万条，导出中止——请缩小日期范围分次导出");
          return;
        }
      }
      if (collected.length === 0) {
        toast.error("当前筛选结果为空，没有可导出的行");
        return;
      }
      const headers = ["单据编号", "业务日期", "批次号", "车间班组", "投入合计(吨)", "产出合计(吨)", "损耗(吨)", "综合产出率(%)", "人工费用(元)", "状态", "制单人", "完工时间", "备注"];
      const rows = collected.map((r) => [
        r.processing_no,
        r.business_date,
        r.batch_no ?? "",
        r.workshop ?? "",
        ton(r.total_input_01kg),
        ton(r.total_output_01kg),
        ton(r.loss_01kg),
        r.total_input_01kg > 0 ? ((r.total_output_01kg * 10000) / r.total_input_01kg / 100).toFixed(2) : "",
        (r.fee_total_fen / 100).toFixed(2),
        PROCESSING_STATUS[r.status].label,
        r.operator_name,
        r.confirmed_at ? dateTime(r.confirmed_at) : "",
        r.remark ?? "",
      ]);
      await exportCsvFile({ filename: csvName(`加工台账_${filters.date_from ?? ""}_${filters.date_to ?? ""}`), headers, rows });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "导出失败");
    } finally {
      setBusy(false);
    }
  }

  const rows = pageQ.data?.rows ?? [];
  const total = pageQ.data?.total ?? 0;
  const sumIn = pageQ.data?.total_input_01kg ?? 0;
  const sumOut = pageQ.data?.total_output_01kg ?? 0;
  const sumFee = pageQ.data?.total_fee_fen ?? 0;
  const rate = sumIn > 0 ? (sumOut * 10000) / sumIn / 100 : null;

  const columns: Column<ProcessingOrderRow>[] = [
    {
      key: "no",
      header: "单据编号",
      cell: (r) => (
        <QuickDetailLink type="processing" id={r.id} className="tnum text-brand">
          {r.processing_no}
        </QuickDetailLink>
      ),
    },
    { key: "date", header: "业务日期", cell: (r) => <span className="tnum whitespace-nowrap">{r.business_date}</span> },
    { key: "batch", header: "批次号", cell: (r) => (r.batch_no ? <span className="tnum">{r.batch_no}</span> : <span className="text-muted-foreground">—</span>) },
    { key: "shop", header: "车间班组", cell: (r) => r.workshop ?? <span className="text-muted-foreground">—</span> },
    { key: "in", header: "投入(吨)", align: "right", cell: (r) => <span className="tnum text-muted-foreground">{ton(r.total_input_01kg)}</span> },
    {
      key: "out",
      header: "产出(吨)",
      align: "right",
      cell: (r) => (
        <span className="tnum inline-flex items-center justify-end gap-1">
          {r.status === "reversed" ? <RotateCcwIcon size={12} className="text-muted-foreground" aria-label="已红冲" /> : null}
          {ton(r.total_output_01kg)}
        </span>
      ),
    },
    {
      key: "loss",
      header: "损耗(吨)",
      align: "right",
      cell: (r) => <span className={cn("tnum", r.loss_01kg < 0 && "text-destructive")}>{ton(r.loss_01kg)}</span>,
    },
    {
      key: "rate",
      header: "产出率",
      align: "right",
      cell: (r) => (
        <span className="tnum text-muted-foreground">
          {r.total_input_01kg > 0 ? `${((r.total_output_01kg * 10000) / r.total_input_01kg / 100).toFixed(1)} %` : "—"}
        </span>
      ),
    },
    {
      key: "fee",
      header: "人工费用",
      align: "right",
      cell: (r) => <span className="tnum">{money(r.fee_total_fen)}</span>,
    },
    {
      key: "status",
      header: "状态",
      cell: (r) => {
        const st = PROCESSING_STATUS[r.status];
        return <ToneBadge tone={st?.tone ?? "neutral"}>{st?.label ?? r.status}</ToneBadge>;
      },
    },
    { key: "op", header: "制单人", cell: (r) => <span className="text-muted-foreground">{r.operator_name}</span> },
    { key: "done", header: "完工时间", cell: (r) => <span className="tnum text-muted-foreground">{r.confirmed_at ? dateTime(r.confirmed_at) : "—"}</span> },
    {
      key: "act",
      header: "操作",
      align: "right",
      // 与销售台账、人工费用同一口径：操作列钉在右缘，行内按钮统一 xs 轻量样式
      pinRight: true,
      cell: (r) => (
        <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="ghost" className="text-xs" onClick={() => { setDetailId(r.id); setDetailOpen(true); }}>详情</Button>
          {r.status === "draft" && mayManage ? (
            <>
              <Button size="xs" variant="ghost" className="text-xs" onClick={() => { setFormTarget({ mode: "edit", id: r.id }); setFormOpen(true); }}>编辑</Button>
              <Button size="xs" variant="outline" className="text-xs" onClick={() => setConfirmId(r.id)}>完工过账</Button>
              <Button size="xs" variant="ghost" className="text-xs text-muted-foreground hover:text-destructive" onClick={() => setVoidId(r.id)}>作废</Button>
            </>
          ) : null}
          {r.status === "done" && mayReverse ? (
            <Button size="xs" variant="ghost" className="text-xs text-destructive" onClick={() => setReverseId(r.id)}>红冲</Button>
          ) : null}
          <Button size="xs" variant="ghost" className="text-xs" onClick={() => copyQ.mutate(r.id)}>照此单再开</Button>
        </div>
      ),
    },
  ];

  const page = filters.page ?? 1;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="生产加工"
        description={`共 ${total} 单 · 投入 ${ton(sumIn)} 吨 · 产出 ${ton(sumOut)} 吨${rate == null ? "" : ` · 综合产出率 ${rate.toFixed(1)}%`} · 人工费用 ${money(sumFee, false)} 元`}
        actions={
          <>
            <Button size="sm" variant="outline" onClick={onExport} disabled={busy}>
              <DownloadIcon />
              {busy ? "导出中…" : "导出台账"}
            </Button>
            <Button size="sm" onClick={() => { setFormTarget({ mode: "create" }); setFormOpen(true); }} disabled={!mayManage}>
              <PlusIcon />
              新建加工单
            </Button>
          </>
        }
      />
      <div className={cn(PAGE_CARD, "space-y-3")}>
        <div className="filter-bar flex flex-wrap items-end gap-x-2.5 gap-y-2">
          <InlineField label="业务日期" className="w-64">
            <DateRangePicker
              aria-label="业务日期"
              value={{ from: filters.date_from ?? "", to: filters.date_to ?? "" }}
              onChange={(from, to) => patch({ date_from: from || undefined, date_to: to || undefined })}
              className={bareControl}
              allowClear
            />
          </InlineField>
          <InlineField label="状态" className="w-32">
            <Choose
              aria-label="状态"
              className={bareControl}
              value={filters.status ?? "all"}
              onChange={(v) => patch({ status: v as ProcessingFilters["status"] })}
              options={STATUS_FILTERS}
            />
          </InlineField>
          <InlineField label="关键字" className="min-w-[18rem] flex-1">
            <Input
              value={filters.keyword ?? ""}
              onChange={(e) => setFilters((f) => ({ ...f, keyword: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") void qc.invalidateQueries({ queryKey: ["processing-list"] });
              }}
              placeholder="单号 / 批次号 / 车间班组，回车查询"
              className={bareControl}
            />
          </InlineField>
          <Button size="sm" onClick={() => void qc.invalidateQueries({ queryKey: ["processing-list"] })}>
            <SearchIcon />
            查询
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setFilters({ date_from: monthFrom(), date_to: todayISO(), status: "all", keyword: "", page: 1, page_size: PAGE_SIZE })}
          >
            重置
          </Button>
        </div>

        <StatCardGrid>
          <StatCard label="加工单" value={total} unit="单" hint="含草稿与各状态，可按上方筛选收窄" />
          <StatCard label="累计投入" value={ton(sumIn)} unit="吨" tone="info" hint="仅已完工口径（红冲后归零）" />
          <StatCard label="累计产出" value={ton(sumOut)} unit="吨" tone="success" hint="主产品 + 副产品全部入仓" />
          <StatCard label="加工损耗" value={ton(sumIn - sumOut)} unit="吨" hint="投入 − 产出；负数说明产出填报超料" />
          <StatCard
            label="综合产出率"
            value={rate == null ? "—" : rate.toFixed(1)}
            unit={rate == null ? undefined : "%"}
            hint="产出 ÷ 投入：榨油 15-18%、稻谷出米 65-70%、小麦出粉 70-75%"
          />
          <StatCard label="人工费用" value={money(sumFee, false)} unit="元" tone="warning" hint="仅已完工口径；按投入净重 × 价格档汇总" />
        </StatCardGrid>

        <DataTable
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id}
          loading={pageQ.isPending}
          empty={<EmptyState title="当前条件下没有加工单" description="点「新建加工单」开草稿：上午投料先记投入，下午压榨完补上产出重量再「完工过账」；一次填完的单直接「保存并完工」。" />}
        />
        <Pager page={page} total={total} onPage={(p) => patch({ page: p })} />
      </div>

      <ProcessingFormDialog open={formOpen} onOpenChange={setFormOpen} target={formTarget} />
      {/* key 绑单据 id：弹窗常驻挂载，不 remount 的话 request_id 与原因输入会跨单残留——
          第二张单会撞上后端「请求标识已用于另一张加工单」的幂等闸（评审 P0）。同单重试 key 不变，幂等语义保留 */}
      <ProcessingConfirmDialog key={`confirm-${confirmId ?? "none"}`} procId={confirmId} open={confirmId != null} onOpenChange={(o) => !o && setConfirmId(null)} />
      <ProcessingVoidDialog key={`void-${voidId ?? "none"}`} procId={voidId} open={voidId != null} onOpenChange={(o) => !o && setVoidId(null)} />
      <ProcessingReverseDialog key={`reverse-${reverseId ?? "none"}`} procId={reverseId} open={reverseId != null} onOpenChange={(o) => !o && setReverseId(null)} />
      <ProcessingDetailSheet
        procId={detailId}
        open={detailOpen}
        onOpenChange={setDetailOpen}
      />
    </div>
  );
}