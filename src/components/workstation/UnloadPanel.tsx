import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { money, ton } from "@/lib/format";
import { can } from "@/store/session";
import { FEE_RATE_SOURCE, type FeeItemView } from "@/lib/fee-types";
import { Choose } from "@/components/business/Choose";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "cn";

const TERMINAL = ["settled", "paid", "archived", "voided", "reversed", "rejected", "done"];

/** 单价按费用项目单位展示：元/吨（不套粮价「元/公斤」口径） */
function unitLabel(cu: FeeItemView["item"]["calc_unit"]): string {
  return cu === "trip" ? "元/车次" : "元/吨";
}
function moneyUnit(fen: number | null | undefined): string {
  return fen == null ? "—" : `${(fen / 100).toFixed(2)}`;
}

function feeSummary(iv: FeeItemView): string {
  const r = iv.record;
  if (!r || (r.status === "recorded" && !r.is_exempt && r.provider_id == null)) return "未选择";
  if (r.status === "exempt" || r.is_exempt === 1) return "免收";
  // 登记即生效：后端对未结算单给实时试算、已结算单给落库金额，这里统一读试算结果
  const est = iv.estimate;
  const tail = est.weight_state === "ready" ? money(est.amount_fen) : est.weight_state === "no_rate" ? "未设单价" : est.weight_state === "awaiting_settlement" ? "待结算" : "待称重";
  return `${r.provider_name ?? "—"} · ${tail}`;
}

