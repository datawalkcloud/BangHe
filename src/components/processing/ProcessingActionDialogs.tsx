/**
 * 加工单的操作弹窗三件套（完工过账 / 作废 / 红冲）。
 *
 * 与 `processing.rs` 同源的两条硬口径直接摊在界面上：
 *  1. 完工过账**只警示不拦**——超库存领料在这里就能看见红字，但按钮照样按得下去
 *     （与出库一致：账面偏保守是设计意图，不让在途结算把生产卡死）；
 *  2. 红冲**硬拦产出缺口**——成品已被售出时弹窗直接把缺口算给人看（服务端同款短句），
 *     先红冲销售单再红冲加工单，账才回得平。
 * 三个弹窗都只在打开时挂载：幂等请求号随挂载生成一次，失败重试原样回发
 * （换号 = 重复过账，人工费用引擎实测的教训在这里同样成立）。
 */
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { PROCESSING_OUTPUT_ROLE } from "@/lib/constants";
import { dateTime, orDash, tonPrecise } from "@/lib/format";
import { InfoGrid } from "@/components/business/layout";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "cn";
import type { ProcessingDetail } from "@/mock/types";

function useProcDetail(open: boolean, id: number | null) {
  return useQuery({
    queryKey: ["processing-detail", id],
    queryFn: () => api.processingDetail(id!),
    enabled: open && id != null,
  });
}

const REFRESH_KEYS = ["processing-list", "processing-detail", "stock-balance", "stock-movements", "warehouse-totals"] as const;
function useRefresh() {
  const qc = useQueryClient();
  return () => {
    for (const k of REFRESH_KEYS) void qc.invalidateQueries({ queryKey: [k] });
    void qc.invalidateQueries({ queryKey: ["processing-detail"] });
  };
}

