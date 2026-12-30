/**
 * 库存盘点的三件套（docs/design/briefs/库存调拨-开发设计与验收 §6/§8）：
 *  · CountCreateDialog —— 新建盘点单（页头/「更多」空白开、结存行「盘点」带入并锁定）；
 *  · CountReverseDialog —— 红冲确认（摊开原单与本次冲回方向，原因必填，二次确认）；
 *  · CountDetailSheet —— 详情抽屉（盘点记录行与库存流水的盘点单号共用同一份）。
 *
 * 与后端 `stock_count.rs` 同源的硬口径：
 *  1. **取数快照即版本**：弹窗打开后按 仓房 × 品种 读 `stock_snapshot`（账面、待入账、
 *     revision）。加载失败禁止确认并提供重试；确认时服务端重算版本，旧弹窗拿旧账面
 *     提交会被拦下，必须重新核对、重新填写实盘（不得用新账面套用旧实盘数）。
 *  2. **零与空分开**：实盘留空不能当 0；填 0 要额外勾选确认「该仓此品种无库存」。
 *  3. **待入账排除**：有待入账量时必须勾选「实盘已排除待入账粮食」才允许确认（§6.1）。
 *  4. 账面为负＝异常账：界面醒目提示，服务端只放站长级权限并强制核查说明（§6.2/P04）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { STOCK_COUNT_RESULT, STOCK_COUNT_STATUS } from "@/lib/constants";
import { dateTime, orDash, tonPrecise, todayISO } from "@/lib/format";
import { useVarieties, useWarehouses } from "@/hooks/useLookups";
import { can } from "@/store/session";
import { ALL, Choose } from "@/components/business/Choose";
import { InfoGrid } from "@/components/business/layout";
import { ToneBadge } from "@/components/business/badges";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { DataTable, type Column } from "@/components/ui/data-table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "cn";
import { tonsTo01kgAllowZero } from "@/components/stock/TransferDialogs";
import type { StockCountDetail, StockCountRow, StockMovementRow, StockSnapshot } from "@/mock/types";
import type { StockCountResult } from "@/lib/constants";

/** 结果口径与后端 `result` 筛选一致：按差异符号。 */
export function countResultOf(diff: number): StockCountResult {
  return diff > 0 ? "gain" : diff < 0 ? "loss" : "flat";
}

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/* ============================================================== 新建盘点单 */

export interface CountPreset {
  /** 结存行「盘点」带入并锁定的仓房与品种 */
  warehouse_id: number;
  variety_id: number;
}