/** 通用人工费用面板（入库工作台 / 出库详情共用）：折叠一行摘要，展开为紧凑列表，登记在弹窗内完成。 */
export function UnloadPanel({ order, docKind = "inbound" }: { order: { id: number; status: string }; docKind?: "inbound" | "outbound" }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<FeeItemView | null>(null);
  const mayAssign = can("fee.assign");
  const editable = mayAssign && !TERMINAL.includes(order.status);
  const viewQ = useQuery({
    queryKey: ["fees", "doc", docKind, order.id],
    queryFn: () => api.feeDocGet({ doc_kind: docKind, doc_id: order.id }),
  });
  const provQ = useQuery({ queryKey: ["fees", "providers", "active"], queryFn: () => api.feeProviderList({ enabled: 1 }) });
  const view = viewQ.data ?? null;
  const items = view?.items ?? [];
  const editableNow = editable && view?.open !== false;

  return (
    <div className="rounded-md border bg-card">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs hover:bg-muted/40"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDownIcon className="size-3.5 shrink-0" /> : <ChevronRightIcon className="size-3.5 shrink-0" />}
        <span className="shrink-0 font-medium">人工费用</span>
        <span className="min-w-0 flex-1 truncate text-right text-muted-foreground">
          {viewQ.isLoading ? "读取中…" : items.length === 0 ? "未配置费用项目" : items.map((it) => `${it.item.name}：${feeSummary(it)}`).join(" · ")}
        </span>
      </button>

      {open && (
        <div className="flex flex-col gap-0.5 border-t px-1.5 py-1.5">
          {items.length === 0 && (
            <p className="px-1 py-1 text-[11px] text-muted-foreground">没有启用的{docKind === "inbound" ? "入库" : "出库"}费用项目，请在「人工费用 → 费用项目」中维护。</p>
          )}
          {items.map((iv) => {
            const r = iv.record;
            const canEdit = editableNow && (!r || r.status === "recorded");
            return (
              <div key={iv.item.id} className="flex items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-muted/30">
                <span className="w-[4.5em] shrink-0 truncate font-medium">{iv.item.name}</span>
                <span className={cn("min-w-0 flex-1 truncate text-right", (!r || (r.status === "recorded" && !r.is_exempt && r.provider_id == null)) && "text-muted-foreground")}>
                  {feeSummary(iv)}
                </span>
                {canEdit ? (
                  <Button size="xs" variant="outline" className="h-6 shrink-0 px-2 text-[11px]" onClick={() => setEditing(iv)}>
                    {!r || (r.status === "recorded" && !r.is_exempt && r.provider_id == null) ? "登记" : "修改"}
                  </Button>
                ) : (
                  <span className="w-[2.5em] shrink-0 text-right text-[11px] text-muted-foreground">{r?.status === "exempt" || r?.is_exempt === 1 ? "免收" : ""}</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={editing != null} onOpenChange={(o) => { if (!o) setEditing(null); }}>
        <DialogContent className="sm:max-w-sm">
          {editing && (
            <FeeItemDialogBody
              iv={editing}
              docKind={docKind}
              docId={order.id}
              editable={editableNow}
              providers={provQ.data ?? []}
              onDone={() => setEditing(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function FeeItemDialogBody({ iv, docKind, docId, editable, providers, onDone }: {
  iv: FeeItemView;
  docKind: "inbound" | "outbound";
  docId: number;
  editable: boolean;
  providers: Array<{ id: number; code: string; name: string }>;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const item = iv.item;
  const rec = iv.record;
  const est = iv.estimate;
  const [responsibility, setResponsibility] = useState("");
  const [overrideYuan, setOverrideYuan] = useState<number | null>(null);
  const [overrideReason, setOverrideReason] = useState("");
  // 0071 一口价：本单固定总价（一车不论重量）。与授权改单价同闸门（fee.rate_override＋原因）
  const [mode, setMode] = useState<"weight" | "fixed">("weight");
  const [fixedYuan, setFixedYuan] = useState<number | null>(null);
  const isSelf = responsibility === "__exempt__";
  const chosen = responsibility !== "";
  const mayOverride = can("fee.rate_override");
  // 元/车次项目本身就是每车固定总价，不再提供重复的一口价开关
  const mayFixed = mayOverride && item.calc_unit !== "trip";
  const fixedOk = fixedYuan != null && fixedYuan > 0 && overrideReason.trim().length > 0;

  useEffect(() => {
    const r = iv.record;
    setResponsibility(!r ? "" : r.is_exempt === 1 ? "__exempt__" : r.provider_id != null ? String(r.provider_id) : "");
    const isRecordFixed = r?.calc_mode === "fixed" && r?.rate_source === "override";
    setMode(isRecordFixed ? "fixed" : "weight");
    setFixedYuan(isRecordFixed && r?.rate_fen != null ? r.rate_fen / 100 : null);
    setOverrideYuan(!isRecordFixed && r?.rate_source === "override" && r?.rate_fen != null ? r.rate_fen / 100 : null);
    setOverrideReason(r?.override_reason ?? "");
  }, [iv.record?.id, iv.record?.version, iv.record?.is_exempt, iv.record?.provider_id]);

  const save = useMutation({
    mutationFn: () => api.feeAssign({
      doc_kind: docKind, doc_id: docId, fee_item_id: item.id, expected_version: rec?.version ?? 0,
      exempt: isSelf,
      provider_id: isSelf ? null : (responsibility ? Number(responsibility) : null),
      override_rate_fen: mayOverride && !isSelf && mode === "weight" && overrideYuan != null ? Math.round(overrideYuan * 100) : null,
      override_reason: mayOverride && !isSelf && mode === "weight" && overrideYuan != null ? overrideReason.trim() || null : null,
      fixed_amount_fen: mayFixed && !isSelf && mode === "fixed" ? Math.round((fixedYuan ?? 0) * 100) : null,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["fees", "doc", docKind, docId] });
      qc.invalidateQueries({ queryKey: ["fees", "records"] });
      // 进货/销售台账列表与单据详情都带人工费用派生汇总；费用一改，列表和随即打印的票面要立刻跟上新合计
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["order"] });
      qc.invalidateQueries({ queryKey: ["outbound"] });
      toast.success(`「${item.name}」已保存`);
      onDone();
    },
    onError: (e: Error) => toast.error(e.message || "保存失败"),
  });

  const u = unitLabel(item.calc_unit);
  const rateText = isSelf || iv.rate.rate_fen == null ? "—" : `${moneyUnit(iv.rate.rate_fen)} ${u}`;
  const fixedAmountFen = fixedYuan != null && fixedYuan > 0 ? Math.round(fixedYuan * 100) : null;
  const showFixed = mode === "fixed";
  const estText = isSelf
    ? "免收，无费用"
    : est.weight_state === "ready"
      ? `${est.weight_01kg != null ? `${ton(est.weight_01kg)} · ` : ""}${money(est.amount_fen)}`
      : est.weight_state === "no_rate" ? (est.message ?? "未设置单价，请联系站长")
        : est.weight_state === "awaiting_settlement" ? "待结算（按结算重量计费）"
          : est.weight_state === "awaiting_weigh" ? "待称重" : "";

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">{rec ? "修改" : "登记"}「{item.name}」</DialogTitle>
        <DialogDescription>
          承担方：{item.default_payer === "station" ? "粮站承担" : docKind === "inbound" ? "对方承担（从粮款扣）" : "对方承担（记客户承担）"}（由费用项目固定） · 计费单位：{u}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-2.5">
        <div className="space-y-1">
          <Label className="text-xs">收款对象</Label>
          <Choose
            value={responsibility}
            onChange={(v) => {
              setResponsibility(v);
              if (v === "__exempt__") { setOverrideYuan(null); setOverrideReason(""); }
            }}
            disabled={!editable || save.isPending}
            options={[
              { value: "", label: "请选择" },
              ...providers.map((p) => ({ value: String(p.id), label: `${p.code} ${p.name}` })),
              ...(item.allow_exempt === 1 ? [{ value: "__exempt__", label: "免收（无费用）" }] : []),
            ]}
          />
        </div>
        {chosen && !isSelf && mayFixed && (
          <div className="space-y-1">
            <Label className="text-xs">计费方式</Label>
            <div className="flex items-center gap-1">
              <Button size="xs" variant={mode === "weight" ? "secondary" : "outline"} className="px-2 text-[11px]" onClick={() => setMode("weight")} disabled={!editable || save.isPending}>
                按重量（{u}）
              </Button>
              <Button size="xs" variant={mode === "fixed" ? "secondary" : "outline"} className="px-2 text-[11px]" onClick={() => setMode("fixed")} disabled={!editable || save.isPending}>
                一口价
              </Button>
            </div>
          </div>
        )}
        {chosen && !isSelf && mode === "weight" && mayOverride && (
          <div className="space-y-1 rounded border bg-muted/30 p-2">
            <Label className="text-xs">授权改本单单价（可空）</Label>
            <div className="flex items-center gap-1.5">
              <Input
                type="number" min={0} step="0.01"
                className="h-8 text-xs"
                value={overrideYuan ?? ""}
                placeholder={`按取价顺序自动取价`}
                onChange={(e) => setOverrideYuan(e.target.value === "" ? null : Number(e.target.value))}
                disabled={!editable || save.isPending}
              />
              <span className="shrink-0 text-xs text-muted-foreground">{u}</span>
            </div>
            {overrideYuan != null && (
              <Input
                className="h-8 text-xs"
                placeholder="改价原因（必填）"
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
                disabled={!editable || save.isPending}
              />
            )}
            <p className="text-[10px] text-muted-foreground">留空按取价顺序自动取价；改价保留原计重方式，须填原因</p>
          </div>
        )}
        {chosen && !isSelf && showFixed && (
          <div className="space-y-1 rounded border bg-muted/30 p-2">
            <Label className="text-xs">本单一口价</Label>
            <div className="flex items-center gap-1.5">
              <Input
                type="number" min={0.01} step="0.01"
                className="h-8 text-xs"
                value={fixedYuan ?? ""}
                placeholder="本单固定总价"
                onChange={(e) => setFixedYuan(e.target.value === "" ? null : Number(e.target.value))}
                disabled={!editable || save.isPending}
              />
              <span className="shrink-0 text-xs text-muted-foreground">元</span>
            </div>
            <Input
              className="h-8 text-xs"
              placeholder="一口价原因（必填）"
              value={overrideReason}
              onChange={(e) => setOverrideReason(e.target.value)}
              disabled={!editable || save.isPending}
            />
            <p className="text-[10px] text-muted-foreground">一车不论重量都按此总价计费；结算时金额即为该总价</p>
          </div>
        )}
        <div className="rounded border bg-muted/20 px-2.5 py-1.5 text-xs">
          <div className="flex justify-between text-muted-foreground">
            <span>{showFixed ? "一口价" : "单价"}</span>
            <span className="tnum text-foreground">{showFixed ? (fixedAmountFen != null ? `${moneyUnit(fixedAmountFen)} 元` : "—") : rateText}</span>
          </div>
          <div className="flex justify-between text-muted-foreground">
            <span>计费 / 费用</span>
            <span className={cn("tnum max-w-[70%] truncate text-right text-foreground", !showFixed && est.weight_state === "no_rate" && "text-warning")}>
              {showFixed ? (fixedAmountFen != null ? money(fixedAmountFen) : "填总价后显示") : estText}
            </span>
          </div>
          {!isSelf && (showFixed || iv.rate.rate_source) && (
            <p className="mt-0.5 text-[10px] text-muted-foreground">取价来源：{showFixed ? "本单一口价（须授权）" : FEE_RATE_SOURCE[iv.rate.rate_source!]}</p>
          )}
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onDone}>取消</Button>
        <Button size="sm" disabled={save.isPending || !chosen || !editable || (showFixed && !fixedOk)} onClick={() => save.mutate()}>
          {save.isPending ? "保存中…" : "保存"}
        </Button>
      </DialogFooter>
    </>
  );
}