function LinesPreview({ detail }: { detail: ProcessingDetail }) {
  const balances = useQuery({ queryKey: ["stock-balance"], queryFn: () => api.stockBalance() });
  return (
    <div className="space-y-3 text-xs">
      <table className="w-full">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="py-1 font-normal">投入 · 领料出仓</th>
            <th className="py-1 text-right font-normal">重量</th>
            <th className="py-1 pl-4 text-right font-normal">当前结存</th>
          </tr>
        </thead>
        <tbody className="tnum">
          {detail.inputs.map((l) => {
            const bal = balances.data?.find((b) => b.warehouse_id === l.warehouse_id && b.variety_id === l.variety_id)?.balance_01kg;
            const over = bal != null && l.weight_01kg > bal;
            return (
              <tr key={l.id} className={cn("border-t", over && "text-destructive")}>
                <td className="py-1">{l.warehouse_name} · {l.variety_name}{l.grade ? ` · ${l.grade}` : ""}</td>
                <td className="py-1 text-right">{tonPrecise(l.weight_01kg)}</td>
                <td className="py-1 pl-4 text-right">{bal == null ? "—" : tonPrecise(bal)}{over ? "（超库存）" : ""}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <table className="w-full">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="py-1 font-normal">产出 · 入库</th>
            <th className="py-1 text-right font-normal">重量</th>
            <th className="py-1 pl-4 text-right font-normal">出成率</th>
          </tr>
        </thead>
        <tbody className="tnum">
          {detail.outputs.map((l) => (
            <tr key={l.id} className="border-t">
              <td className="py-1">{l.warehouse_name} · {l.variety_name}（{PROCESSING_OUTPUT_ROLE[l.output_role]?.label ?? l.output_role}）{l.grade ? ` · ${l.grade}` : ""}</td>
              <td className="py-1 text-right">{tonPrecise(l.weight_01kg)}</td>
              <td className="py-1 pl-4 text-right">{(l.yield_001pct / 100).toFixed(2)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ============================================================ 完工过账 */

export function ProcessingConfirmDialog({ procId, open, onOpenChange }: { procId: number | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const q = useProcDetail(open, procId);
  const refresh = useRefresh();
  // 幂等键一次挂载一份：同单失败重试沿用，换单由页面 key 重挂载换新（勿改成渲染期随机）
  const requestId = useRef(crypto.randomUUID()).current;
  const confirm = useMutation({
    mutationFn: () => api.processingConfirm({ id: procId!, request_id: requestId }),
    onSuccess: (d) => {
      toast.success(`加工单 ${d.processing_no} 已完工过账${d.stock_warning ? "（有超库存领料警示）" : ""}`);
      refresh();
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const d = q.data ?? null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="text-sm">完工过账 {d?.processing_no ?? ""}</DialogTitle>
          <DialogDescription className="text-xs">
            确认后投入逐条记「加工领料」出仓、产出逐条记「加工产出」入仓；这一步才动库存账。
          </DialogDescription>
        </DialogHeader>
        {d == null ? (
          <p className="py-6 text-center text-xs text-muted-foreground">{q.isError ? "读取加工单失败，请重试或刷新" : "加载中…"}</p>
        ) : (
          <>
            <InfoGrid
              cols={2}
              items={[
                { label: "业务日期", value: d.business_date },
                { label: "车间/班组", value: orDash(d.workshop) },
                { label: "投入合计", value: tonPrecise(d.total_input_01kg) },
                { label: "产出合计", value: tonPrecise(d.total_output_01kg) },
                { label: "加工损耗", value: tonPrecise(d.loss_01kg) },
                { label: "批号", value: orDash(d.batch_no) },
              ]}
            />
            <LinesPreview detail={d} />
            {d.stock_warning ? <p className="rounded-md border border-amber-300/60 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">{d.stock_warning}</p> : null}
            <p className="text-xs text-muted-foreground">领料超过账面结存不会拦住过账（未结算入仓量不计入账面），警示会留档在单据上。</p>
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>取消（不动账）</Button>
          <Button disabled={d == null || confirm.isPending} onClick={() => confirm.mutate()}>
            {confirm.isPending ? "过账中…" : "确认完工过账"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================ 作废草稿 */

export function ProcessingVoidDialog({ procId, open, onOpenChange }: { procId: number | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const q = useProcDetail(open, procId);
  const refresh = useRefresh();
  const [reason, setReason] = useState("");
  const voiding = useMutation({
    mutationFn: () => api.processingVoid({ id: procId!, reason: reason.trim() }),
    onSuccess: (d) => {
      toast.success(`加工单 ${d.processing_no} 已作废，未产生任何库存流水`);
      refresh();
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const ok = reason.trim().length >= 6;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[480px]">
        <DialogHeader>
          <DialogTitle className="text-sm">作废加工草稿 {q.data?.processing_no ?? ""}</DialogTitle>
          <DialogDescription className="text-xs">作废只针对未过账的草稿；作废后这张单不产生任何库存流水。</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label className="text-xs">作废原因<span className="text-destructive">（必填，不少于 6 个字）</span></Label>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="例如：本批未实际投料，草稿误建" />
          {!ok && reason.trim() !== "" ? <p className="text-xs text-destructive">还差 {6 - reason.trim().length} 个字——迎检要看得懂为什么废</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
          <Button variant="destructive" disabled={!ok || voiding.isPending} onClick={() => voiding.mutate()}>
            {voiding.isPending ? "作废中…" : "确认作废"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ============================================================ 红冲 */

export function ProcessingReverseDialog({ procId, open, onOpenChange }: { procId: number | null; open: boolean; onOpenChange: (o: boolean) => void }) {
  const q = useProcDetail(open, procId);
  const refresh = useRefresh();
  const [reason, setReason] = useState("");
  // 幂等键一次挂载一份：同单失败重试沿用，换单由页面 key 重挂载换新（勿改成渲染期随机）
  const requestId = useRef(crypto.randomUUID()).current;
  // 冲回前逐仓核一遍成品还在不在（与服务端同一判据；查询失败不拦，服务端兜底）
  const balanceQ = useQuery({ queryKey: ["stock-balance"], queryFn: () => api.stockBalance(), enabled: open });
  const reverse = useMutation({
    mutationFn: () => api.processingReverse({ id: procId!, request_id: requestId, reason: reason.trim() }),
    onSuccess: (d) => {
      toast.success(`已红冲 ${d.processing_no}，领料回仓、产出冲回`);
      refresh();
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const d = q.data ?? null;
  const need = new Map<string, { label: string; sum: number }>();
  for (const o of d?.outputs ?? []) {
    const key = `${o.warehouse_id}|${o.variety_id}`;
    const hit = need.get(key);
    if (hit) hit.sum += o.weight_01kg;
    else need.set(key, { label: `${o.warehouse_name} · ${o.variety_name}`, sum: o.weight_01kg });
  }
  const ok = reason.trim().length >= 6;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="text-sm">红冲加工单 {d?.processing_no ?? ""}</DialogTitle>
          <DialogDescription className="text-xs">原单转为已红冲，逐条补反向流水（领料回仓、产出冲回）；原始流水永不删改。</DialogDescription>
        </DialogHeader>
        {d == null ? (
          <p className="py-6 text-center text-xs text-muted-foreground">{q.isError ? "读取加工单失败，请重试或刷新" : "加载中…"}</p>
        ) : (
          <>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="py-1 font-normal">产出冲回（先扣这些）</th>
                  <th className="py-1 text-right font-normal">需冲回</th>
                  <th className="py-1 text-right font-normal">当前结存</th>
                </tr>
              </thead>
              <tbody className="tnum">
                {[...need.entries()].map(([key, n]) => {
                  const [whId, varId] = key.split("|").map(Number);
                  const bal = balanceQ.data?.find((b) => b.warehouse_id === whId && b.variety_id === varId)?.balance_01kg ?? 0;
                  const short = bal < n.sum;
                  return (
                    <tr key={key} className={cn("border-t", short && "text-destructive")}>
                      <td className="py-1">{n.label}</td>
                      <td className="py-1 text-right">{tonPrecise(n.sum)}</td>
                      <td className="py-1 text-right">
                        {tonPrecise(bal)}
                        {short ? `（缺口 ${tonPrecise(n.sum - bal)}，成品可能已售出——先红冲销售单）` : ""}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="space-y-1.5">
              <Label className="text-xs">红冲原因<span className="text-destructive">（必填，不少于 6 个字）</span></Label>
              <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder="例如：整批质量事故退回，与值班班长核实后冲销" />
              {!ok && reason.trim() !== "" ? <p className="text-xs text-destructive">还差 {6 - reason.trim().length} 个字——审计要看得懂这次加工为什么不算了</p> : null}
            </div>
            <p className="text-xs text-muted-foreground">红冲时间 {dateTime(new Date().toISOString())}；过账后账目反向冲回，批号与警示留档不改。</p>
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>取消（不改账）</Button>
          <Button variant="destructive" disabled={d == null || !ok || reverse.isPending} onClick={() => reverse.mutate()}>
            {reverse.isPending ? "红冲中…" : "确认红冲"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
