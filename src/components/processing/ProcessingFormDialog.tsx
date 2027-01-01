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
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { api } from "@/lib/api";
import { PROCESSING_OUTPUT_ROLE, type ProcessingOutputRole } from "@/lib/constants";
import { orDash, todayISO, ton, tonPrecise } from "@/lib/format";
import { useWarehouses, useVarieties, useAllVarietyGrades } from "@/hooks/useLookups";
import { ALL, Choose } from "@/components/business/Choose";
import { InlineNumField } from "@/components/business/NumField";
import { Button } from "@/components/ui/button";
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
}
interface OutRowState extends RowState {
  output_role: ProcessingOutputRole;
}

let rowSeq = 1;
const newRow = (): RowState => ({ key: rowSeq++, warehouse_id: "", variety_id: "", grade: ALL, weight: "" });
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
          onOpenChange={onOpenChange}
          onDone={() => {
            for (const k of ["processing-list", "processing-detail", "stock-balance", "stock-movements", "warehouse-totals"]) {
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
  onOpenChange: (o: boolean) => void;
  onDone: () => void;
}) {
  const [date, setDate] = useState(source?.business_date && mode !== "copy" ? source.business_date : todayISO());
  const [batchNo, setBatchNo] = useState(mode === "copy" ? "" : source?.batch_no ?? "");
  const [workshop, setWorkshop] = useState(mode === "copy" ? "" : source?.workshop ?? "");
  const [remark, setRemark] = useState(mode === "copy" ? "" : source?.remark ?? "");
  const [inputs, setInputs] = useState<RowState[]>(
    source && mode !== "create" && source.inputs.length > 0
      ? source.inputs.map((l) => ({ key: rowSeq++, warehouse_id: String(l.warehouse_id), variety_id: String(l.variety_id), grade: l.grade ?? ALL, weight: mode === "copy" ? "" : String(l.weight_01kg / 10000) }))
      : [newRow()],
  );
  const [outputs, setOutputs] = useState<OutRowState[]>(
    source && mode !== "create" && source.outputs.length > 0
      ? source.outputs.map((l) => ({ key: rowSeq++, warehouse_id: String(l.warehouse_id), variety_id: String(l.variety_id), grade: l.grade ?? ALL, weight: mode === "copy" ? "" : String(l.weight_01kg / 10000), output_role: l.output_role }))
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
      ins.push({ warehouse_id: Number(r.warehouse_id), variety_id: Number(r.variety_id), grade: r.grade === ALL ? null : r.grade, weight_01kg: w });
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
    };
  }

  const invalidWeight = [...inputs, ...outputs].some((r) => parseWeight(r.weight) === undefined);
  const ready = build() != null && !invalidWeight && date !== "";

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

  if (loading) {
    return (
      <DialogContent className="max-w-3xl">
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
        <TableHead className="h-7 px-2 py-1 text-right text-xs font-normal text-muted-foreground">{side === "in" ? "账面结存" : "出成率"}</TableHead>
        <TableHead className="h-7 px-0 py-1" />
      </TableRow>
    </TableHeader>
  );

  return (
    <DialogContent className="max-w-3xl">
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