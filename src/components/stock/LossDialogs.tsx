/**
 * 损耗管理的三件套（docs/design/briefs/库存调拨-开发设计与验收 §7/§8）：
 *  · LossCreateDialog —— 新建损耗单（两种计算方式 + 同日同量重复提示 §7.2）；
 *  · LossReverseDialog —— 红冲确认（损耗回仓，原因必填，二次确认）；
 *  · LossDetailSheet —— 详情抽屉（计算方式、原始输入、确认前后结存、关联流水）。
 *
 * 与后端 `stock_loss.rs` 同源的硬口径：
 *  1. 损耗量最终由服务端定：`before_after` 只认前后重量、差值现算，界面预览不回填；
 *  2. 库存版本（revision）+ 可用量在确认时复核，库存变了就刷新预览要求重新确认；
 *  3. 全部损耗（=当前可用量）必须勾选二次确认；结存 ≤ 0、停用档案禁止登记；
 *  4. 作业后重量是**本次作业产出**，不是整仓实盘数（§7.1 加粗提醒进界面）；
 *  5. 同日同仓同品种出现相同数量的盘亏/登记出库/损耗 → 列出单号提示核实，
 *     但**允许**确认不同作业后继续（相同重量可能来自不同批次，不作唯一判据）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { STOCK_LOSS_CALC_MODE, STOCK_LOSS_STATUS, STOCK_LOSS_TYPE, type StockLossCalcMode, type StockLossType } from "@/lib/constants";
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
import { tonsTo01kg, tonsTo01kgAllowZero } from "@/components/stock/TransferDialogs";
import type { StockLossDetail, StockLossRow, StockMovementRow, StockSnapshot } from "@/mock/types";

/** 类型 → 默认计算方式（§7.1：烘干/晾晒/筛选默认前后重量，其他默认直接填量）。 */
const DEFAULT_MODE: Record<StockLossType, StockLossCalcMode> = {
  drying: "before_after",
  sunning: "before_after",
  screening: "before_after",
  natural: "direct",
  mold: "direct",
  transport: "direct",
  other: "direct",
};

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/* ============================================================== 新建损耗单 */

export interface LossPreset {
  /** 结存行「损耗」带入并锁定的仓房与品种 */
  warehouse_id: number;
  variety_id: number;
}

