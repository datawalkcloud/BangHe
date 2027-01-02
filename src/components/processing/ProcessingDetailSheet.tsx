/**
 * 加工单详情抽屉（§5.2）：基础信息、超库存警示条、投入/产出明细、关联库存流水、
 * 作废与红冲留痕。从台账「详情」或库存流水的加工单号点开，与磅单/销售单详情同右侧抽屉形态。
 */
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { PROCESSING_OUTPUT_ROLE, PROCESSING_STATUS } from "@/lib/constants";
import { dateTime, money, orDash, tonPrecise } from "@/lib/format";
import { FEE_STATUS, type FeeDocLine } from "@/lib/fee-types";
import { CallOut, InfoGrid } from "@/components/business/layout";
import { ToneBadge } from "@/components/business/badges";
import { Button } from "@/components/ui/button";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "cn";
import { can } from "@/store/session";
import type { ProcessingDetail, ProcessingInputRow, ProcessingOutputRow, StockMovementRow } from "@/mock/types";

/** 流水行业务标签，与 `StockPage.moveBizLabel` 的加工分支同一短句（按原行方向定名）。 */
export function procMoveLabel(m: StockMovementRow): string {
  const orig = m.reversal_of_kind ?? m.kind;
  const rev = m.reversal_of_id != null ? "红冲" : "";
  return orig === "out" ? `加工领料${rev}` : `加工产出${rev}`;
}

const inputColumns: Column<ProcessingInputRow>[] = [
  { key: "wh", header: "领料仓房", cell: (r) => r.warehouse_name },
  { key: "var", header: "原料商品", cell: (r) => `${r.variety_name}${r.grade ? ` · ${r.grade}` : ""}` },
  { key: "w", header: "投入重量", align: "right", cell: (r) => <span className="tnum">{tonPrecise(r.weight_01kg)}</span> },
  {
    key: "rate", header: "人工费价格档", cell: (r) => r.fee_rate_name
      ? `${r.fee_rate_name}${r.fee_rate_fen != null ? ` · ${(r.fee_rate_fen / 100).toFixed(2)} 元/吨` : ""}`
      : <span className="text-muted-foreground">默认档</span>,
  },
];

const feeColumns: Column<FeeDocLine>[] = [
  { key: "item", header: "费用项目", cell: (r) => r.tier_name ? `${r.fee_item_name} · ${r.tier_name}` : r.fee_item_name },
  { key: "provider", header: "收款对象", cell: (r) => r.is_exempt === 1 ? "免收" : orDash(r.provider_name) },
  { key: "payer", header: "承担方", cell: (r) => r.payer === "counterparty" ? "对方承担" : r.payer === "station" ? "粮站承担" : "—" },
  { key: "status", header: "状态", cell: (r) => FEE_STATUS[r.status] ?? r.status },
  { key: "amount", header: "金额", align: "right", cell: (r) => <span className="tnum">{money(r.amount_fen)}</span> },
];

const outputColumns: Column<ProcessingOutputRow>[] = [
  { key: "wh", header: "入库仓房", cell: (r) => r.warehouse_name },
  { key: "var", header: "产出商品", cell: (r) => `${r.variety_name}${r.grade ? ` · ${r.grade}` : ""}` },
  {
    key: "role", header: "主/副", cell: (r) => (
      <ToneBadge tone={r.output_role === "main" ? "info" : "neutral"}>{PROCESSING_OUTPUT_ROLE[r.output_role]?.label ?? r.output_role}</ToneBadge>
    ),
  },
  { key: "w", header: "产出重量", align: "right", cell: (r) => <span className="tnum">{tonPrecise(r.weight_01kg)}</span> },
  { key: "y", header: "出成率", align: "right", cell: (r) => <span className="tnum">{(r.yield_001pct / 100).toFixed(2)}%</span> },
];

