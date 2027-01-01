/**
 * 库存调拨的三件套（docs/design/briefs/库存调拨-开发设计与验收 §2.2/§2.3）：
 *  · TransferCreateDialog —— 新建调拨单（页头空白开 / 结存行带入并锁定来源）；
 *  · TransferReverseDialog —— 红冲确认（先摊开原单与反向路径，原因必填，二次确认）；
 *  · TransferDetailSheet —— 详情抽屉（调拨记录行与库存流水的调拨单号共用同一份）。
 *
 * 两条硬口径（与后端 stock_transfer.rs 同源，前端只是把同一句话说到前面）：
 *  1. **重量按十进制字符串换算成 0.1kg 整数**（1 吨 = 10,000 个单位），最多 4 位小数，
 *     超精度当场拒绝——禁止静默取整；能否调拨比整数，不看格式化结果。
 *  2. **请求标识幂等**：弹窗打开生成一次，任何字段修改后另生成；双击确认、超时重试
 *     沿用同一标识，由服务端取回原结果。
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { STOCK_TRANSFER_STATUS } from "@/lib/constants";
import { dateTime, orDash, tonPrecise, todayISO } from "@/lib/format";
import { useVarieties, useWarehouses } from "@/hooks/useLookups";
import { ALL, Choose } from "@/components/business/Choose";
import { InfoGrid } from "@/components/business/layout";
import { ToneBadge } from "@/components/business/badges";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "cn";
import type {
  StockBalanceRow,
  StockMovementRow,
  StockTransferDetail,
  StockTransferRow,
} from "@/mock/types";

/** 吨文本 → 0.1kg 整数。十进制字符串转换，最多 4 位小数，非法/超精度回 null。
 *  盘点/损耗弹窗共用同一把尺（`CountDialogs.tsx` / `LossDialogs.tsx`）。 */
export function tonsTo01kg(text: string): number | null {
  const s = text.trim();
  if (!/^\d+(\.\d{1,4})?$/.test(s)) return null;
  const [intPart, frac = ""] = s.split(".");
  const scaled = Number(intPart + frac.padEnd(4, "0"));
  if (!Number.isSafeInteger(scaled) || scaled <= 0) return null;
  return scaled;
}

/** 同上，但**允许 0**：盘点实盘可以为零（空仓起账 §6.1），烘干后重量也可以为零
 *  （产出全部失水/烧焦，前后端同口径——复查 §6.5 前端误拦）。空串仍回 null。 */
export function tonsTo01kgAllowZero(text: string): number | null {
  const s = text.trim();
  if (!/^\d+(\.\d{1,4})?$/.test(s)) return null;
  const [intPart, frac = ""] = s.split(".");
  const scaled = Number(intPart + frac.padEnd(4, "0"));
  if (!Number.isSafeInteger(scaled) || scaled < 0) return null;
  return scaled;
}

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/* ============================================================== 新建调拨单 */

export interface TransferPreset {
  /** 结存行「调拨」带入并锁定的调出仓房与商品 */
  warehouse_id: number;
  variety_id: number;
}