export function LossCreateDialog({
  open,
  onOpenChange,
  preset,
  onOpenLedger,
}: DialogProps & { preset?: LossPreset | null; onOpenLedger?: (warehouse_id: number | null, variety_id: number | null) => void }) {
  const { data: warehouses = [] } = useWarehouses();
  const { data: varieties = [] } = useVarieties();
  const queryClient = useQueryClient();

  const [date, setDate] = useState(todayISO());
  const [wh, setWh] = useState<number | null>(null);
  const [variety, setVariety] = useState<number | null>(null);
  const [type, setType] = useState<StockLossType>("drying");
  const [mode, setMode] = useState<StockLossCalcMode>("before_after");
  const [beforeText, setBeforeText] = useState("");
  const [afterText, setAfterText] = useState("");
  const [lossText, setLossText] = useState("");
  const [moBeforeText, setMoBeforeText] = useState("");
  const [moAfterText, setMoAfterText] = useState("");
  const [remark, setRemark] = useState("");
  const [fullAck, setFullAck] = useState(false);
  // 扣减确认绑定的快照身份：库存版本一变，「全部损耗」勾选即失效（§7.1 要求重新确认）
  const [ackKey, setAckKey] = useState<string | null>(null);
  // 相同业务内容复用同一请求标识：失败/响应丢失后原样重试由服务端幂等取回，
  // 不重复扣库存（复查 §2 实测的教训）
  const reqIds = useRef(new Map<string, string>());

  useEffect(() => {
    if (!open) return;
    setDate(todayISO());
    setWh(preset?.warehouse_id ?? null);
    setVariety(preset?.variety_id ?? null);
    setType("drying");
    setMode("before_after");
    setBeforeText("");
    setAfterText("");
    setLossText("");
    setMoBeforeText("");
    setMoAfterText("");
    setRemark("");
    setFullAck(false);
    setAckKey(null);
    reqIds.current = new Map();
  }, [open, preset]);

  // 取数快照：账面 + 版本（与盘点同一条纪律，加载失败禁止制单）
  const snapQ = useQuery({
    queryKey: ["stock-snapshot", wh, variety],
    queryFn: () => api.stockSnapshot(wh!, variety!),
    enabled: open && wh != null && variety != null,
    retry: 0,
  });
  const snap: StockSnapshot | null = snapQ.data ?? null;
  const available = snap?.balance_01kg ?? null;
  const snapKey = wh != null && variety != null && snap != null ? `${wh}|${variety}|${snap.revision}` : null;

  useEffect(() => {
    // 版本变了：预览自动刷新，全部损耗的勾选作废，需要用户对照新账面重新确认
    if (ackKey != null && snapKey != null && ackKey !== snapKey) setFullAck(false);
  }, [snapKey, ackKey]);

  const before = beforeText.trim() === "" ? null : tonsTo01kg(beforeText);
  // 作业后重量允许 0（整炉烧光/全部失水，后端与设计都放行——复查 §6.5 前端误拦）
  const after = afterText.trim() === "" ? null : tonsTo01kgAllowZero(afterText);
  const directLoss = lossText.trim() === "" ? null : tonsTo01kg(lossText);
  const loss = mode === "before_after" ? (before != null && after != null && before > after ? before - after : null) : directLoss;
  const rate = mode === "before_after" && before != null && loss != null ? (loss / before) * 100 : null;
  const moistureAllowed = type === "drying" || type === "sunning";
  const fullLoss = loss != null && available != null && loss === available;
  const textInvalid =
    (mode === "before_after" && ((beforeText.trim() !== "" && before == null) || (afterText.trim() !== "" && after == null))) ||
    (mode === "direct" && lossText.trim() !== "" && directLoss == null);

  // 同日同仓同品种同数量的重复提示（§7.2）：查重交给服务端按量过滤，不再截断在前 200 条；
  // 键带上库存版本——本单提交、红冲或任何同格变化都会换版本，缓存不会让重开弹窗的人
  // 在 20s 内沿用提交前的旧查重结果（复查 §6.1：漏提示＝可能重复扣减）
  const dupQ = useQuery({
    queryKey: ["stock-loss-dup", wh, variety, date, loss, snap?.revision ?? null],
    enabled: open && wh != null && variety != null && loss != null && loss > 0 && snap != null,
    retry: 0,
    queryFn: async () => {
      const [ls, cs, ob] = await Promise.all([
        api.stockLossList({ warehouse_id: wh, variety_id: variety, date_from: date, date_to: date, status: "done", loss_01kg: loss, page_size: 50 }),
        api.stockCountList({ warehouse_id: wh, variety_id: variety, date_from: date, date_to: date, result: "loss", status: "done", diff_abs_01kg: loss, page_size: 50 }),
        api.listOutbound({ warehouse_id: wh, variety_id: variety, kind: "record", status: "done", date_from: date, date_to: date, net_weight_01kg: loss, page_size: 50 }),
      ]);
      const hits: string[] = [];
      for (const r of ls.rows) hits.push(`损耗单 ${r.loss_no}`);
      for (const r of cs.rows) hits.push(`盘点单 ${r.count_no}（盘亏 ${tonPrecise(loss ?? 0, false)} 吨）`);
      for (const r of ob.rows) hits.push(`登记出库 ${r.order_no}`);
      return hits;
    },
  });
  const dupHits = dupQ.data ?? [];
  const dupActive = open && wh != null && variety != null && loss != null && loss > 0 && snap != null;

  // 请求标识按内容取号复用；内容真变了才另生成（§2.2）
  const contentKey = `${date}|${wh}|${variety}|${type}|${mode}|${beforeText}|${afterText}|${lossText}|${moBeforeText}|${moAfterText}|${remark}`;
  const requestId = useMemo(() => {
    if (!open) return "";
    let id = reqIds.current.get(contentKey);
    if (!id) {
      id = crypto.randomUUID();
      reqIds.current.set(contentKey, id);
    }
    return id;
  }, [open, contentKey]);

  const create = useMutation({
    mutationFn: (input: Parameters<typeof api.stockLossCreate>[0]) => api.stockLossCreate(input),
    onSuccess: (detail) => {
      void queryClient.invalidateQueries({ queryKey: ["stock-balance"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-losses"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-counts"] });
      void queryClient.invalidateQueries({ queryKey: ["warehouse-totals"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-snapshot"] });
      // 刚落单的这条必须能被下一次打开的查重看见（复查 §6.1）
      void queryClient.invalidateQueries({ queryKey: ["stock-loss-dup"] });
      toast.success(`损耗已登记，单号 ${detail.loss_no}，扣减后 ${tonPrecise(detail.balance_after_01kg, false)} 吨`);
      onOpenChange(false);
    },
    onError: (e: Error) => {
      // 失败不换请求号；只刷新预览（版本变了会作废「确认全部损耗」勾选）
      toast.error(e.message);
      void snapQ.refetch();
    },
  });

  const activeWarehouses = warehouses.filter((w) => w.is_active === 1);
  const activeVarieties = varieties.filter((v) => v.is_active === 1);
  const moInvalid =
    (moBeforeText.trim() !== "" && (Number.isNaN(Number(moBeforeText)) || Number(moBeforeText) < 0 || Number(moBeforeText) > 100)) ||
    (moAfterText.trim() !== "" && (Number.isNaN(Number(moAfterText)) || Number(moAfterText) < 0 || Number(moAfterText) > 100));
  const modeInvalid =
    mode === "before_after"
      ? before == null || after == null || after >= before
      : loss == null;
  const ready =
    date.trim() !== "" &&
    wh != null &&
    variety != null &&
    snap != null &&
    available != null &&
    available > 0 &&
    !modeInvalid &&
    loss != null &&
    loss > 0 &&
    loss <= available &&
    (!fullLoss || fullAck) &&
    (type !== "other" || remark.trim() !== "") &&
    !moInvalid;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="text-sm">新建损耗单</DialogTitle>
          <DialogDescription className="text-xs">
            登记本站已入账库存实际发生的减少；既不产生销售额与应收款，也不改变采购结算。
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-x-4 gap-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs">业务日期</Label>
            <Input type="date" value={date} max={todayISO()} onChange={(e) => setDate(e.target.value)} className="h-8" />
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
          <div className="space-y-1.5">
            <Label className="text-xs">
              当前库存<span className="ml-2 tnum text-muted-foreground">{available == null ? "—" : tonPrecise(available)}</span>
            </Label>
            <Choose
              aria-label="损耗类型"
              value={type}
              onChange={(v) => {
                const t = v as StockLossType;
                setType(t);
                setMode(DEFAULT_MODE[t]);
                if (t !== "drying" && t !== "sunning") {
                  setMoBeforeText("");
                  setMoAfterText("");
                }
              }}
              options={(Object.keys(STOCK_LOSS_TYPE) as StockLossType[]).map((k) => ({ value: k, label: STOCK_LOSS_TYPE[k].label }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">计算方式</Label>
            <div className="flex gap-1">
              {(Object.keys(STOCK_LOSS_CALC_MODE) as StockLossCalcMode[]).map((k) => (
                <Button
                  key={k}
                  size="sm"
                  variant={mode === k ? "default" : "outline"}
                  className="h-8 text-xs"
                  onClick={() => {
                    setMode(k);
                    // 切换模式清空不适用字段（§7.1）
                    if (k === "direct") {
                      setBeforeText("");
                      setAfterText("");
                    } else {
                      setLossText("");
                    }
                    setFullAck(false);
                  }}
                  title={STOCK_LOSS_CALC_MODE[k].desc}
                >
                  {STOCK_LOSS_CALC_MODE[k].label}
                </Button>
              ))}
            </div>
          </div>
        </div>

        {snapQ.isPending && wh != null && variety != null ? <Skeleton className="h-10 w-full" /> : null}
        {snapQ.isError && wh != null && variety != null ? (
          <div className="flex items-center justify-between rounded-md border border-destructive/40 px-3 py-2">
            <p className="text-xs text-destructive">库存读取失败，禁止确认</p>
            <Button size="sm" variant="ghost" onClick={() => void snapQ.refetch()}>
              重试
            </Button>
          </div>
        ) : null}
        {available != null && available <= 0 ? (
          <p className="text-xs text-destructive">结存为零或负数不能报损；请先核实账面（零库存允许盘点，禁止报损）。</p>
        ) : null}

        {mode === "before_after" ? (
          <div className="grid grid-cols-2 gap-x-4 gap-y-3">
            <div className="space-y-1.5">
              <Label className="text-xs">作业前重量</Label>
              <div className="flex items-center gap-2">
                <Input inputMode="decimal" placeholder="如 40.000" value={beforeText} onChange={(e) => setBeforeText(e.target.value)} className={cn("h-8 tnum", beforeText.trim() !== "" && before == null && "border-destructive")} aria-label="作业前重量（吨）" />
                <span className="text-xs text-muted-foreground">吨</span>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">作业后重量</Label>
              <div className="flex items-center gap-2">
                <Input inputMode="decimal" placeholder="如 38.000" value={afterText} onChange={(e) => setAfterText(e.target.value)} className={cn("h-8 tnum", afterText.trim() !== "" && after == null && "border-destructive")} aria-label="作业后重量（吨）" />
                <span className="text-xs text-muted-foreground">吨</span>
              </div>
            </div>
            {moistureAllowed ? (
              <>
                <div className="space-y-1.5">
                  <Label className="text-xs">前水分（选填）</Label>
                  <div className="flex items-center gap-2">
                    <Input inputMode="decimal" placeholder="%" value={moBeforeText} onChange={(e) => setMoBeforeText(e.target.value)} className={cn("h-8 tnum", moInvalid && "border-destructive")} aria-label="作业前水分（%）" />
                    <span className="text-xs text-muted-foreground">%</span>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs">后水分（选填）</Label>
                  <div className="flex items-center gap-2">
                    <Input inputMode="decimal" placeholder="%" value={moAfterText} onChange={(e) => setMoAfterText(e.target.value)} className={cn("h-8 tnum", moInvalid && "border-destructive")} aria-label="作业后水分（%）" />
                    <span className="text-xs text-muted-foreground">%</span>
                  </div>
                </div>
              </>
            ) : null}
          </div>
        ) : (
          <div className="space-y-1.5">
            <Label className="text-xs">损耗重量</Label>
            <div className="flex items-center gap-2">
              <Input inputMode="decimal" placeholder="已知损耗多少直接填多少" value={lossText} onChange={(e) => setLossText(e.target.value)} className={cn("h-8 tnum", lossText.trim() !== "" && directLoss == null && "border-destructive")} aria-label="损耗重量（吨）" />
              <span className="text-xs text-muted-foreground">吨</span>
            </div>
          </div>
        )}
        {moistureAllowed && (mode === "before_after" || snap != null) ? null : null}
        {textInvalid ? <p className="text-xs text-destructive">重量最多 4 位小数，超精度请改填（禁止取整）</p> : null}
        {mode === "before_after" && after != null && before != null && after >= before ? (
          <p className="text-xs text-destructive">作业后重量必须小于作业前重量——没有减少就没有损耗，请先核查是否填反</p>
        ) : null}
        {mode === "before_after" && before != null && available != null && before > available ? (
          <p className="text-xs text-destructive">
            作业前重量超过当前库存 {tonPrecise(available, false)} 吨——作业后重量是本次作业产出（如 38 吨），不是整仓实盘数；整仓还剩多少请用「库存盘点」
          </p>
        ) : null}
        {loss != null && available != null && loss > available ? (
          <p className="text-xs text-destructive">损耗超过当前可用库存 {tonPrecise(available, false)} 吨</p>
        ) : null}
        {dupActive && dupHits.length > 0 ? (
          <p className="rounded-md border border-amber-300/60 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            同日同仓同品种已有相同数量的记录：{dupHits.join("、")}。请核实是否为同一次作业——确属不同作业可继续提交（相同重量可能来自不同批次）。
          </p>
        ) : null}
        {/* 查重没有结果时不许静默放行：进行中要说明，查询失败要显式提醒人工核实（复查 §6.1） */}
        {dupActive && dupQ.isPending ? (
          <p className="text-xs text-muted-foreground">正在核对同日同仓同品种的相同数量记录…</p>
        ) : null}
        {dupActive && dupQ.isError ? (
          <div className="flex items-center justify-between rounded-md border border-destructive/40 px-3 py-2">
            <p className="text-xs text-destructive">重复校验查询失败，请先人工核对下方近期流水再提交</p>
            <Button size="sm" variant="ghost" onClick={() => void dupQ.refetch()}>
              重试
            </Button>
          </div>
        ) : null}
        {/* 同仓同品种近期流水入口（§7.2）：先看清楚这本账最近怎么动的，再决定扣不扣 */}
        {onOpenLedger && wh != null && variety != null ? (
          <button type="button" className="self-start text-xs underline-offset-2 hover:underline text-muted-foreground" onClick={() => onOpenLedger(wh, variety)}>
            查看该仓该品种近期流水 ▸
          </button>
        ) : null}

        {/* 扣减后预览（§7.1 草图）：损耗量/损耗率/扣减后库存；缺值「—」 */}
        {snap != null ? (
          <div className="rounded-md border px-3 py-2">
            <table className="w-full text-xs">
              <tbody className="tnum">
                <tr>
                  <td className="py-0.5 text-muted-foreground">损耗重量</td>
                  <td className="py-0.5 text-right">{loss == null ? "—" : tonPrecise(loss)}</td>
                  <td className="py-0.5 pl-4 text-muted-foreground">损耗率</td>
                  <td className="py-0.5 text-right">{rate == null ? "—" : `${rate.toFixed(2)} %`}</td>
                </tr>
                <tr>
                  <td className="py-0.5 text-muted-foreground">扣减后库存</td>
                  <td className={cn("py-0.5 text-right", fullLoss && "text-destructive font-medium")}>{loss != null && available != null ? tonPrecise(available - loss) : "—"}</td>
                  <td className="py-0.5 pl-4 text-muted-foreground">待入账（不扣）</td>
                  <td className="py-0.5 text-right">{snap.pending_in_01kg > 0 ? tonPrecise(snap.pending_in_01kg) : "—"}</td>
                </tr>
              </tbody>
            </table>
          </div>
        ) : null}

        {fullLoss ? (
          <label className="flex items-center gap-2 rounded-md border border-destructive/40 px-3 py-2 text-xs">
            <Checkbox checked={fullAck} onCheckedChange={(v) => { setFullAck(v === true); setAckKey(snapKey); }} aria-label="确认全部损耗" />
            <span>本次将扣光该仓该品种全部库存（{available != null ? tonPrecise(available) : "—"}），请勾选「确认全部损耗」</span>
          </label>
        ) : null}

        <div className="space-y-1.5">
          <Label className="text-xs">
            备注{type === "other" ? <span className="text-destructive">（「其他」必填说明）</span> : null}
          </Label>
          <Input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder={type === "other" ? "这次损耗到底是什么" : "可记录批次、作业依据"} className="h-8" />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            disabled={!ready || create.isPending || snap == null}
            onClick={() => {
              if (wh == null || variety == null || loss == null || snap == null) return;
              create.mutate({
                request_id: requestId,
                business_date: date,
                warehouse_id: wh,
                variety_id: variety,
                revision: snap.revision,
                loss_type: type,
                calc_mode: mode,
                before_weight_01kg: mode === "before_after" ? before : null,
                after_weight_01kg: mode === "before_after" ? after : null,
                loss_01kg: mode === "direct" ? loss : null,
                moisture_before: moistureAllowed && moBeforeText.trim() !== "" ? Number(moBeforeText) : null,
                moisture_after: moistureAllowed && moAfterText.trim() !== "" ? Number(moAfterText) : null,
                remark: remark.trim() || null,
                confirm_full: fullLoss,
              });
            }}
          >
            {create.isPending ? "确认中…" : "确认损耗"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================ 红冲确认 */

export function LossReverseDialog({ open, onOpenChange, loss }: DialogProps & { loss: StockLossRow | null }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (open) setReason("");
  }, [open]);

  const snapQ = useQuery({
    queryKey: ["stock-snapshot", loss?.warehouse_id ?? null, loss?.variety_id ?? null],
    queryFn: () => api.stockSnapshot(loss!.warehouse_id, loss!.variety_id),
    enabled: open && loss != null,
  });
  const current = snapQ.data?.balance_01kg ?? null;

  // 请求标识只随内容（原因）走：失败/响应丢失后同号重试，服务端幂等取回原结果；
  // 换原因重试由服务端按「原因与已落账不一致」拒绝（复查 §2/§5）
  const requestId = useMemo(() => {
    if (!open || loss == null) return "";
    void reason;
    return crypto.randomUUID();
  }, [open, loss, reason]);

  const reverse = useMutation({
    mutationFn: () => api.stockLossReverse({ loss_id: loss!.id, request_id: requestId, reason: reason.trim() }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["stock-balance"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-losses"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-counts"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-loss"] });
      void queryClient.invalidateQueries({ queryKey: ["warehouse-totals"] });
      void queryClient.invalidateQueries({ queryKey: ["stock-snapshot"] });
      // 红冲后不得再拿失效单提示重复（复查 §6.1 验收口径）
      void queryClient.invalidateQueries({ queryKey: ["stock-loss-dup"] });
      toast.success(`已红冲 ${loss?.loss_no ?? ""}，损耗已回仓`);
      onOpenChange(false);
    },
    onError: (e: Error) => {
      toast.error(e.message);
      void snapQ.refetch();
    },
  });

  if (loss == null) return null;
  const after = current == null ? null : current + loss.loss_01kg;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[520px]">
        <DialogHeader>
          <DialogTitle className="text-sm">红冲损耗单 {loss.loss_no}</DialogTitle>
          <DialogDescription className="text-xs">原单转为已红冲，按原损耗量补一条入仓流水；若之后已有有效盘点，需先撤最近那张。</DialogDescription>
        </DialogHeader>

        <InfoGrid
          cols={2}
          items={[
            { label: "仓房 · 品种", value: `${loss.warehouse_name} · ${loss.variety_name}`, span: 2 },
            { label: "类型", value: STOCK_LOSS_TYPE[loss.loss_type]?.label ?? loss.loss_type },
            { label: "损耗量", value: tonPrecise(loss.loss_01kg) },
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
              <td className="py-1">{loss.warehouse_name} · {loss.variety_name}</td>
              <td className="py-1 text-right">{current == null ? "—" : tonPrecise(current)}</td>
              <td className="py-1 text-right">{after == null ? "—" : tonPrecise(after)}</td>
            </tr>
          </tbody>
        </table>

        <div className="space-y-1.5">
          <Label className="text-xs">
            红冲原因<span className="text-destructive">（必填）</span>
          </Label>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例如：复秤发现扣重有误，需回仓后重新登记" rows={2} />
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

export function LossDetailSheet({
  lossId,
  open,
  onOpenChange,
  onReverse,
}: DialogProps & { lossId: number | null; onReverse?: (row: StockLossRow) => void }) {
  const q = useQuery({
    queryKey: ["stock-loss", lossId],
    queryFn: () => api.stockLossGet(lossId!),
    enabled: open && lossId != null,
  });
  const detail: StockLossDetail | null = q.data ?? null;

  const moveColumns = useMemo<Column<StockMovementRow>[]>(
    () => [
      {
        key: "dir",
        header: "界面方向",
        cell: (r) => (
          <span className={cn("font-medium", r.kind === "in" ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400")}>
            {r.kind === "out" ? "损耗出仓" : "损耗回仓"}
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

  const rate =
    detail?.calc_mode === "before_after" && detail.before_weight_01kg
      ? `${((detail.loss_01kg / detail.before_weight_01kg) * 100).toFixed(2)} %`
      : "—";

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-[560px] overflow-y-auto sm:max-w-[560px]">
        <SheetHeader>
          <SheetTitle className="text-sm">损耗单详情</SheetTitle>
        </SheetHeader>
        {q.isPending ? (
          <Skeleton className="h-40 w-full" />
        ) : detail == null ? (
          <p className="py-8 text-center text-sm text-muted-foreground">损耗单不存在或已被删除</p>
        ) : (
          <div className="space-y-4 pb-6">
            <InfoGrid
              cols={2}
              items={[
                { label: "单号", value: <span className="tnum font-medium">{detail.loss_no}</span> },
                {
                  label: "状态",
                  value: (
                    <ToneBadge tone={detail.status === "done" ? "success" : "warning"}>
                      {STOCK_LOSS_STATUS[detail.status]?.label ?? detail.status}
                    </ToneBadge>
                  ),
                },
                { label: "仓房", value: detail.warehouse_name },
                { label: "品种", value: detail.variety_name },
                { label: "类型", value: STOCK_LOSS_TYPE[detail.loss_type]?.label ?? detail.loss_type },
                { label: "计算方式", value: STOCK_LOSS_CALC_MODE[detail.calc_mode]?.label ?? detail.calc_mode },
                { label: "作业前重量", value: detail.before_weight_01kg == null ? "—" : tonPrecise(detail.before_weight_01kg) },
                { label: "作业后重量", value: detail.after_weight_01kg == null ? "—" : tonPrecise(detail.after_weight_01kg) },
                { label: "损耗重量", value: tonPrecise(detail.loss_01kg) },
                { label: "损耗率", value: rate },
                { label: "前水分", value: detail.moisture_before == null ? "—" : `${detail.moisture_before.toFixed(2)} %` },
                { label: "后水分", value: detail.moisture_after == null ? "—" : `${detail.moisture_after.toFixed(2)} %` },
                { label: "业务日期", value: detail.business_date },
                { label: "经办人", value: detail.operator_name },
                { label: "确认前结存", value: tonPrecise(detail.balance_before_01kg) },
                { label: "确认后结存", value: tonPrecise(detail.balance_after_01kg) },
                { label: "确认时间", value: dateTime(detail.operated_at) },
                { label: "备注", value: orDash(detail.remark), span: 2 },
                ...(detail.status === "reversed"
                  ? [
                      { label: "红冲原因", value: orDash(detail.reverse_reason), span: 2 },
                      { label: "红冲人 / 时间", value: `${orDash(detail.reversed_by_name)} · ${detail.reversed_at ? dateTime(detail.reversed_at) : "—"}`, span: 2 },
                    ]
                  : []),
              ]}
            />
            <div>
              <p className="mb-1.5 text-xs font-medium text-muted-foreground">关联流水（确认一条出仓，红冲再补一条回仓）</p>
              <DataTable columns={moveColumns} rows={detail.movements} rowKey={(r) => `${r.kind}-${r.id}`} dense />
            </div>
            {/* 详情里也能发起红冲（§8.1）：走同一个红冲确认弹窗 */}
            {detail.status === "done" && onReverse && can("stock.loss.reverse") ? (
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
