/**
 * 加工单制单 / 改草稿 / 照此单再开（§5.2，0065）。
 *
 * 一页两段式明细：投入（领料出仓）与产出（入仓）各自成表，行数不限一条——
 * 「一次投料、多个产出」是本模块立身的理由。三个关键口径全在服务端，
 * 这里只做同式预演让数字当场可见：合计与损耗、每行出成率、领料是否超账面结存。
 *
 * 幂等纪律（人工费用引擎实测的教训）：「保存并完工」里完工请求号按内容键复用——
 * 同一个内容失败重试永远带同一个 request_id，换内容才换新号。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { api } from "@/lib/api";
import { PROCESSING_OUTPUT_ROLE, type ProcessingOutputRole } from "@/lib/constants";
import { orDash, todayISO, ton, tonPrecise } from "@/lib/format";
import { useWarehouses, useVarieties, useAllVarietyGrades } from "@/hooks/useLookups";
import { ALL, Choose } from "@/components/business/Choose";
import { InlineNumField } from "@/components/business/NumField";
import { money } from "@/lib/format";
import { FEE_CALC_UNIT, type FeeCreateAssignment, type FeeItem, type FeeRate } from "@/lib/fee-types";
import { can } from "@/store/session";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DatePicker } from "@/components/ui/date-picker";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "cn";
import { tonsTo01kg } from "@/components/stock/TransferDialogs";
import type { ProcessingDetail, ProcessingSaveInput } from "@/mock/types";

export type ProcessingFormTarget =
  | { mode: "create" }
  | { mode: "edit"; id: number }
  | { mode: "copy"; detail: ProcessingDetail };

interface RowState {
  key: number;
  warehouse_id: string;
  variety_id: string;
  grade: string;
  weight: string;
  /** 0072 投料行价格档：空串＝走默认费率规则 */
  fee_rate_id: string;
}
interface OutRowState extends RowState {
  output_role: ProcessingOutputRole;
}

let rowSeq = 1;
const newRow = (): RowState => ({ key: rowSeq++, warehouse_id: "", variety_id: "", grade: ALL, weight: "", fee_rate_id: "" });
const newOutRow = (): OutRowState => ({ ...newRow(), output_role: "main" });

/** 重量吨文本 → 0.1kg；空串视作未填（null），非法/零/超精度返回 undefined 判失败 */
function parseWeight(text: string): number | null | undefined {
  const t = text.trim();
  if (t === "") return null;
  return tonsTo01kg(t) ?? undefined;
}

export function ProcessingFormDialog({
  open,
  onOpenChange,
  target,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  target: ProcessingFormTarget | null;
}) {
  const qc = useQueryClient();
  const { data: warehouses = [] } = useWarehouses();
  const { data: varieties = [] } = useVarieties();
  const { data: grades = [] } = useAllVarietyGrades();
  const balanceQ = useQuery({ queryKey: ["stock-balance"], queryFn: () => api.stockBalance(), enabled: open, staleTime: 5_000 });
  const feeItemsQ = useQuery({ queryKey: ["fees", "items", "processing"], queryFn: () => api.feeItemList({ doc_kind: "processing", enabled: 1 }), enabled: open });
  // 费率规则取全量再按加工口径挑：不限方向（doc_kind=""）的通用档对加工单同样生效
  const feeTiersQ = useQuery({ queryKey: ["fees", "rates", "all"], queryFn: () => api.feeRateList({ enabled: 1 }), enabled: open });
  const feeProvidersQ = useQuery({ queryKey: ["fees", "providers", "active"], queryFn: () => api.feeProviderList({ enabled: 1 }), enabled: open });

  // 编辑模式：target 只带 id，详情在这里取（从台账行点开也是新鲜数据）
  const editId = target?.mode === "edit" ? target.id : null;
  const detailQ = useQuery({
    queryKey: ["processing-detail", editId],
    queryFn: () => api.processingDetail(editId!),
    enabled: open && editId != null,
  });

  const source =
    target?.mode === "copy" ? target.detail : target?.mode === "edit" ? detailQ.data ?? null : null;

  // 表单种子只在「打开 + 数据就绪」时初始化一次；key 挂在 Dialog 外层让每次开单都是干净实例
  const seededFor = useRef<string | null>(null);
  const [seedKey, setSeedKey] = useState(0);
  const wantSeed = target == null ? "__none" : target.mode === "edit" ? `edit:${target.id}` : target.mode === "copy" ? `copy:${target.detail.id}` : "create";
  if (open && seededFor.current !== wantSeed) {
    // 编辑模式等详情到位再播种，否则首帧永远是空表
    if (!(target?.mode === "edit" && detailQ.data == null && !detailQ.isError)) {
      seededFor.current = wantSeed;
      setSeedKey((k) => k + 1);
    }
  }
  if (!open && seededFor.current === wantSeed && wantSeed === "__none") seededFor.current = null;

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) seededFor.current = null; onOpenChange(o); }}>
      {target != null ? (
        <FormBody
          key={`${seedKey}:${wantSeed}`}
          source={source}
          mode={target.mode}
          fixedId={editId}
          loading={target.mode === "edit" && detailQ.isPending}
          warehouses={warehouses.filter((w) => w.is_active === 1).map((w) => ({ value: String(w.id), label: `${w.code} ${w.name}` }))}
          varieties={varieties.filter((v) => v.is_active === 1).map((v) => ({ value: String(v.id), label: v.name }))}
          grades={grades}
          balances={balanceQ.data ?? []}
          feeItems={feeItemsQ.data ?? []}
          feeTiers={feeTiersQ.data ?? []}
          feeProviders={(feeProvidersQ.data ?? []).map((p) => ({ value: String(p.id), label: `${p.code} ${p.name}` }))}
          onOpenChange={onOpenChange}
          onDone={() => {
            for (const k of ["processing-list", "processing-detail", "stock-balance", "stock-movements", "warehouse-totals", "fees"]) {
              void qc.invalidateQueries({ queryKey: [k] });
            }
          }}
        />
      ) : null}
    </Dialog>
  );
}