const moveColumns: Column<StockMovementRow>[] = [
  {
    key: "dir", header: "业务类型", cell: (r) => (
      <span className={cn("font-medium", r.kind === "in" ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400")}>
        {procMoveLabel(r)}
      </span>
    ),
  },
  { key: "wh", header: "仓房", cell: (r) => orDash(r.warehouse_name) },
  { key: "var", header: "商品", cell: (r) => orDash(r.variety_name) },
  {
    key: "qty", header: "变动量", align: "right", cell: (r) => (
      <span className={cn("tnum font-medium", r.signed_01kg < 0 && "text-destructive")}>
        {r.signed_01kg > 0 ? "+" : ""}
        {tonPrecise(r.signed_01kg)}
      </span>
    ),
  },
  { key: "date", header: "业务日期", cell: (r) => <span className="tnum">{r.business_date}</span> },
  { key: "at", header: "记账时间", cell: (r) => <span className="tnum text-xs">{dateTime(r.operated_at)}</span> },
  { key: "op", header: "经办", cell: (r) => orDash(r.operator_name) },
];

export function ProcessingDetailBody({ id, embedded: _embedded }: { id: number; embedded?: boolean }) {
  const q = useQuery({ queryKey: ["processing-detail", id], queryFn: () => api.processingDetail(id) });
  if (q.isPending) return <Skeleton className="h-40 w-full" />;
  const d: ProcessingDetail | null = q.data ?? null;
  if (d == null) return <p className="py-8 text-center text-sm text-muted-foreground">加工单不存在或已被删除</p>;
  const st = PROCESSING_STATUS[d.status];
  return (
    <div className="space-y-4 pb-6">
      <InfoGrid
        cols={2}
        items={[
          { label: "单号", value: <span className="tnum font-medium">{d.processing_no}</span> },
          { label: "状态", value: <ToneBadge tone={st?.tone ?? "neutral"}>{st?.label ?? d.status}</ToneBadge> },
          { label: "业务日期", value: <span className="tnum">{d.business_date}</span> },
          { label: "生产批号", value: orDash(d.batch_no) },
          { label: "车间/班组", value: orDash(d.workshop) },
          { label: "制单人", value: d.operator_name },
          { label: "投入合计", value: <span className="tnum">{tonPrecise(d.total_input_01kg)}</span> },
          { label: "产出合计", value: <span className="tnum">{tonPrecise(d.total_output_01kg)}</span> },
          { label: "加工损耗", value: <span className={cn("tnum", d.loss_01kg < 0 && "text-destructive")}>{tonPrecise(d.loss_01kg)}</span> },
          { label: "综合产出率", value: d.total_input_01kg > 0 ? <span className="tnum">{(d.total_output_01kg / d.total_input_01kg * 100).toFixed(2)}%</span> : "—" },
          { label: "人工费用", value: <span className="tnum font-medium">{money(d.fee_total_fen)}</span> },
          { label: "完工过账", value: d.confirmed_at ? `${orDash(d.confirmed_by_name)} · ${dateTime(d.confirmed_at)}` : "—", span: 2 },
          { label: "备注", value: orDash(d.remark), span: 2 },
        ]}
      />
      {d.stock_warning ? <CallOut tone="warning" title="超库存领料警示">{d.stock_warning}</CallOut> : null}
      {d.status === "voided" ? (
        <CallOut tone="danger" title="已作废">{orDash(d.void_reason)} · {orDash(d.voided_by_name)} {d.voided_at ? dateTime(d.voided_at) : ""}</CallOut>
      ) : null}
      {d.status === "reversed" ? (
        <CallOut tone="warning" title="已红冲">{orDash(d.reverse_reason)} · {orDash(d.reversed_by_name)} {d.reversed_at ? dateTime(d.reversed_at) : ""}；原始流水保留，反向行见下表</CallOut>
      ) : null}
      <div>
        <p className="mb-1.5 text-xs font-medium text-muted-foreground">投入原料（完工逐条记「加工领料」出仓）</p>
        <DataTable columns={inputColumns} rows={d.inputs} rowKey={(r) => `in-${r.id}`} dense />
      </div>
      <div>
        <p className="mb-1.5 text-xs font-medium text-muted-foreground">产出成品 / 副产品（完工逐条记「加工产出」入仓）</p>
        <DataTable columns={outputColumns} rows={d.outputs} rowKey={(r) => `out-${r.id}`} dense />
      </div>
      {(d.fee_lines ?? []).length > 0 ? (
        <div>
          <p className="mb-1.5 text-xs font-medium text-muted-foreground">人工费用（按价格档分组，完工过账落定金额；可在「人工费用」台账登记付款）</p>
          <DataTable columns={feeColumns} rows={d.fee_lines} rowKey={(_r, i) => `fee-${i}`} dense />
        </div>
      ) : null}
      <div>
        <p className="mb-1.5 text-xs font-medium text-muted-foreground">关联库存流水（草稿/作废无流水；红冲后这里能看到成对的反向行）</p>
        <DataTable columns={moveColumns} rows={d.movements} rowKey={(r) => `${r.id}`} dense />
      </div>
      {d.status === "done" && can("processing.reverse") ? (
        <p className="text-xs text-muted-foreground">红冲请从台账该行的「红冲」发起（弹窗会先核每格成品结存够不够冲）。</p>
      ) : null}
      <Button size="sm" variant="ghost" onClick={() => q.refetch()}>刷新</Button>
    </div>
  );
}

export function ProcessingDetailSheet({ procId, open, onOpenChange }: { procId: number | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Sheet open={open && procId != null} onOpenChange={onOpenChange}>
      <SheetContent className="w-[620px] overflow-y-auto sm:max-w-[620px]">
        <SheetHeader>
          <SheetTitle className="text-sm">加工单详情</SheetTitle>
        </SheetHeader>
        {procId != null ? <ProcessingDetailBody id={procId} /> : null}
      </SheetContent>
    </Sheet>
  );
}