export function TransferCreateDialog({ open, onOpenChange, preset }: DialogProps & { preset?: TransferPreset | null }) {
  const { data: warehouses = [] } = useWarehouses();
  const { data: varieties = [] } = useVarieties();
  const queryClient = useQueryClient();

  const [date, setDate] = useState(todayISO());
  const [fromWh, setFromWh] = useState<number | null>(null);
  const [toWh, setToWh] = useState<number | null>(null);
  const [variety, setVariety] = useState<number | null>(null);
  const [weightText, setWeightText] = useState("");
  const [remark, setRemark] = useState("");

  // 打开即重置：页头入口从空白表单开始；结存行入口带入并锁定调出仓房与商品
  useEffect(() => {
    if (!open) return;
    setDate(todayISO());
    setFromWh(preset?.warehouse_id ?? null);
    setToWh(null);
    setVariety(preset?.variety_id ?? null);
    setWeightText("");
    setRemark("");
  }, [open, preset]);

  // 结存矩阵是可用量的唯一读口径（与弹窗预览、详情同一份），加载失败禁止确认
  const balanceQ = useQuery({
    queryKey: ["stock-balance"],
    queryFn: () => api.stockBalance(),
    enabled: open,
  });
  const rows: StockBalanceRow[] = balanceQ.data ?? [];
  const available = useMemo(() => {
    if (fromWh == null || variety == null) return null;
    return rows.find((r) => r.warehouse_id === fromWh && r.variety_id === variety)?.balance_01kg ?? 0;
  }, [rows, fromWh, variety]);
  const target = useMemo(() => {
    if (toWh == null || variety == null) return null;
    return rows.find((r) => r.warehouse_id === toWh && r.variety_id === variety)?.balance_01kg ?? 0;
  }, [rows, toWh, variety]);

  const weight = tonsTo01kg(weightText);
  const weightInvalid = weightText.trim() !== "" && weight == null;
  const weightExceeds = weight != null && available != null && weight > available;

  // 请求标识：弹窗打开生成一次，**只在字段内容变化时另生成**（设计稿 §2.2）。
  // 提交失败（含超时、响应丢失）不换号——首次可能已在服务端成功，原号重试才能取回
  // 原结果而不是重复调拨；真改了内容（比如按提示下调重量）自然会因字段变化换新号。
  const requestId = useMemo(() => {
    if (!open) return "";
    void date;
    void fromWh;
    void toWh;
    void variety;
    void weightText;
    void remark;
    return crypto.randomUUID();
  }, [open, date, fromWh, toWh, variety, weightText, remark]);

  const create = useMutation({
    mutationFn: (input: Parameters<typeof api.stockTransferCreate>[0]) => api.stockTransferCreate(input),
    onSuccess: (detail) => {
      void queryClient.invalidateQueries({ queryKey: ["stock-balance"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-transfers"] });
      void queryClient.invalidateQueries({ queryKey: ["warehouse-totals"] });
      // 调拨改变库存＝掀动盘点/损耗的版本与账面预览（§8.3.4「其他打开的库存预览」）
      void queryClient.invalidateQueries({ queryKey: ["stock-counts"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-losses"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-snapshot"] });
      toast.success(`调拨成功，单号 ${detail.transfer_no}，可在「调拨记录」中查看详情`);
      onOpenChange(false);
    },
    onError: (e: Error) => {
      // 失败留在弹窗：提示原因并刷新可用量。请求标识**不换**——响应丢失时首次可能
      // 已成功，原号重试由服务端幂等取回；改内容后字段变化自然换新号
      toast.error(e.message);
      void queryClient.invalidateQueries({ queryKey: ["stock-balance"] });
    },
  });

  const activeWarehouses = warehouses.filter((w) => w.is_active === 1);
  const activeVarieties = varieties.filter((v) => v.is_active === 1);
  const ready =
    date.trim() !== "" &&
    fromWh != null &&
    toWh != null &&
    fromWh !== toWh &&
    variety != null &&
    weight != null &&
    !weightExceeds &&
    available != null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="text-sm">新建调拨单</DialogTitle>
          <DialogDescription className="text-xs">
            本站仓房之间等量调拨，确认即生效；取消不取号、不记账。
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-x-4 gap-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs">调拨日期</Label>
            <Input type="date" value={date} max={todayISO()} onChange={(e) => setDate(e.target.value)} className="h-8" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">经办人</Label>
            <Input value="当前登录人员" readOnly disabled className="h-8" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">调出仓房</Label>
            {preset ? (
              <Input value={`${rows.find((r) => r.warehouse_id === preset.warehouse_id)?.warehouse_name ?? ""}（带入锁定）`} readOnly disabled className="h-8" />
            ) : (
              <Choose
                aria-label="调出仓房"
                value={fromWh == null ? ALL : String(fromWh)}
                onChange={(v) => {
                  setFromWh(v === ALL ? null : Number(v));
                  if (toWh != null && Number(v) === toWh) setToWh(null);
                }}
                options={[{ value: ALL, label: "请选择" }, ...activeWarehouses.map((w) => ({ value: String(w.id), label: `${w.code} ${w.name}` }))]}
              />
            )}
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">调入仓房</Label>
            <Choose
              aria-label="调入仓房"
              value={toWh == null ? ALL : String(toWh)}
              onChange={(v) => setToWh(v === ALL ? null : Number(v))}
              options={[
                { value: ALL, label: "请选择" },
                ...activeWarehouses.filter((w) => w.id !== fromWh).map((w) => ({ value: String(w.id), label: `${w.code} ${w.name}` })),
              ]}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">调拨商品</Label>
            {preset ? (
              <Input value={`${rows.find((r) => r.variety_id === preset.variety_id)?.variety_name ?? ""}（带入锁定）`} readOnly disabled className="h-8" />
            ) : (
              <Choose
                aria-label="调拨商品"
                value={variety == null ? ALL : String(variety)}
                onChange={(v) => setVariety(v === ALL ? null : Number(v))}
                options={[{ value: ALL, label: "请选择" }, ...activeVarieties.map((v) => ({ value: String(v.id), label: v.name }))]}
              />
            )}
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">
              可用库存
              <span className="ml-2 tnum text-muted-foreground">{available == null ? "—" : tonPrecise(available)}</span>
            </Label>
            <div className="flex items-center gap-2">
              <Input
                inputMode="decimal"
                placeholder="0.000"
                value={weightText}
                onChange={(e) => setWeightText(e.target.value)}
                className={cn("h-8 tnum", (weightInvalid || weightExceeds) && "border-destructive")}
                aria-label="调拨重量（吨）"
              />
              <span className="text-xs text-muted-foreground">吨</span>
            </div>
          </div>
        </div>

        {weightInvalid ? (
          <p className="text-xs text-destructive">重量最多 4 位小数，超精度请改填（禁止取整）</p>
        ) : weightExceeds ? (
          <p className="text-xs text-destructive">
            调拨重量超过可用库存 {available != null ? tonPrecise(available) : ""}，无法调出
          </p>
        ) : null}

        {/* 调拨后库存预览：缺值显示「—」，查询失败不当成零 */}
        <div className="rounded-md border px-3 py-2">
          <p className="mb-1.5 text-xs font-medium text-muted-foreground">调拨后库存</p>
          {balanceQ.isPending ? (
            <Skeleton className="h-8 w-full" />
          ) : balanceQ.isError ? (
            <div className="flex items-center justify-between">
              <p className="text-xs text-destructive">可用量读取失败，禁止确认</p>
              <Button size="sm" variant="ghost" onClick={() => void balanceQ.refetch()}>
                重试
              </Button>
            </div>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-muted-foreground">
                  <th className="py-0.5 text-left font-normal">仓房 · 商品</th>
                  <th className="py-0.5 text-right font-normal">调拨前</th>
                  <th className="py-0.5 text-right font-normal">调拨后</th>
                </tr>
              </thead>
              <tbody className="tnum">
                <tr>
                  <td className="py-0.5">
                    {fromWh != null && variety != null
                      ? `${activeWarehouses.find((w) => w.id === fromWh)?.name ?? "—"} · ${activeVarieties.find((v) => v.id === variety)?.name ?? "—"}`
                      : "—"}
                  </td>
                  <td className="py-0.5 text-right">{available == null ? "—" : tonPrecise(available)}</td>
                  <td className="py-0.5 text-right">{available != null && weight != null ? tonPrecise(available - weight) : "—"}</td>
                </tr>
                <tr>
                  <td className="py-0.5">
                    {toWh != null && variety != null
                      ? `${activeWarehouses.find((w) => w.id === toWh)?.name ?? "—"} · ${activeVarieties.find((v) => v.id === variety)?.name ?? "—"}`
                      : "—"}
                  </td>
                  <td className="py-0.5 text-right">{target == null ? "—" : tonPrecise(target)}</td>
                  <td className="py-0.5 text-right">{target != null && weight != null ? tonPrecise(target + weight) : "—"}</td>
                </tr>
              </tbody>
            </table>
          )}
        </div>

        <div className="space-y-1.5">
          <Label className="text-xs">备注</Label>
          <Input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="选填" className="h-8" />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            disabled={!ready || create.isPending || weightExceeds || weightInvalid}
            onClick={() => {
              if (fromWh == null || toWh == null || variety == null || weight == null) return;
              create.mutate({
                request_id: requestId,
                business_date: date,
                from_warehouse_id: fromWh,
                to_warehouse_id: toWh,
                variety_id: variety,
                weight_01kg: weight,
                remark: remark.trim() || null,
              });
            }}
          >
            {create.isPending ? "确认中…" : "确认调拨"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================ 红冲确认 */

export function TransferReverseDialog({
  open,
  onOpenChange,
  transfer,
}: DialogProps & { transfer: StockTransferRow | null }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (open) {
      setReason("");
    }
  }, [open]);

  // 两仓当前结存取结存矩阵（与列表页同一份缓存）；拿不到显示「—」，不当成零
  const balanceQ = useQuery({
    queryKey: ["stock-balance"],
    queryFn: () => api.stockBalance(),
    enabled: open && transfer != null,
  });
  const rows: StockBalanceRow[] = balanceQ.data ?? [];
  const cellOf = (whId: number) =>
    rows.find((r) => r.warehouse_id === whId && r.variety_id === transfer?.variety_id)?.balance_01kg ?? null;

  // 请求标识：弹窗打开生成一次；失败/超时不换号（响应丢失时首次可能已成功，
  // 原号同原因重试由服务端幂等取回），修改原因内容变化自然换新号
  const requestId = useMemo(() => {
    if (!open || transfer == null) return "";
    void reason;
    return crypto.randomUUID();
  }, [open, transfer, reason]);

  const reverse = useMutation({
    mutationFn: () =>
      api.stockTransferReverse({ transfer_id: transfer!.id, request_id: requestId, reason: reason.trim() }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["stock-balance"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-transfers"] });
      // 详情抽屉的缓存键是单数 `stock-transfer`（复查 §6：只刷列表，红冲后 20s 内
      // 重开详情仍显示旧状态）；单数前缀不会误伤 `stock-transfers` 列表键
      void queryClient.invalidateQueries({ queryKey: ["stock-transfer"] });
      void queryClient.invalidateQueries({ queryKey: ["warehouse-totals"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-counts"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-losses"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-snapshot"] });
      toast.success(`已红冲 ${transfer?.transfer_no ?? ""}，两仓结存已冲回`);
      onOpenChange(false);
    },
    onError: (e: Error) => {
      toast.error(e.message);
    },
  });

  if (transfer == null) return null;
  const fromCell = cellOf(transfer.from_warehouse_id);
  const toCell = cellOf(transfer.to_warehouse_id);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[520px]">
        <DialogHeader>
          <DialogTitle className="text-sm">红冲调拨单 {transfer.transfer_no}</DialogTitle>
          <DialogDescription className="text-xs">原单转为已红冲，追加两条反向流水；原始流水保留，业务日期按原单留痕。</DialogDescription>
        </DialogHeader>

        <InfoGrid
          cols={2}
          items={[
            { label: "原单", value: `${transfer.transfer_no}（${STOCK_TRANSFER_STATUS[transfer.status]?.label ?? transfer.status}）` },
            { label: "商品", value: transfer.variety_name },
            { label: "反向调拨路径", value: `${transfer.to_warehouse_name} → ${transfer.from_warehouse_name}`, span: 2 },
            { label: "重量", value: tonPrecise(transfer.weight_01kg) },
          ]}
        />

        <table className="w-full rounded-md border px-3 py-2 text-xs">
          <thead>
            <tr className="text-muted-foreground">
              <th className="py-1 text-left font-normal">仓房 · 商品</th>
              <th className="py-1 text-right font-normal">当前结存</th>
              <th className="py-1 text-right font-normal">红冲后预计</th>
            </tr>
          </thead>
          <tbody className="tnum">
            <tr>
              <td className="py-1">{transfer.from_warehouse_name} · {transfer.variety_name}</td>
              <td className="py-1 text-right">{fromCell == null ? "—" : tonPrecise(fromCell)}</td>
              <td className="py-1 text-right">{fromCell == null ? "—" : tonPrecise(fromCell + transfer.weight_01kg)}</td>
            </tr>
            <tr>
              <td className="py-1">{transfer.to_warehouse_name} · {transfer.variety_name}</td>
              <td className="py-1 text-right">{toCell == null ? "—" : tonPrecise(toCell)}</td>
              <td className="py-1 text-right">{toCell == null ? "—" : tonPrecise(toCell - transfer.weight_01kg)}</td>
            </tr>
          </tbody>
        </table>

        <div className="space-y-1.5">
          <Label className="text-xs">
            红冲原因<span className="text-destructive">（必填）</span>
          </Label>
          <Textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="例如：2 号仓重量录错，需按原单冲回重开"
            rows={2}
          />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消（不改账）
          </Button>
          <Button
            variant="destructive"
            disabled={reason.trim() === "" || reverse.isPending}
            onClick={() => reverse.mutate()}
          >
            {reverse.isPending ? "红冲中…" : "确认红冲"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================ 详情抽屉 */

const MOVE_KIND: Record<string, string> = { in: "入仓", out: "出仓" };

export function TransferDetailSheet({
  transferId,
  open,
  onOpenChange,
}: DialogProps & { transferId: number | null }) {
  const q = useQuery({
    queryKey: ["stock-transfer", transferId],
    queryFn: () => api.stockTransferGet(transferId!),
    enabled: open && transferId != null,
  });
  const detail: StockTransferDetail | null = q.data ?? null;

  const moveColumns = useMemo<Column<StockMovementRow>[]>(
    () => [
      {
        key: "dir",
        header: "界面方向",
        cell: (r) => (
          <span className={cn("font-medium", r.kind === "in" ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400")}>
            {r.warehouse_id === r.from_warehouse_id && r.from_warehouse_id != null ? "调出" : "调入"}
            <span className="ml-1 text-[10px] font-normal text-muted-foreground">{MOVE_KIND[r.kind] ?? r.kind}</span>
          </span>
        ),
      },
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
      },
      { key: "rev", header: "冲销对象", cell: (r) => (r.reversal_of_id ? <ToneBadge tone="warning">红冲行</ToneBadge> : <span className="text-muted-foreground">—</span>) },
      { key: "date", header: "业务日期", cell: (r) => <span className="tnum">{r.business_date}</span> },
      { key: "at", header: "操作时间", cell: (r) => <span className="tnum text-xs">{dateTime(r.operated_at)}</span> },
      { key: "op", header: "经办", cell: (r) => orDash(r.operator_name) },
    ],
    [],
  );

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-[560px] overflow-y-auto sm:max-w-[560px]">
        <SheetHeader>
          <SheetTitle className="text-sm">调拨单详情</SheetTitle>
        </SheetHeader>
        {q.isPending ? (
          <Skeleton className="h-40 w-full" />
        ) : detail == null ? (
          <p className="py-8 text-center text-sm text-muted-foreground">调拨单不存在或已被删除</p>
        ) : (
          <div className="space-y-4 pb-6">
            <InfoGrid
              cols={2}
              items={[
                { label: "单号", value: <span className="tnum font-medium">{detail.transfer_no}</span> },
                {
                  label: "状态",
                  value: (
                    <ToneBadge tone={detail.status === "done" ? "success" : "warning"}>
                      {STOCK_TRANSFER_STATUS[detail.status]?.label ?? detail.status}
                    </ToneBadge>
                  ),
                },
                { label: "调出仓房", value: detail.from_warehouse_name },
                { label: "调入仓房", value: detail.to_warehouse_name },
                { label: "商品", value: detail.variety_name },
                { label: "重量", value: tonPrecise(detail.weight_01kg) },
                { label: "业务日期", value: detail.business_date },
                { label: "经办人", value: detail.operator_name },
                { label: "确认时间", value: dateTime(detail.operated_at) },
                { label: "备注", value: orDash(detail.remark) },
                ...(detail.status === "reversed"
                  ? [
                      { label: "红冲原因", value: orDash(detail.reverse_reason), span: 2 },
                      { label: "红冲人 / 时间", value: `${orDash(detail.reversed_by_name)} · ${detail.reversed_at ? dateTime(detail.reversed_at) : "—"}`, span: 2 },
                    ]
                  : []),
              ]}
            />
            <div>
              <p className="mb-1.5 text-xs font-medium text-muted-foreground">关联流水（确认两条，红冲后共四条）</p>
              <DataTable columns={moveColumns} rows={detail.movements} rowKey={(r) => `${r.kind}-${r.id}`} dense />
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