export function CountCreateDialog({ open, onOpenChange, preset }: DialogProps & { preset?: CountPreset | null }) {
  const { data: warehouses = [] } = useWarehouses();
  const { data: varieties = [] } = useVarieties();
  const queryClient = useQueryClient();

  const [wh, setWh] = useState<number | null>(null);
  const [variety, setVariety] = useState<number | null>(null);
  const [countedText, setCountedText] = useState("");
  const [reason, setReason] = useState("");
  const [remark, setRemark] = useState("");
  const [pendingExcluded, setPendingExcluded] = useState(false);
  const [zeroAck, setZeroAck] = useState(false);
  // 实盘录入时绑定的快照身份（仓|品种|版本）。库存一变，旧实盘立即失效（§6.1 确认行、
  // 复查 §3）——绝不允许拿旧 98 吨配新 80 吨账面自动提交
  const [entryKey, setEntryKey] = useState<string | null>(null);
  const [staleCleared, setStaleCleared] = useState(false);
  // 相同业务内容复用同一请求标识：失败/响应丢失后原样重试，服务端幂等取回原单；
  // 清空重录同一数字也算同内容（复查 §2：换号重试会重复建单）
  const reqIds = useRef(new Map<string, string>());

  // 打开即重置：页头入口空白开；结存行入口带入并锁定仓房与品种
  useEffect(() => {
    if (!open) return;
    setWh(preset?.warehouse_id ?? null);
    setVariety(preset?.variety_id ?? null);
    setCountedText("");
    setReason("");
    setRemark("");
    setPendingExcluded(false);
    setZeroAck(false);
    setEntryKey(null);
    setStaleCleared(false);
    reqIds.current = new Map();
  }, [open, preset]);

  // 取数快照（账面/待入账/版本）：加载失败禁止制单（§6.1「读取账面」行）
  const snapQ = useQuery({
    queryKey: ["stock-snapshot", wh, variety],
    queryFn: () => api.stockSnapshot(wh!, variety!),
    enabled: open && wh != null && variety != null,
    retry: 0,
  });
  const snap: StockSnapshot | null = snapQ.data ?? null;

  const counted = countedText.trim() === "" ? null : tonsTo01kgAllowZero(countedText);
  const countedInvalid = countedText.trim() !== "" && counted == null;
  const book = snap?.balance_01kg ?? null;
  const pending = snap?.pending_in_01kg ?? 0;
  const diff = counted != null && book != null ? counted - book : null;
  const snapKey = wh != null && variety != null && snap != null ? `${wh}|${variety}|${snap.revision}` : null;

  useEffect(() => {
    if (entryKey != null && snapKey != null && entryKey !== snapKey) {
      setCountedText("");
      setZeroAck(false);
      setPendingExcluded(false);
      setEntryKey(null);
      setStaleCleared(true);
    }
  }, [snapKey, entryKey]);

  // 请求标识：按内容取号复用；内容真变了才另生成（§2.2「修改内容后另生成」）
  const contentKey = `${wh}|${variety}|${countedText}|${reason}|${remark}|${pendingExcluded}`;
  const requestId = useMemo(() => {
    if (!open || countedText.trim() === "") return "";
    let id = reqIds.current.get(contentKey);
    if (!id) {
      id = crypto.randomUUID();
      reqIds.current.set(contentKey, id);
    }
    return id;
  }, [open, contentKey, countedText]);

  const create = useMutation({
    mutationFn: (input: Parameters<typeof api.stockCountCreate>[0]) => api.stockCountCreate(input),
    onSuccess: (detail) => {
      void queryClient.invalidateQueries({ queryKey: ["stock-balance"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-counts"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-losses"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-transfer"] });
      void queryClient.invalidateQueries({ queryKey: ["warehouse-totals"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-snapshot"] });
      // 新盘亏单要立刻能被损耗弹窗的同日同量查重看见（复查 §6.1）
      void queryClient.invalidateQueries({ queryKey: ["stock-loss-dup"] });
      toast.success(
        detail.diff_01kg === 0
          ? `盘点完成（账实相符），单号 ${detail.count_no}`
          : `盘点完成（${detail.diff_01kg > 0 ? "盘盈" : "盘亏"} ${tonPrecise(Math.abs(detail.diff_01kg), false)} 吨），单号 ${detail.count_no}`,
      );
      onOpenChange(false);
    },
    onError: (e: Error) => {
      // 失败不换请求号；只刷新快照。若版本真的变了，上面的绑定逻辑会清掉旧实盘
      toast.error(e.message);
      void snapQ.refetch();
    },
  });

  const activeWarehouses = warehouses.filter((w) => w.is_active === 1);
  const activeVarieties = varieties.filter((v) => v.is_active === 1);
  const needReason = diff != null && diff !== 0;
  const negativeBook = book != null && book < 0;
  const ready =
    wh != null &&
    variety != null &&
    snap != null &&
    snapKey != null &&
    entryKey != null &&
    entryKey === snapKey &&
    requestId !== "" &&
    counted != null &&
    !countedInvalid &&
    (!needReason || reason.trim() !== "") &&
    (pending <= 0 || pendingExcluded) &&
    (counted !== 0 || zeroAck);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="text-sm">新建盘点单</DialogTitle>
          <DialogDescription className="text-xs">
            填该仓该品种的实盘总量，系统只按差额调账；账平也留单。盘点日期为系统当天，不能回填。
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-x-4 gap-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs">盘点日期</Label>
            <Input value={`${todayISO()}（系统记录）`} readOnly disabled className="h-8" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">经办人</Label>
            <Input value="当前登录人员" readOnly disabled className="h-8" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">仓房</Label>
            {preset ? (
              <Input value={`${activeWarehouses.find((w) => w.id === preset.warehouse_id)?.name ?? ""}（带入锁定）`} readOnly disabled className="h-8" />
            ) : (
              <Choose
                aria-label="仓房"
                value={wh == null ? ALL : String(wh)}
                onChange={(v) => setWh(v === ALL ? null : Number(v))}
                options={[{ value: ALL, label: "请选择" }, ...activeWarehouses.map((w) => ({ value: String(w.id), label: `${w.code} ${w.name}` }))]}
              />
            )}
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">品种</Label>
            {preset ? (
              <Input value={`${activeVarieties.find((v) => v.id === preset.variety_id)?.name ?? ""}（带入锁定）`} readOnly disabled className="h-8" />
            ) : (
              <Choose
                aria-label="品种"
                value={variety == null ? ALL : String(variety)}
                onChange={(v) => setVariety(v === ALL ? null : Number(v))}
                options={[{ value: ALL, label: "请选择" }, ...activeVarieties.map((v) => ({ value: String(v.id), label: v.name }))]}
              />
            )}
          </div>
        </div>

        {/* 账面/待入账取快照：加载失败禁止制单，查询失败绝不当成零（§2.2 同一取舍） */}
        {wh != null && variety != null ? (
          snapQ.isPending ? (
            <Skeleton className="h-10 w-full" />
          ) : snapQ.isError || snap == null ? (
            <div className="flex items-center justify-between rounded-md border border-destructive/40 px-3 py-2">
              <p className="text-xs text-destructive">账面读取失败，禁止制单</p>
              <Button size="sm" variant="ghost" onClick={() => void snapQ.refetch()}>
                重试
              </Button>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-x-4 gap-y-3">
              <div className="space-y-1.5">
                <Label className="text-xs">
                  账面库存<span className="ml-2 tnum text-muted-foreground">{tonPrecise(snap.balance_01kg)}</span>
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    inputMode="decimal"
                    placeholder="实盘重量"
                    value={countedText}
                    onChange={(e) => {
                      setCountedText(e.target.value);
                      setEntryKey(snapKey);
                      setStaleCleared(false);
                    }}
                    className={cn("h-8 tnum", countedInvalid && "border-destructive")}
                    aria-label="实盘重量（吨）"
                  />
                  <span className="text-xs text-muted-foreground">吨</span>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs">
                  待入账<span className="ml-2 tnum text-amber-700 dark:text-amber-400">{snap.pending_in_01kg > 0 ? tonPrecise(snap.pending_in_01kg) : "—"}</span>
                </Label>
                <p className="text-xs text-muted-foreground">待入账不计入账面；仓里已卸未结算的部分</p>
              </div>
            </div>
          )
        ) : null}

        {staleCleared ? (
          <p className="text-xs text-destructive">
            库存或所选仓房/品种在取数后发生变化，旧的实盘重量与确认勾选已清除——请对照最新账面重新核实、重新填写实盘（不得用新账面套用旧实盘数）。
          </p>
        ) : null}
        {countedInvalid ? <p className="text-xs text-destructive">重量最多 4 位小数，超精度请改填（禁止取整）</p> : null}
        {pending > 0 ? (
          <label className="flex items-start gap-2 rounded-md border border-amber-300/60 bg-amber-500/5 px-3 py-2 text-xs">
            <Checkbox checked={pendingExcluded} onCheckedChange={(v) => setPendingExcluded(v === true)} aria-label="实盘已排除待入账粮食" />
            <span>
              实盘重量请排除待入账粮食（无法分开称量时，先完成入账再重新盘点）。
              <span className="ml-1 text-destructive">已排除，可确认</span>
            </span>
          </label>
        ) : null}
        {counted === 0 ? (
          <label className="flex items-center gap-2 rounded-md border px-3 py-2 text-xs">
            <Checkbox checked={zeroAck} onCheckedChange={(v) => setZeroAck(v === true)} aria-label="已确认该仓此品种无库存" />
            <span>实盘为 0：请勾选确认「已确认该仓此品种无库存」</span>
          </label>
        ) : null}
        {negativeBook ? (
          <p className="text-xs text-destructive">
            账面为负（{tonPrecise(book ?? 0)}）：请先核查漏单、错仓或超库存出库；负账面调整仅站长可确认，且必须填写核查说明。
          </p>
        ) : null}

        {/* 盘点结果预览（§6.1 草图）：差异 + 盘后库存；缺值显示「—」 */}
        {snap != null && counted != null ? (
          <div className="rounded-md border px-3 py-2">
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">盘点结果</p>
            <table className="w-full text-xs">
              <tbody className="tnum">
                <tr>
                  <td className="py-0.5">账面 → 实盘</td>
                  <td className="py-0.5 text-right">{tonPrecise(snap.balance_01kg)} → {tonPrecise(counted)}</td>
                </tr>
                <tr>
                  <td className="py-0.5">差异</td>
                  <td className="py-0.5 text-right">
                    {diff != null && diff > 0 ? <span className="text-emerald-700 dark:text-emerald-400">盘盈 {tonPrecise(diff)}</span> : null}
                    {diff != null && diff < 0 ? <span className="text-destructive">盘亏 {tonPrecise(-diff)}</span> : null}
                    {diff === 0 ? <span className="text-muted-foreground">账实相符</span> : null}
                  </td>
                </tr>
                <tr>
                  <td className="py-0.5">盘后库存</td>
                  <td className="py-0.5 text-right">{tonPrecise(counted)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <Label className="text-xs">
            差异原因{needReason || negativeBook ? <span className="text-destructive">（必填）</span> : <span className="text-muted-foreground">（账平可不填）</span>}
          </Label>
          <Input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={negativeBook ? "核查说明：这格负数是怎么核实出来的" : "例如：复秤确认，原入仓称量有偏差"}
            className="h-8"
          />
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
            disabled={!ready || create.isPending || snap == null}
            onClick={() => {
              if (wh == null || variety == null || counted == null || snap == null) return;
              create.mutate({
                request_id: requestId,
                warehouse_id: wh,
                variety_id: variety,
                revision: snap.revision,
                counted_01kg: counted,
                diff_reason: reason.trim() || null,
                remark: remark.trim() || null,
                pending_excluded: pendingExcluded,
              });
            }}
          >
            {create.isPending ? "确认中…" : "确认盘点"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================ 红冲确认 */

export function CountReverseDialog({ open, onOpenChange, count }: DialogProps & { count: StockCountRow | null }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (open) setReason("");
  }, [open]);

  // 本格当前结存（红冲后预计按它讲；不回写过去的账面快照，§8.1）
  const snapQ = useQuery({
    queryKey: ["stock-snapshot", count?.warehouse_id ?? null, count?.variety_id ?? null],
    queryFn: () => api.stockSnapshot(count!.warehouse_id, count!.variety_id),
    enabled: open && count != null,
  });
  const current = snapQ.data?.balance_01kg ?? null;

  // 请求标识只随原因走：失败/响应丢失后同号重试取回原结果；换原因重试服务端拒绝（复查 §2/§5）
  const requestId = useMemo(() => {
    if (!open || count == null) return "";
    void reason;
    return crypto.randomUUID();
  }, [open, count, reason]);

  const reverse = useMutation({
    mutationFn: () => api.stockCountReverse({ count_id: count!.id, request_id: requestId, reason: reason.trim() }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["stock-balance"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-counts"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-losses"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-count"] });
      void queryClient.invalidateQueries({ queryKey: ["warehouse-totals"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-snapshot"] });
      // 已红冲盘点不得再出现在损耗查重提示里（复查 §6.1）
      void queryClient.invalidateQueries({ queryKey: ["stock-loss-dup"] });
      toast.success(`已红冲 ${count?.count_no ?? ""}，差额已按原单冲回`);
      onOpenChange(false);
    },
    onError: (e: Error) => {
      toast.error(e.message);
      void snapQ.refetch();
    },
  });

  if (count == null) return null;
  const after = current == null || count.diff_01kg === 0 ? current : current - count.diff_01kg;
  const resultMeta = STOCK_COUNT_RESULT[countResultOf(count.diff_01kg)];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[520px]">
        <DialogHeader>
          <DialogTitle className="text-sm">红冲盘点单 {count.count_no}</DialogTitle>
          <DialogDescription className="text-xs">
            原单转为已红冲；有差额的单反向补一条流水，账平单只留状态与审计。不回写历史快照。
          </DialogDescription>
        </DialogHeader>

        <InfoGrid
          cols={2}
          items={[
            { label: "原单", value: `${count.count_no}（${resultMeta.label}）` },
            { label: "仓房 · 品种", value: `${count.warehouse_name} · ${count.variety_name}` },
            { label: "当时账面", value: tonPrecise(count.book_01kg) },
            { label: "实盘", value: tonPrecise(count.counted_01kg) },
            {
              label: "反向动作",
              value:
                count.diff_01kg > 0
                  ? `出仓冲回盘盈 ${tonPrecise(count.diff_01kg)}`
                  : count.diff_01kg < 0
                    ? `入仓冲回盘亏 ${tonPrecise(-count.diff_01kg)}`
                    : "无流水（账平单）",
              span: 2,
            },
          ]}
        />

        <table className="w-full rounded-md border px-3 py-2 text-xs">
          <thead>
            <tr className="text-muted-foreground">
              <th className="py-1 text-left font-normal">仓房 · 品种</th>
              <th className="py-1 text-right font-normal">当前结存</th>
              <th className="py-1 text-right font-normal">红冲后预计</th>
            </tr>
          </thead>
          <tbody className="tnum">
            <tr>
              <td className="py-1">{count.warehouse_name} · {count.variety_name}</td>
              <td className="py-1 text-right">{current == null ? "—" : tonPrecise(current)}</td>
              <td className="py-1 text-right">{after == null ? "—" : tonPrecise(after)}</td>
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
            placeholder="例如：盘点当日还有未入账磅单，实盘口径有误"
            rows={2}
          />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消（不改账）
          </Button>
          <Button variant="destructive" disabled={reason.trim() === "" || reverse.isPending} onClick={() => reverse.mutate()}>
            {reverse.isPending ? "红冲中…" : "确认红冲"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================ 详情抽屉 */

export function CountDetailSheet({
  countId,
  open,
  onOpenChange,
  onReverse,
}: DialogProps & { countId: number | null; onReverse?: (row: StockCountRow) => void }) {
  const q = useQuery({
    queryKey: ["stock-count", countId],
    queryFn: () => api.stockCountGet(countId!),
    enabled: open && countId != null,
  });
  const detail: StockCountDetail | null = q.data ?? null;

  const moveColumns = useMemo<Column<StockMovementRow>[]>(
    () => [
      {
        key: "dir",
        header: "界面方向",
        cell: (r) => (
          <span className={cn("font-medium", r.kind === "in" ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400")}>
            {r.count_no && r.remark?.includes("盘盈") ? "盘盈" : r.count_no && r.remark?.includes("盘亏") ? "盘亏" : r.kind === "in" ? "入仓" : "出仓"}
            {r.reversal_of_id != null ? <span className="ml-1 text-[10px] font-normal text-muted-foreground">（红冲）</span> : null}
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
          <SheetTitle className="text-sm">盘点单详情</SheetTitle>
        </SheetHeader>
        {q.isPending ? (
          <Skeleton className="h-40 w-full" />
        ) : detail == null ? (
          <p className="py-8 text-center text-sm text-muted-foreground">盘点单不存在或已被删除</p>
        ) : (
          <div className="space-y-4 pb-6">
            <InfoGrid
              cols={2}
              items={[
                { label: "单号", value: <span className="tnum font-medium">{detail.count_no}</span> },
                {
                  label: "状态",
                  value: (
                    <ToneBadge tone={detail.status === "done" ? "success" : "warning"}>
                      {STOCK_COUNT_STATUS[detail.status]?.label ?? detail.status}
                    </ToneBadge>
                  ),
                },
                { label: "仓房", value: detail.warehouse_name },
                { label: "品种", value: detail.variety_name },
                { label: "账面（确认时）", value: tonPrecise(detail.book_01kg) },
                { label: "待入账（确认时）", value: detail.pending_in_01kg > 0 ? `${tonPrecise(detail.pending_in_01kg)}${detail.pending_excluded ? " · 已排除" : ""}` : "—" },
                { label: "实盘", value: tonPrecise(detail.counted_01kg) },
                {
                  label: "结果",
                  value: (
                    <ToneBadge tone={STOCK_COUNT_RESULT[countResultOf(detail.diff_01kg)].tone}>
                      {detail.diff_01kg === 0
                        ? "账实相符"
                        : `${STOCK_COUNT_RESULT[countResultOf(detail.diff_01kg)].label} ${tonPrecise(Math.abs(detail.diff_01kg))}`}
                    </ToneBadge>
                  ),
                },
                { label: "盘点日期", value: detail.business_date },
                { label: "经办人", value: detail.operator_name },
                { label: "确认时间", value: dateTime(detail.operated_at) },
                { label: "差异原因", value: orDash(detail.diff_reason) },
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
              <p className="mb-1.5 text-xs font-medium text-muted-foreground">
                关联流水（{detail.diff_01kg === 0 ? "账平无流水，仅留单" : "确认一条，红冲后再补一条"}）
              </p>
              {detail.movements.length === 0 ? (
                <p className="rounded-md border px-3 py-2 text-xs text-muted-foreground">这张盘点没有产生库存流水</p>
              ) : (
                <DataTable columns={moveColumns} rows={detail.movements} rowKey={(r) => `${r.kind}-${r.id}`} dense />
              )}
            </div>
            {/* 详情里也能发起红冲（§8.1）：走同一个红冲确认弹窗，原因必填、二次确认 */}
            {detail.status === "done" && onReverse && can("stock.count.reverse") ? (
              <Button variant="destructive" size="sm" onClick={() => onReverse(detail)}>
                红冲本单
              </Button>
            ) : null}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