function FormBody({
  source,
  mode,
  fixedId,
  loading,
  warehouses,
  varieties,
  grades,
  balances,
  feeItems,
  feeTiers,
  feeProviders,
  onOpenChange,
  onDone,
}: {
  source: ProcessingDetail | null;
  mode: "create" | "edit" | "copy";
  fixedId: number | null;
  loading: boolean;
  warehouses: { value: string; label: string }[];
  varieties: { value: string; label: string }[];
  grades: { variety_id: number; name: string; is_active: number; sort_order: number }[];
  balances: { warehouse_id: number; variety_id: number | null; balance_01kg: number }[];
  feeItems: FeeItem[];
  feeTiers: FeeRate[];
  feeProviders: { value: string; label: string }[];
  onOpenChange: (o: boolean) => void;
  onDone: () => void;
}) {
  const [date, setDate] = useState(source?.business_date && mode !== "copy" ? source.business_date : todayISO());
  const [batchNo, setBatchNo] = useState(mode === "copy" ? "" : source?.batch_no ?? "");
  const [workshop, setWorkshop] = useState(mode === "copy" ? "" : source?.workshop ?? "");
  const [remark, setRemark] = useState(mode === "copy" ? "" : source?.remark ?? "");
  // 费用项目按 sort_order 排（后端同口径）：参与项目里排序最前的那个承接「没选档的行」
  const sortedItems = useMemo(() => [...feeItems].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id), [feeItems]);
  // 加工口径的费率规则：方向为「加工」或「不限」的通用档
  const procTiers = useMemo(() => feeTiers.filter((t) => t.doc_kind === "processing" || t.doc_kind === ""), [feeTiers]);
  const [feeSel, setFeeSel] = useState<Record<number, { on: boolean; resp: string }>>({});
  // 本单授权改价：键 `${fee_item_id}|${rate_key}` → 元/吨文本；编辑草稿时从费用记录回填
  const [rateOv, setRateOv] = useState<Record<string, string>>({});
  const [ovReason, setOvReason] = useState("");
  const mayOverrideFee = can("fee.assign") && can("fee.rate_override");
  const docFeesQ = useQuery({
    queryKey: ["fees", "doc", "processing", source?.id ?? "none"],
    queryFn: () => api.feeDocGet({ doc_kind: "processing", doc_id: source!.id }),
    enabled: mode === "edit" && source != null,
  });
  const seededOv = useRef(false);
  const ovBaseline = useRef<Record<string, string>>({});
  useEffect(() => {
    const views = docFeesQ.data?.items;
    if (views == null || seededOv.current) return;
    seededOv.current = true;
    const next: Record<string, string> = {};
    let reason = "";
    for (const iv of views) {
      const r = iv.record;
      if (r && r.status === "recorded" && r.rate_source === "override" && r.rate_fen != null && r.rate_key) {
        next[`${r.fee_item_id}|${r.rate_key}`] = (r.rate_fen / 100).toFixed(2);
        reason = r.override_reason ?? reason;
      }
    }
    ovBaseline.current = next;
    setRateOv(next);
    if (reason) setOvReason(reason);
  }, [docFeesQ.data]);
  // 费用项目与费率规则都是异步到齐的，来了再补进状态；本单已登记过的按原样带回
  useEffect(() => {
    setFeeSel((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const it of sortedItems) {
        if (next[it.id]) continue;
        const line = source?.fee_lines?.find((l) => l.fee_item_id === it.id && l.status !== "voided");
        next[it.id] = line
          ? { on: true, resp: line.status === "exempt" || line.is_exempt === 1 ? "__exempt__" : line.provider_id != null ? String(line.provider_id) : "" }
          : { on: false, resp: "" };
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [sortedItems, source]);
  // 参与本单计费的项目：勾上了、且定了收款对象或免收
  const partItems = sortedItems.filter((it) => {
    const s = feeSel[it.id];
    return !!s && s.on && s.resp !== "";
  });
  const [inputs, setInputs] = useState<RowState[]>(
    source && mode !== "create" && source.inputs.length > 0
      ? source.inputs.map((l) => ({ key: rowSeq++, warehouse_id: String(l.warehouse_id), variety_id: String(l.variety_id), grade: l.grade ?? ALL, weight: mode === "copy" ? "" : String(l.weight_01kg / 10000), fee_rate_id: mode === "copy" ? "" : l.fee_rate_id != null ? String(l.fee_rate_id) : "" }))
      : [newRow()],
  );
  const [outputs, setOutputs] = useState<OutRowState[]>(
    source && mode !== "create" && source.outputs.length > 0
      ? source.outputs.map((l) => ({ key: rowSeq++, warehouse_id: String(l.warehouse_id), variety_id: String(l.variety_id), grade: l.grade ?? ALL, weight: mode === "copy" ? "" : String(l.weight_01kg / 10000), fee_rate_id: "", output_role: l.output_role }))
      : [newOutRow()],
  );
  // 保存成功后 id 落在这里：失败重试走同一张草稿，绝不重复建单
  const savedIdRef = useRef<number | null>(fixedId);
  // request_id 按内容复用（换内容才换号），同键已完工由服务端取回原详情
  const reqIds = useRef(new Map<string, string>()).current;

  const totalIn = inputs.reduce((s, r) => s + (parseWeight(r.weight) ?? 0), 0);
  const totalOut = outputs.reduce((s, r) => s + (parseWeight(r.weight) ?? 0), 0);
  const loss = totalIn - totalOut;
  const rate = totalIn > 0 ? (totalOut * 10000) / totalIn / 100 : null;

  // 预估取价：与后端 fees::resolve_rate 同口径（对象维度页面只估个数，不参与）
  function resolveRateFen(item: FeeItem, varietyId: number | null): number | null {
    const cands = procTiers.filter((t) =>
      t.fee_item_id === item.id &&
      (t.variety_id == null || t.variety_id === varietyId) &&
      t.provider_id == null);
    if (cands.length > 0) {
      const best = [...cands].sort((a, b) =>
        (a.variety_id == null ? 1 : 0) - (b.variety_id == null ? 1 : 0) ||
        (a.doc_kind === "processing" ? 0 : 1) - (b.doc_kind === "processing" ? 0 : 1) ||
        (a.tier_code === "" ? 0 : 1) - (b.tier_code === "" ? 0 : 1) ||
        a.id - b.id)[0];
      return best.rate_fen;
    }
    return item.default_rate_fen;
  }

  // 人工费用按「费用项目 × 价格档」汇总投料净重实时预估：与后端 fees::processing_fee_groups 同口径
  // 本单授权改价（rateOv）覆盖对应档的规则价，与后端 sync_processing_item 的 override 优先级一致
  type FeeGroup = { itemId: number; label: string; weight_01kg: number; rule_fen: number | null; rate_key: string };
  const feeGroups = (() => {
    const map = new Map<string, FeeGroup>();
    const put = (itemId: number, label: string, w: number, rate: number | null, key: string) => {
      const k = `${itemId}|${key}`;
      const g = map.get(k);
      if (g) { g.weight_01kg += w; return; }
      map.set(k, { itemId, label, weight_01kg: w, rule_fen: rate, rate_key: key });
    };
    for (const r of inputs) {
      const w = parseWeight(r.weight);
      if (w == null || w <= 0) continue;
      const tier = r.fee_rate_id ? procTiers.find((t) => t.id === Number(r.fee_rate_id)) : null;
      if (tier) {
        const it = sortedItems.find((i) => i.id === tier.fee_item_id);
        // 档所属项目没在本单登记（勾了但没定收款对象）＝这笔不收，与服务端一致
        if (!it || !partItems.some((p) => p.id === it.id)) continue;
        put(it.id, tier.tier_name || tier.tier_code || `${(tier.rate_fen / 100).toFixed(2)} 元/吨档`, w, tier.rate_fen, `r:${tier.id}`);
      } else {
        const di = partItems[0];
        if (!di) continue;
        const rate = resolveRateFen(di, r.variety_id ? Number(r.variety_id) : null);
        put(di.id, "默认档", w, rate, `d:${rate ?? 0}`);
      }
    }
    // 参与本单却没有任何行归入的项目（装车费这类与档位无关的按吨费用）：按整单投入合计计一次
    for (const it of partItems) {
      if ([...map.values()].some((g) => g.itemId === it.id)) continue;
      const rate = resolveRateFen(it, null);
      put(it.id, "整单投入", totalIn, rate, `d:${rate ?? 0}`);
    }
    return [...map.values()];
  })();
  // 本单改价文本 → 分/吨：空＝不覆盖；非法/≤0＝undefined（拦保存）
  // 既有覆盖（基线）清空后仍按原覆盖展示——覆盖价与入库锁价同语义，不提供撤销入口，须红冲重开
  const ovKey = (g: FeeGroup) => `${g.itemId}|${g.rate_key}`;
  const ovTextOf = (g: FeeGroup): string => {
    const t = (rateOv[ovKey(g)] ?? "").trim();
    return t === "" ? (ovBaseline.current[ovKey(g)] ?? "") : t;
  };
  const groupOvFen = (g: FeeGroup): number | undefined | null => {
    const t = ovTextOf(g);
    if (t === "") return null;
    const v = Math.round(Number(t) * 100);
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };
  // 本次会话新增/改动的覆盖才随单提交，未动的由后端 sync 原样保留（普通编辑不吃改价权限）
  const isPendingOv = (g: FeeGroup): boolean => {
    const t = (rateOv[ovKey(g)] ?? "").trim();
    return mayOverrideFee && t !== "" && t !== (ovBaseline.current[ovKey(g)] ?? "") && typeof groupOvFen(g) === "number";
  };
  const groupRateFen = (g: FeeGroup): number | null => groupOvFen(g) ?? g.rule_fen;
  const invalidOverride = feeGroups.some((g) => groupOvFen(g) === undefined);
  const anyOverride = feeGroups.some(isPendingOv);
  const feeEstimateFen = feeGroups.reduce((s, g) => {
    if (feeSel[g.itemId]?.resp === "__exempt__") return s; // 免收不计钱
    const rf = groupRateFen(g);
    return s + (rf != null ? Math.round((g.weight_01kg * rf) / 10000) : 0);
  }, 0);
  const itemEstimateFen = (itemId: number) => feeGroups
    .filter((g) => g.itemId === itemId)
    .reduce((s, g) => { const rf = groupRateFen(g); return s + (rf != null ? Math.round((g.weight_01kg * rf) / 10000) : 0); }, 0);

  const balanceOf = (warehouseId: string, varietyId: string): number | null => {
    if (!warehouseId || !varietyId) return null;
    const hit = balances.find((b) => b.warehouse_id === Number(warehouseId) && b.variety_id === Number(varietyId));
    return hit ? hit.balance_01kg : 0;
  };
  const gradeOptions = (varietyId: string) =>
    grades
      .filter((g) => String(g.variety_id) === varietyId && g.is_active === 1)
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((g) => ({ value: g.name, label: g.name }));

  function build(): ProcessingSaveInput | null {
    const ins = [];
    for (const r of inputs) {
      const w = parseWeight(r.weight);
      if (!r.warehouse_id || !r.variety_id || w == null) return null;
      ins.push({ warehouse_id: Number(r.warehouse_id), variety_id: Number(r.variety_id), grade: r.grade === ALL ? null : r.grade, weight_01kg: w, fee_rate_id: r.fee_rate_id ? Number(r.fee_rate_id) : null });
    }
    const outs = [];
    for (const r of outputs) {
      const w = parseWeight(r.weight);
      if (!r.warehouse_id || !r.variety_id || w == null) return null;
      outs.push({ warehouse_id: Number(r.warehouse_id), variety_id: Number(r.variety_id), grade: r.grade === ALL ? null : r.grade, output_role: r.output_role, weight_01kg: w });
    }
    if (ins.length === 0 || outs.length === 0) return null;
    return {
      id: savedIdRef.current ?? null,
      business_date: date,
      batch_no: batchNo.trim() || null,
      workshop: workshop.trim() || null,
      remark: remark.trim() || null,
      inputs: ins,
      outputs: outs,
      fee_assignments: feeAssignments(),
    };
  }

  function feeAssignments(): FeeCreateAssignment[] {
    return partItems.map((it) => {
      const resp = feeSel[it.id]?.resp ?? "";
      const exempt = resp === "__exempt__";
      // 免收项不带改价；仅提交本次会话新增/改动的覆盖（未动的既有覆盖由后端保留）
      const ovs = exempt ? [] : feeGroups
        .filter((g) => g.itemId === it.id && isPendingOv(g))
        .map((g) => ({ rate_key: g.rate_key, rate_fen: groupOvFen(g) as number }));
      return {
        fee_item_id: it.id,
        exempt,
        provider_id: resp && resp !== "__exempt__" ? Number(resp) : null,
        ...(ovs.length > 0 ? { rate_overrides: ovs, override_reason: ovReason.trim() || null } : {}),
      };
    });
  }

  /** 某个费用项目退出本单时，它名下的行级价格档与本单改价要一起清掉（否则服务端会拦） */
  function clearTiersOf(itemId: number) {
    setInputs((rs) => rs.map((r) => {
      const tier = r.fee_rate_id ? procTiers.find((t) => t.id === Number(r.fee_rate_id)) : null;
      return tier && tier.fee_item_id === itemId ? { ...r, fee_rate_id: "" } : r;
    }));
    setRateOv((p) => {
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(p)) if (!k.startsWith(`${itemId}|`)) next[k] = v;
      return Object.keys(next).length === Object.keys(p).length ? p : next;
    });
  }

  function patchFeeSel(itemId: number, patch: { on?: boolean; resp?: string }) {
    setFeeSel((prev) => ({ ...prev, [itemId]: { on: prev[itemId]?.on ?? false, resp: prev[itemId]?.resp ?? "", ...patch } }));
    if (patch.on === false) clearTiersOf(itemId);
    if (patch.resp === "") clearTiersOf(itemId);
  }

  const invalidWeight = [...inputs, ...outputs].some((r) => parseWeight(r.weight) === undefined);
  const needReasonMissing = mayOverrideFee && anyOverride && ovReason.trim() === "";
  const ready = build() != null && !invalidWeight && !invalidOverride && !needReasonMissing && date !== "";

  async function run(confirm: boolean): Promise<ProcessingDetail> {
    const input = build();
    if (!input) throw new Error("每一行都要选仓房、商品并填大于 0 的重量（最多 4 位小数）");
    const d = await api.processingSave(input);
    savedIdRef.current = d.id;
    if (!confirm) return d;
    const contentKey = JSON.stringify({ ...input, id: d.id });
    let reqId = reqIds.get(contentKey);
    if (!reqId) {
      reqId = crypto.randomUUID();
      reqIds.set(contentKey, reqId);
    }
    return api.processingConfirm({ id: d.id, request_id: reqId });
  }

  const mut = useMutation({
    mutationFn: run,
    onSuccess: (d) => {
      toast.success(d.status === "done" ? `加工单 ${d.processing_no} 已完工过账${d.stock_warning ? "（有超库存领料警示）" : ""}` : `加工草稿已保存：${d.processing_no}`);
      onDone();
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const title = mode === "edit" ? `编辑加工草稿 ${source?.processing_no ?? ""}` : mode === "copy" ? `照单新开（源 ${source?.processing_no ?? ""}）` : "新建加工单";

  const rowCells = (r: RowState | OutRowState, side: "in" | "out") => {
    const w = parseWeight(r.weight);
    const bal = balanceOf(r.warehouse_id, r.variety_id);
    const over = side === "in" && w != null && bal != null && w > bal;
    const yield001 = side === "out" && w != null && totalIn > 0 ? Math.floor((w * 10000) / totalIn) : null;
    return (
      <TableRow key={r.key}>
        <TableCell className="py-1 pr-2 pl-0">
          <Choose
            aria-label={side === "in" ? "领料仓房" : "入库仓房"}
            size="sm"
            value={r.warehouse_id || ALL}
            onChange={(v) => patchRow(side, r.key, { warehouse_id: v === ALL ? "" : v })}
            options={[{ value: ALL, label: "选择仓房" }, ...warehouses]}
            invalid={r.warehouse_id === ""}
          />
        </TableCell>
        <TableCell className="py-1 pr-2">
          <Choose
            aria-label="商品"
            size="sm"
            value={r.variety_id || ALL}
            onChange={(v) => patchRow(side, r.key, { variety_id: v === ALL ? "" : v, grade: ALL })}
            options={[{ value: ALL, label: "选择商品" }, ...varieties]}
            invalid={r.variety_id === ""}
          />
        </TableCell>
        <TableCell className="py-1 pr-2">
          <Choose
            aria-label="等级"
            size="sm"
            value={r.grade}
            onChange={(v) => patchRow(side, r.key, { grade: v })}
            options={[{ value: ALL, label: "不分等级" }, ...gradeOptions(r.variety_id)]}
          />
        </TableCell>
        {side === "out" ? (
          <TableCell className="py-1 pr-2">
            <Choose
              aria-label="主副角色"
              size="sm"
              value={(r as OutRowState).output_role}
              onChange={(v) => patchRow(side, r.key, { output_role: v as ProcessingOutputRole })}
              options={(Object.keys(PROCESSING_OUTPUT_ROLE) as ProcessingOutputRole[]).map((k) => ({ value: k, label: PROCESSING_OUTPUT_ROLE[k].label }))}
            />
          </TableCell>
        ) : null}
        <TableCell className="w-[104px] py-1 pr-2">
          <InlineNumField
            size="sm"
            decimals={4}
            placeholder="0.0000"
            text={r.weight}
            onText={(t) => patchRow(side, r.key, { weight: t })}
            invalid={w === undefined}
          />
        </TableCell>
        {side === "in" ? (
          <TableCell className="py-1 pr-2">
            <Choose
              aria-label="人工费价格档"
              size="sm"
              value={r.fee_rate_id || ALL}
              onChange={(v) => patchRow(side, r.key, { fee_rate_id: v === ALL ? "" : v })}
              options={[{ value: ALL, label: "默认档" }, ...tierOptionsFor(r.variety_id)]}
            />
          </TableCell>
        ) : null}
        <TableCell className="whitespace-nowrap py-1 text-right text-[11px] text-muted-foreground">
          {side === "in" ? (over ? <span className="text-destructive">结存 {bal == null ? "—" : ton(bal)}，不足</span> : bal == null ? "—" : `结存 ${ton(bal)}`) : yield001 == null ? "—" : `出成 ${(yield001 / 100).toFixed(2)}%`}
        </TableCell>
        <TableCell className="py-1 pr-0 pl-1 text-right">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="删除该行"
            onClick={() => (side === "in" ? setInputs((rs) => rs.filter((x) => x.key !== r.key)) : setOutputs((rs) => rs.filter((x) => x.key !== r.key)))}
          >
            <Trash2Icon size={13} />
          </Button>
        </TableCell>
      </TableRow>
    );
  };

  function patchRow(side: "in" | "out", key: number, patch: Partial<RowState> & Partial<OutRowState>) {
    if (side === "in") setInputs((rs) => rs.map((x) => (x.key === key ? { ...x, ...patch } : x)));
    else setOutputs((rs) => rs.map((x) => (x.key === key ? { ...x, ...(patch as Partial<OutRowState>) } : x)));
  }

  /** 本单登记了的费用项目下的价格档：档名带项目名，免得两个项目的档看着一样 */
  function tierOptionsFor(varietyId: string) {
    const ids = new Set(partItems.map((i) => i.id));
    return procTiers
      .filter((t) => ids.has(t.fee_item_id) && (t.variety_id == null || t.variety_id === Number(varietyId)))
      .map((t) => ({
        value: String(t.id),
        label: `${sortedItems.find((i) => i.id === t.fee_item_id)?.name ?? ""} · ${t.tier_name || t.tier_code || `${(t.rate_fen / 100).toFixed(2)}元档`} · ${(t.rate_fen / 100).toFixed(2)}`,
      }));
  }

  if (loading) {
    return (
      <DialogContent className="max-w-4xl">
        <DialogHeader><DialogTitle className="text-sm">{title}</DialogTitle></DialogHeader>
        <Skeleton className="h-64 w-full" />
      </DialogContent>
    );
  }

  const head = (side: "in" | "out") => (
    <TableHeader>
      <TableRow>
        <TableHead className="h-7 px-0 py-1 text-xs font-normal text-muted-foreground">{side === "in" ? "领料仓房" : "入库仓房"}</TableHead>
        <TableHead className="h-7 px-2 py-1 text-xs font-normal text-muted-foreground">商品</TableHead>
        <TableHead className="h-7 px-2 py-1 text-xs font-normal text-muted-foreground">等级</TableHead>
        {side === "out" ? <TableHead className="h-7 px-2 py-1 text-xs font-normal text-muted-foreground">主/副</TableHead> : null}
        <TableHead className="h-7 px-2 py-1 text-right text-xs font-normal text-muted-foreground">重量(吨)</TableHead>
        {side === "in" ? <TableHead className="h-7 px-2 py-1 text-xs font-normal text-muted-foreground">人工费价格档</TableHead> : null}
        <TableHead className="h-7 px-2 py-1 text-right text-xs font-normal text-muted-foreground">{side === "in" ? "账面结存" : "出成率"}</TableHead>
        <TableHead className="h-7 px-0 py-1" />
      </TableRow>
    </TableHeader>
  );

  return (
    <DialogContent className="max-w-4xl">
      <DialogHeader>
        <DialogTitle className="text-sm">{title}</DialogTitle>
        <DialogDescription className="text-xs">
          投入是「从哪个仓领了什么料」，产出是「出了什么、入哪个仓」；完工过账前库存不动，保存草稿随时可改。
        </DialogDescription>
      </DialogHeader>

      <div className="grid grid-cols-3 gap-3">
        <div className="space-y-1">
          <Label className="text-xs">业务日期</Label>
          <DatePicker aria-label="业务日期" value={date} max={todayISO()} onChange={setDate} className="h-9 w-full" />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">批次号（可空）</Label>
          <Input value={batchNo} onChange={(e) => setBatchNo(e.target.value)} placeholder="如 P2026-12-03" />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">车间 / 班组（可空）</Label>
          <Input value={workshop} onChange={(e) => setWorkshop(e.target.value)} placeholder="如 榨油一班" />
        </div>
      </div>

      <section className="space-y-1.5">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold">投入原料（领料出仓）</h3>
          <Button size="xs" variant="outline" onClick={() => setInputs((rs) => [...rs, newRow()])}><PlusIcon size={12} />加一行</Button>
        </div>
        <Table className="text-xs">
          {head("in")}
          <TableBody>{inputs.map((r) => rowCells(r, "in"))}</TableBody>
        </Table>
      </section>

      {sortedItems.length > 0 ? (
        <section className="space-y-2 rounded-md border p-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="space-y-1">
              <Label className="text-xs">人工费用（可登记多项，按投入净重计费）</Label>
              <p className="text-[11px] text-muted-foreground">
                勾选本单要收的费用项目并指定收款对象；每条投料行可选价格档，同一张单可混投不同档
              </p>
            </div>
            <div className="text-right text-xs text-muted-foreground">
              预估人工费
              <div className="mt-0.5 text-sm font-medium text-foreground">
                <span className="tnum">{money(feeEstimateFen)}</span>
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            {sortedItems.map((it) => {
              const s = feeSel[it.id] ?? { on: false, resp: "" };
              return (
                <div
                  key={it.id}
                  className={cn(
                    "flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border px-2.5 py-1.5",
                    s.on ? "border-foreground/25 bg-muted/30" : "border-dashed",
                  )}
                >
                  <label className="flex min-w-[220px] items-center gap-2 text-xs">
                    <Checkbox checked={s.on} onCheckedChange={(v) => patchFeeSel(it.id, { on: v === true })} />
                    <span className="font-medium">{it.name}</span>
                    <span className="text-muted-foreground">{FEE_CALC_UNIT[it.calc_unit]}</span>
                  </label>
                  <Choose
                    aria-label={`${it.name} 收款对象`}
                    className="w-56"
                    size="sm"
                    value={s.resp || ALL}
                    onChange={(v) => patchFeeSel(it.id, { resp: v === ALL ? "" : v })}
                    options={[
                      { value: ALL, label: s.on ? "未选收款对象（不计费）" : "本单不收这项" },
                      ...feeProviders,
                      ...(it.allow_exempt === 1 ? [{ value: "__exempt__", label: "免收（无费用）" }] : []),
                    ]}
                  />
                  <span className="text-[11px] text-muted-foreground">
                    {!s.on ? "未启用" : s.resp === "__exempt__" ? "免收" : s.resp === "" ? "未计费" : (
                      <>预估 <span className="tnum">{money(itemEstimateFen(it.id))}</span></>
                    )}
                  </span>
                </div>
              );
            })}
          </div>

          {partItems.length > 0 && feeGroups.length > 0 ? (
            <div className="space-y-1 border-t pt-2">
              <div className="space-y-1">
                {feeGroups.map((g, i) => {
                  const it = sortedItems.find((x) => x.id === g.itemId);
                  const exempt = feeSel[g.itemId]?.resp === "__exempt__";
                  const rf = groupRateFen(g);
                  const ov = rateOv[`${g.itemId}|${g.rate_key}`] ?? "";
                  return (
                    <div key={i} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                      <span>
                        {it?.name} · {g.label}：<span className="tnum">{ton(g.weight_01kg)} 吨</span>
                        {exempt ? " · 免收" : ` × ${rf != null ? (rf / 100).toFixed(2) : "未设"} = ${money(rf != null ? Math.round((g.weight_01kg * rf) / 10000) : 0)}`}
                      </span>
                      {!exempt && mayOverrideFee ? (
                        <span className="inline-flex items-center gap-1">
                          <span>本单单价</span>
                          <Input
                            className="h-6 w-24 text-xs"
                            inputMode="decimal"
                            placeholder={g.rule_fen != null ? (g.rule_fen / 100).toFixed(2) : "元/吨"}
                            value={ov}
                            onChange={(e) => setRateOv((p) => ({ ...p, [`${g.itemId}|${g.rate_key}`]: e.target.value }))}
                            aria-label={`${it?.name} ${g.label} 本单单价`}
                          />
                          <span>元/吨</span>
                          {ov.trim() !== "" && g.rule_fen != null && Number(ov) * 100 !== g.rule_fen ? <span className="text-amber-600">已覆盖</span> : null}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              {anyOverride && mayOverrideFee ? (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <Label className="text-[11px]">改价原因（授权改价必填）</Label>
                  <Input
                    className="h-6 max-w-xs text-xs"
                    value={ovReason}
                    onChange={(e) => setOvReason(e.target.value)}
                    placeholder="如「班组临时加价，凭站长口头授权」"
                    aria-label="改价原因"
                  />
                </div>
              ) : null}
              {(invalidOverride || (anyOverride && mayOverrideFee && ovReason.trim() === "")) ? (
                <p className="text-[11px] text-destructive">
                  {invalidOverride ? "改价单价须为大于 0 的数字" : "授权改价必须填写改价原因"}
                </p>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="space-y-1.5">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold">产出成品 / 副产品（入库）</h3>
          <Button size="xs" variant="outline" onClick={() => setOutputs((rs) => [...rs, newOutRow()])}><PlusIcon size={12} />加一行</Button>
        </div>
        <Table className="text-xs">
          {head("out")}
          <TableBody>{outputs.map((r) => rowCells(r, "out"))}</TableBody>
        </Table>
      </section>

      <div className="space-y-1">
        <Label className="text-xs">备注（可空）</Label>
        <Textarea rows={2} value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="水分偏高、出油率偏低之类的现场情况，迎检时看得懂" />
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md bg-muted/50 px-3 py-2 text-xs">
        <span>投入 <span className="tnum font-medium">{orDash(totalIn ? tonPrecise(totalIn) : "")}</span></span>
        <span>产出 <span className="tnum font-medium">{orDash(totalOut ? tonPrecise(totalOut) : "")}</span></span>
        <span className={cn(loss < 0 && "text-destructive")}>损耗 <span className="tnum font-medium">{orDash(totalIn && totalOut ? tonPrecise(loss) : "")}</span></span>
        <span>综合产出率 <span className="tnum font-medium">{rate == null ? "—" : `${rate.toFixed(1)}%`}</span></span>
        {loss < 0 ? <span className="text-destructive">产出超过投入，请核对重量</span> : null}
        {invalidWeight ? <span className="text-destructive">重量最多 4 位小数且必须大于 0</span> : null}
      </div>

      <DialogFooter>
        <Button variant="outline" onClick={() => onOpenChange(false)}>取消</Button>
        <Button variant="outline" disabled={!ready || mut.isPending} onClick={() => mut.mutate(false)}>
          保存草稿
        </Button>
        <Button disabled={!ready || mut.isPending} onClick={() => mut.mutate(true)}>
          {mut.isPending ? "提交中…" : "保存并完工过账"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}