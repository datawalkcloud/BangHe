/**
 * 代发组织（规划文档 §页面与操作「往来结算 › 代发组织」）。
 *
 * 一站三件事：从已有单位启用代发资格、维护双向签约、把粮款按组织汇总付出去并留一份分户清单。
 * 组织与「农户单位」**共用一份档案**——全称/开户行/账号都只在档案那一处维护（03 §9.6），
 * 这里只多一个资格与它的地区；两个入口读的是同一份签约记录，不存在"哪边是真的"。
 *
 * 三段金额的口径别再混（§业务规则 6）：
 *  - `pending_fen` 受托待付＝**已指定本组织**的未清余额，待确认那批不算任何组织的待付；
 *  - `paid_fen` 期间已付＝粮站按实际收款方与付款时间汇出的钱，与组织是否已发到户无关；
 *  - `own_unpaid_fen` 自营未清＝这家单位自己售粮挂着的账，与代发无关。
 * 首期只到这里为止：**回执登记在库里就是无记录**，界面不猜"农户收到没有"。
 */
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2Icon, DownloadIcon, PencilIcon, PlusIcon, UnlinkIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { DisbursementContract, DisbursementOrg, OrgPendingRow } from "@/mock/types";
import { DISBURSEMENT_ORG_STATUS } from "@/lib/constants";
import { dateTime, money, orDash, shiftDay, todayISO } from "@/lib/format";
import { csvName } from "@/lib/csv";
import { exportCsvFile } from "@/lib/export-csv";
import { useSession } from "@/store/session";
import { ALL, Choose } from "@/components/business/Choose";
import { StatCard, StatCardGrid } from "@/components/business/StatCard";
import { DataTable, type Column } from "@/components/ui/data-table";
import { ToneBadge } from "@/components/business/badges";
import { CallOut, EmptyState, InfoGrid, PAGE_CARD, PageHeader, SectionTitle } from "@/components/business/layout";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { QuickDetailLink } from "@/components/business/quickDetail";
import { Button } from "@/components/ui/button";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { OrgPayDialog } from "@/components/settlement/OrgPayDialog";
import { ContractDialog } from "@/components/business/DisbursementContractDialog";
import { PartyFormDialog, formOf } from "@/components/business/PartyFormDialog";
import { cn } from "cn";

function reportError(e: unknown) {
  // 命令层回的都是设计好的中文短句（含"被谁占到什么时候"），原样上屏
  toast.error(e instanceof Error ? e.message : String(e));
}

/** 依据那一档的人话。判据在真库 `build_pending`，这里只负责说出来 */
const BASIS: Record<OrgPendingRow["basis"], { label: string; tone: "success" | "warning" | "danger" | "neutral" | "info" }> = {
  designated: { label: "已指定", tone: "success" },
  active: { label: "今天有约", tone: "info" },
  expired: { label: "协议已过期", tone: "danger" },
  terminated: { label: "协议已终止", tone: "danger" },
  notstarted: { label: "协议未生效", tone: "warning" },
  none: { label: "缺签约依据", tone: "danger" },
  legacy: { label: "旧代收票", tone: "neutral" },
};

const STATE: Record<DisbursementContract["state"], { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  active: { label: "生效中", tone: "success" },
  pending: { label: "未生效", tone: "warning" },
  expired: { label: "已过期", tone: "danger" },
  terminated: { label: "已终止", tone: "neutral" },
};

export function DisbursementPage() {
  const can = useSession((s) => s.can);
  const client = useQueryClient();
  const [kw, setKw] = useState("");
  const [township, setTownship] = useState("");
  const [village, setVillage] = useState("");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState(shiftDay(todayISO(), -29));
  const [to, setTo] = useState(todayISO());
  const [detailId, setDetailId] = useState<number | null>(null);
  const [enableOpen, setEnableOpen] = useState(false);
  const [payFor, setPayFor] = useState<number | null>(null);
  /** 列表操作栏直接发起签约：定死这家组织、只挑农户（与详情「签约农户」同一份 `ContractDialog`） */
  const [contractFor, setContractFor] = useState<number | null>(null);

  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["disbursement-orgs"] });
    void client.invalidateQueries({ queryKey: ["disbursement-org"] });
    void client.invalidateQueries({ queryKey: ["disbursement-org-pending"] });
    void client.invalidateQueries({ queryKey: ["disbursement-org-options"] });
    void client.invalidateQueries({ queryKey: ["credits"] });
    void client.invalidateQueries({ queryKey: ["audits"] });
  };

  const { data: rows = [], isPending } = useQuery({
    queryKey: ["disbursement-orgs", kw, township, village, status, from, to],
    queryFn: () => api.disbursementOrgs(kw, township, village, status, from, to),
  });
  const { data: regions = [] } = useQuery({ queryKey: ["disbursement-org-regions"], queryFn: () => api.disbursementOrgRegions() });
  const { data: reconcile = [] } = useQuery({ queryKey: ["contract-reconcile"], queryFn: () => api.contractReconcilePending() });
  const { data: unbacked = [] } = useQuery({ queryKey: ["contract-review"], queryFn: () => api.contractReviewUnbacked() });

  const totals = useMemo(
    () => ({
      contracts: rows.reduce((n, r) => n + r.contract_count, 0),
      pending: rows.reduce((n, r) => n + r.pending_fen, 0),
      pendingCount: rows.reduce((n, r) => n + r.pending_count, 0),
      paid: rows.reduce((n, r) => n + r.paid_fen, 0),
    }),
    [rows],
  );
  const townships = useMemo(() => [...new Set(regions.map((r) => r.township).filter(Boolean))] as string[], [regions]);
  const villages = useMemo(
    () => [...new Set(regions.filter((r) => !township || r.township === township).map((r) => r.village).filter(Boolean))] as string[],
    [regions, township],
  );

  const columns = useMemo<Column<DisbursementOrg>[]>(
    () => [
      {
        key: "name",
        header: "组织全称",
        cell: (o) => (
          <button type="button" className="text-left font-medium hover:underline" onClick={() => setDetailId(o.party_id)}>
            {o.name}
          </button>
        ),
        sortValue: (o) => o.name,
      },
      { key: "code", header: "档案编号", cell: (o) => <span className="tnum text-xs">{o.code}</span> },
      { key: "region", header: "地区", cell: (o) => <span className="text-xs">{[o.township, o.village].filter(Boolean).join(" · ") || "未填"}</span>, sortValue: (o) => o.township ?? "" },
      { key: "farmers", header: "有效签约", align: "right", cell: (o) => <span className="tnum">{o.contract_count}</span>, sortValue: (o) => o.contract_count },
      {
        key: "pending",
        header: "待付粮款",
        align: "right",
        cell: (o) => (
          <span className={cn("tnum", o.pending_fen > 0 && "text-warning")}>
            {money(o.pending_fen)}
            {o.pending_count ? <span className="ml-1 text-xs text-muted-foreground">/{o.pending_count}单</span> : null}
          </span>
        ),
        sortValue: (o) => o.pending_fen,
        footer: (list) => <span className="tnum">{money(list.reduce((n, o) => n + o.pending_fen, 0))}</span>,
      },
      {
        key: "paid",
        header: "期间已付",
        align: "right",
        cell: (o) => <span className="tnum text-success">{money(o.paid_fen)}</span>,
        sortValue: (o) => o.paid_fen,
        footer: (list) => <span className="tnum">{money(list.reduce((n, o) => n + o.paid_fen, 0))}</span>,
      },
      { key: "account", header: "收款账户", cell: (o) => <span className="tnum text-xs">{o.account_tail ? `尾号 ${o.account_tail}` : "未登记"}</span> },
      {
        key: "status",
        header: "状态",
        cell: (o) => {
          const s = DISBURSEMENT_ORG_STATUS[o.status];
          return <ToneBadge tone={s.tone}>{s.label}</ToneBadge>;
        },
      },
      {
        key: "act",
        header: "操作",
        pinRight: true,
        cell: (o) => (
          <div className="flex items-center gap-1">
            <Button size="xs" variant="ghost" disabled={!can("pay.record") || o.pending_count === 0} onClick={() => setPayFor(o.party_id)}>
              汇总付款
            </Button>
            {can("disburse.contract") && (
              <Button size="xs" variant="ghost" onClick={() => setContractFor(o.party_id)}>
                新增签约
              </Button>
            )}
            <Button size="xs" variant="ghost" onClick={() => setDetailId(o.party_id)}>
              详情
            </Button>
          </div>
        ),
      },
    ],
    [can],
  );

  async function exportCsv() {
    if (!rows.length) {
      toast.error("当前筛选条件下没有代发组织");
      return;
    }
    await exportCsvFile({
      filename: csvName(`代发组织_${from}_${to}`),
      headers: ["组织全称", "档案编号", "乡镇", "村", "有效签约户数", "待付粮款元", "待付单数", "期间已付元", "收款账户尾号", "状态"],
      rows: rows.map((o) => [o.name, o.code, o.township ?? "", o.village ?? "", o.contract_count, o.pending_fen / 100, o.pending_count, o.paid_fen / 100, o.account_tail ?? "", DISBURSEMENT_ORG_STATUS[o.status].label]),
      unit: "行代发组织",
    });
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="代发组织"
        description={`启用了代发资格 ${rows.length} 家 · 在册签约 ${totals.contracts} 户 · 待付 ${money(totals.pending, false)} · ${from} ~ ${to} 已付 ${money(totals.paid, false)}`}
        actions={
          <>
            <Button size="sm" variant="outline" onClick={exportCsv} disabled={!rows.length || !can("data.export")}>
              <DownloadIcon />
              导出
            </Button>
            <Button size="sm" disabled={!can("disburse.org")} onClick={() => setEnableOpen(true)}>
              <PlusIcon />
              启用代发资格
            </Button>
          </>
        }
      />

      <div className={PAGE_CARD}>
        <div className="flex flex-col gap-4">
          {reconcile.length > 0 && (
            <CallOut tone="warning" title={`存量待核对：${reconcile.length} 户还挂着旧「默认代收方式」，库里查不到签约依据`}>
              旧默认值、同名文本与历史收款记录都不能证明签过约。逐户确认协议生效日后再付款，避免静默改成本人直付。
            </CallOut>
          )}
          {unbacked.length > 0 && (
            <CallOut tone="danger" title={`${unbacked.length} 张未清单据已指定组织却缺签约依据`}>
              这批由升级前的旧代收归集而来。请核对协议后补签，或在付款时重新确认收款方。
            </CallOut>
          )}

          <StatCardGrid>
            <StatCard label="启用中的组织" value={String(rows.filter((r) => r.status === "active").length)} unit="家" hint="资格与单位类型是两回事" />
            <StatCard label="在册签约户数" value={String(totals.contracts)} unit="户" hint="按今天有效计，到期不改协议" />
            <StatCard label="受托待付" value={money(totals.pending, false)} unit="元" tone={totals.pending > 0 ? "warning" : "success"} hint={`${totals.pendingCount} 张单，只数已指定组织的`} />
            <StatCard label="期间已付" value={money(totals.paid, false)} unit="元" hint="按实际收款方与付款时间统计" />
          </StatCardGrid>

          <div className="filter-bar flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <InlineField label="统计期间" className="w-80">
              <DateRangePicker value={{ from, to }} onChange={(f, t) => { setFrom(f); setTo(t); }} className={bareControl} />
            </InlineField>
            <InlineField label="乡镇" className="w-40">
              <Choose
                aria-label="乡镇"
                className={bareControl}
                value={township === "" ? ALL : township}
                onChange={(v) => { setTownship(v === ALL ? "" : v); setVillage(""); }}
                options={[{ value: ALL, label: "全部" }, ...townships.map((t) => ({ value: t, label: t }))]}
              />
            </InlineField>
            <InlineField label="村" className="w-40">
              <Choose
                aria-label="村"
                className={bareControl}
                value={village === "" ? ALL : village}
                onChange={(v) => setVillage(v === ALL ? "" : v)}
                options={[{ value: ALL, label: "全部" }, ...villages.map((v) => ({ value: v, label: v }))]}
              />
            </InlineField>
            <InlineField label="资格状态" className="w-36">
              <Choose
                aria-label="资格状态"
                className={bareControl}
                value={status === "" ? ALL : status}
                onChange={(v) => setStatus(v === ALL ? "" : v)}
                options={[
                  { value: ALL, label: "启用中" },
                  { value: "disabled", label: "已停用" },
                  { value: "all", label: "全部" },
                ]}
              />
            </InlineField>
            <InlineField label="关键字" className="min-w-[16rem] flex-1">
              <Input value={kw} onChange={(e) => setKw(e.target.value)} placeholder="全称 / 档案编号 / 村，即时过滤" className={bareControl} />
            </InlineField>
          </div>

          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(o) => String(o.party_id)}
            loading={isPending}
            empty={
              <EmptyState
                title="还没有代发组织"
                description="从已有单位启用代发资格即可开始签约；组织与农户单位共用一份档案，账户只在档案里维护。"
                action={can("disburse.org") ? <Button size="sm" onClick={() => setEnableOpen(true)}><PlusIcon />启用代发资格</Button> : undefined}
              />
            }
            toolbar={<span className="text-xs text-muted-foreground">「待付粮款」只统计已指定该组织的单据；有约但未指定的算待确认，不计入任何组织的待付。</span>}
          />

          {reconcile.length > 0 && <ReconcilePanel rows={reconcile} onDone={refresh} />}
        </div>
      </div>

      {detailId != null && <OrgDetailDialog partyId={detailId} onClose={() => setDetailId(null)} onPay={(id) => { setDetailId(null); setPayFor(id); }} canManage={can("disburse.org")} canContract={can("disburse.contract")} />}
      <OrgPayDialog open={payFor != null} onClose={() => setPayFor(null)} orgPartyId={payFor} onPaid={refresh} />
      <EnableOrgDialog open={enableOpen} onClose={() => setEnableOpen(false)} onDone={() => { refresh(); setEnableOpen(false); }} />

      {/* 操作栏「新增签约」：与详情里的是同一个组件，只是少绕一步——定死组织、当场挑农户建约 */}
      {contractFor != null && (
        <ContractDialog orgPartyId={contractFor} onClose={() => setContractFor(null)} onDone={refresh} />
      )}
    </div>
  );
}

/** 存量核对面板：按组织分组列出待确认农户，给一个统一的生效日批量建约 */
function ReconcilePanel({ rows, onDone }: { rows: Awaited<ReturnType<typeof api.contractReconcilePending>>; onDone: () => void }) {
  const can = useSession((s) => s.can);
  const [effective, setEffective] = useState(todayISO());
  const confirm = useMutation({
    mutationFn: () =>
      api.reconcileConfirm({
        items: rows.map((r) => ({ farmer_party_id: r.party_id, org_party_id: r.org_party_id, effective_date: effective })),
      }),
    onSuccess: (res) => {
      toast.success(`已确认 ${res.created} 户签约${res.skipped.length ? `，跳过 ${res.skipped.length} 户（${res.skipped[0].reason}）` : ""}`);
      onDone();
    },
    onError: reportError,
  });
  const groups = useMemo(() => {
    const map = new Map<string, typeof rows>();
    for (const r of rows) (map.get(r.org_name) ?? map.set(r.org_name, []).get(r.org_name)!).push(r);
    return [...map.entries()];
  }, [rows]);

  return (
    <div className="flex flex-col gap-2">
      <SectionTitle
        extra={
          <span className="flex items-center gap-2">
            <Input className={cn(bareControl, "h-7 w-36")} type="date" value={effective} onChange={(e) => setEffective(e.target.value)} aria-label="统一生效日" />
            <Button size="xs" disabled={!can("disburse.contract") || confirm.isPending} onClick={() => confirm.mutate()}>
              {confirm.isPending ? "确认中…" : `批量确认 ${rows.length} 户`}
            </Button>
          </span>
        }
      >
        存量待核对
      </SectionTitle>
      {groups.map(([name, list]) => (
        <div key={name} className="text-xs text-muted-foreground">
          <b className="text-foreground">{name}</b>：{list.map((r) => r.name).join("、")}（未清 {money(list.reduce((n, r) => n + r.unpaid_fen, 0))}）
        </div>
      ))}
    </div>
  );
}

/** 从已有单位启用代发资格。新建单位仍走「农户单位」档案页——一份档案两个用途，不做第二套录入。 */
function EnableOrgDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [kw, setKw] = useState("");
  const [partyId, setPartyId] = useState<number | null>(null);
  const [township, setTownship] = useState("");
  const [village, setVillage] = useState("");
  const [remark, setRemark] = useState("");
  const { data: parties = [] } = useQuery({ queryKey: ["parties-for-org", kw], queryFn: () => api.listParties(kw, "all"), enabled: open });
  const { data: orgs = [] } = useQuery({ queryKey: ["disbursement-org-options"], queryFn: () => api.disbursementOrgOptions(), enabled: open });
  const enable = useMutation({
    mutationFn: () => api.disbursementOrgEnable({ party_id: partyId!, township: township || null, village: village || null, remark: remark || null }),
    onSuccess: (o) => {
      toast.success(`已启用「${o.name}」的代发资格`);
      onDone();
    },
    onError: reportError,
  });
  const enabled = new Set(orgs.map((o) => o.party_id));
  const picked = parties.find((p) => p.id === partyId);

  return (
    <Dialog open={open} onOpenChange={(v) => (v ? null : onClose())}>
      <DialogContent className="max-w-2xl gap-4">
        <DialogHeader>
          <DialogTitle>启用代发资格</DialogTitle>
          <DialogDescription>组织与农户单位共用一份档案：全称、开户行、户名、账号都在档案里维护，这里只挂资格与地区。</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <Label className="text-xs">
            查找单位
            <Input value={kw} onChange={(e) => setKw(e.target.value)} placeholder="按全称或档案编号搜" className={bareControl} />
          </Label>
          <Label className="text-xs">
            选择单位
            <Choose
              aria-label="选择单位"
              className={bareControl}
              value={partyId == null ? ALL : String(partyId)}
              onChange={(v) => setPartyId(v === ALL ? null : Number(v))}
              options={[
                { value: ALL, label: "请选择" },
                ...parties.filter((p) => !enabled.has(p.id)).map((p) => ({ value: String(p.id), label: `${p.name}（${p.code}）` })),
              ]}
            />
          </Label>
          {picked && !picked.bank_account ? (
            <p className="text-xs text-warning">该档案没有登记银行账号。签约不受影响，但银行转账登记付款前要先补档案账号。</p>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <Label className="text-xs">
              乡镇
              <Input value={township} onChange={(e) => setTownship(e.target.value)} placeholder="如 西华街道" className={bareControl} />
            </Label>
            <Label className="text-xs">
              村
              <Input value={village} onChange={(e) => setVillage(e.target.value)} placeholder="如 三桥村" className={bareControl} />
            </Label>
          </div>
          <Label className="text-xs">
            备注
            <Input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="协议签订情况，选填" className={bareControl} />
          </Label>
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={partyId == null || enable.isPending} onClick={() => enable.mutate()}>启用</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 组织详情：基本资料 / 签约农户 / 待付粮款 / 付款记录 四个分区，两个入口改的是同一条关系 */
function OrgDetailDialog({ partyId, onClose, onPay, canManage, canContract }: { partyId: number; onClose: () => void; onPay: (id: number) => void; canManage: boolean; canContract: boolean }) {
  const can = useSession((s) => s.can);
  const [includeHistory, setIncludeHistory] = useState(false);
  const [contractFor, setContractFor] = useState<number | null>(null);
  const [disablePrompt, setDisablePrompt] = useState<string | null>(null);
  const [disableReason, setDisableReason] = useState("");
  const [editProfile, setEditProfile] = useState(false);
  const [editQual, setEditQual] = useState(false);
  const client = useQueryClient();
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["disbursement-org", partyId] });
    void client.invalidateQueries({ queryKey: ["disbursement-org-contracts", partyId] });
    void client.invalidateQueries({ queryKey: ["disbursement-org-pending", partyId] });
    void client.invalidateQueries({ queryKey: ["disbursement-org-batches", partyId] });
    void client.invalidateQueries({ queryKey: ["disbursement-orgs"] });
    void client.invalidateQueries({ queryKey: ["disbursement-org-options"] });
    void client.invalidateQueries({ queryKey: ["parties"] });
    void client.invalidateQueries({ queryKey: ["audits"] });
  };
  const { data: org } = useQuery({ queryKey: ["disbursement-org", partyId], queryFn: () => api.disbursementOrgGet(partyId) });
  // 地址/开户行/账号都挂在 party 档案上（组织与农户单位共用一份档案）——这里读同一份，不另设第二套
  const { data: party } = useQuery({ queryKey: ["party", partyId], queryFn: () => api.getParty(partyId) });
  const { data: allParties = [] } = useQuery({ queryKey: ["parties"], queryFn: () => api.listParties("", "all"), enabled: editProfile });
  const { data: contracts = [] } = useQuery({
    queryKey: ["disbursement-org-contracts", partyId, includeHistory],
    queryFn: () => api.disbursementOrgContracts(partyId, includeHistory),
  });
  const { data: pending } = useQuery({ queryKey: ["disbursement-org-pending", partyId], queryFn: () => api.disbursementOrgPending(partyId) });
  const { data: batches = [] } = useQuery({ queryKey: ["disbursement-org-batches", partyId], queryFn: () => api.disbursementOrgBatches(partyId) });
  const toggleStatus = useMutation({
    mutationFn: (arg: { next: "active" | "disabled"; force: boolean; reason?: string | null }) =>
      api.disbursementOrgStatus({ party_id: partyId, status: arg.next, force: arg.force, reason: arg.reason ?? null }),
    onSuccess: (o) => {
      toast.success(`「${o.name}」代发资格已${o.status === "active" ? "启用" : "停用"}`);
      setDisablePrompt(null);
      setDisableReason("");
      refresh();
    },
    onError: (err, arg) => {
      // 停用先按「不强制」探测：仍有有效签约 / 未清单据时后端会摆出明细，这里转成二次确认，绝不默认强制。
      if (arg.next === "disabled" && !arg.force) setDisablePrompt(String(err));
      else reportError(err);
    },
  });

  if (!org) {
    return (
      <Dialog open onOpenChange={(v) => (v ? null : onClose())}>
        <DialogContent><DialogHeader><DialogTitle>加载中…</DialogTitle></DialogHeader></DialogContent>
      </Dialog>
    );
  }
  // 提前取值：给后面的导出闭包用，免得在闭包里再判一次空
  const orgName = org.name;
  // 分户清单导出必须定义在 return 之前：组件一旦 return，return 之后的 const 永不初始化（TDZ），
  // 原先误写在 return 之后，点导出会抛 ReferenceError。
  const drillDown = async (no: string, isBatch: boolean) => {
    const list = await api.disbursementBreakdown(no, isBatch);
    if (!list.length) {
      toast.error("这份汇总单没有分户明细");
      return;
    }
    await exportCsvFile({
      filename: csvName(`代发分户清单_${orgName}_${no}`),
      headers: ["付款时间", "农户姓名", "农户编号", "结算单号", "本次分摊元", "该单剩余元", "实际收款方", "支付方式", "交易流水", "汇总付款单号"],
      rows: list.map((r) => [r.paid_at, r.party_name, r.party_code, r.settle_no, r.amount_fen / 100, r.remaining_fen / 100, r.payee_name, r.method_name, r.trade_no ?? "", r.batch_no ?? ""]),
      unit: "行分户明细",
    });
  };

  return (
    <Dialog open onOpenChange={(v) => (v ? null : onClose())}>
      <DialogContent className="max-h-[92vh] w-[min(96vw,72rem)] max-w-none gap-4 overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Building2Icon className="size-4 text-muted-foreground" />
            {org.name}
            <ToneBadge tone={DISBURSEMENT_ORG_STATUS[org.status].tone}>{DISBURSEMENT_ORG_STATUS[org.status].label}</ToneBadge>
          </DialogTitle>
          <DialogDescription>
            有效签约 {org.contract_count} 户 · 待付 {money(org.pending_fen)} · 已付 {money(org.paid_fen)} · 自营未清 {money(org.own_unpaid_fen)}
          </DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="info" className="gap-3">
          <TabsList variant="line" className="h-auto max-w-full flex-wrap justify-start">
            <TabsTrigger value="info" className="flex-none text-xs">基本资料</TabsTrigger>
            <TabsTrigger value="farmers" className="flex-none text-xs">签约农户 {contracts.length}</TabsTrigger>
            <TabsTrigger value="pending" className="flex-none text-xs">待付粮款 {pending?.designated.length ?? 0}</TabsTrigger>
            <TabsTrigger value="paid" className="flex-none text-xs">付款记录 {batches.length}</TabsTrigger>
          </TabsList>

          <TabsContent value="info" className="flex flex-col gap-4">
            <InfoGrid
              cols={3}
              items={[
                { label: "组织全称", value: org.name },
                { label: "档案编号", value: <span className="tnum">{org.code || "—"}</span> },
                { label: "单位类型", value: org.party_type },
                { label: "乡镇 / 村", value: [org.township, org.village].filter(Boolean).join(" · ") || "未填" },
                { label: "地址", value: orDash(party?.address) },
                { label: "银行户名", value: org.bank_account_name || org.name },
                { label: "开户行", value: org.bank_name || "未登记" },
                { label: "收款账户", value: <span className="tnum">{org.account_tail ? `尾号 ${org.account_tail}` : "未登记"}</span> },
                { label: "启用时间", value: dateTime(org.created_at) },
                { label: "备注", value: orDash(org.remark) },
              ]}
            />
            <CallOut tone="info" title="账户与资格分开维护">
              地址、开户行、账号点「编辑档案」（与农户单位同一份数据，两个入口不会各说各话）；乡镇、村、备注点「编辑地区/备注」。
              停用前会先摆出有效签约与未清单据，避免未清款无处处理。
            </CallOut>
            <div className="flex flex-wrap gap-2">
              {canManage && (
                <Button size="sm" variant="outline" onClick={() => setEditQual(true)}>
                  <PencilIcon />
                  编辑地区/备注
                </Button>
              )}
              {canManage && party && (
                <Button size="sm" variant="outline" onClick={() => setEditProfile(true)}>
                  <PencilIcon />
                  编辑档案（地址/开户行/账号）
                </Button>
              )}
              {canManage && org.status === "active" && !disablePrompt && (
                <Button size="sm" variant="outline" disabled={toggleStatus.isPending} onClick={() => toggleStatus.mutate({ next: "disabled", force: false })}>
                  <UnlinkIcon />
                  停用代发资格
                </Button>
              )}
              {canManage && org.status === "disabled" && (
                <Button size="sm" variant="outline" disabled={toggleStatus.isPending} onClick={() => toggleStatus.mutate({ next: "active", force: false })}>
                  重新启用
                </Button>
              )}
              <Button size="sm" disabled={!pending?.designated.length} onClick={() => onPay(partyId)}>
                按组织汇总付款
              </Button>
            </div>
            {disablePrompt && (
              <CallOut tone="warning" title="停用前请先处理这些">
                <p className="text-xs text-muted-foreground">{disablePrompt}</p>
                <div className="mt-2 flex flex-col gap-2">
                  <input
                    className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
                    placeholder="强制停用必须写原因（事后核对用）"
                    value={disableReason}
                    onChange={(e) => setDisableReason(e.target.value)}
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={() => { setDisablePrompt(null); setDisableReason(""); }}>取消</Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={!disableReason.trim() || toggleStatus.isPending}
                      onClick={() => toggleStatus.mutate({ next: "disabled", force: true, reason: disableReason.trim() })}
                    >
                      仍要强制停用
                    </Button>
                  </div>
                </div>
              </CallOut>
            )}
          </TabsContent>

          <TabsContent value="farmers" className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <input type="checkbox" checked={includeHistory} onChange={(e) => setIncludeHistory(e.target.checked)} />
                含已终止（解约/换签历史）
              </label>
              {canContract && <Button size="xs" onClick={() => setContractFor(-1)}>新增签约</Button>}
            </div>
            <DataTable
              dense
              rows={contracts}
              rowKey={(c) => String(c.id)}
              columns={[
                { key: "f", header: "农户", cell: (c) => <QuickDetailLink type="party" id={c.farmer_party_id}>{c.farmer_name}</QuickDetailLink>, sortValue: (c) => c.farmer_name },
                { key: "code", header: "编号", cell: (c) => <span className="tnum text-xs">{c.farmer_code}</span> },
                { key: "span", header: "有效期", cell: (c) => <span className="tnum text-xs">{c.effective_date} ~ {c.expiry_date ?? "长期"}</span>, sortValue: (c) => c.effective_date },
                { key: "no", header: "协议编号", cell: (c) => <span className="text-xs">{orDash(c.agreement_no)}</span> },
                { key: "state", header: "状态", cell: (c) => <ToneBadge tone={STATE[c.state].tone}>{STATE[c.state].label}</ToneBadge>, sortValue: (c) => c.state },
                { key: "pend", header: "该户待付", align: "right", cell: (c) => <span className="tnum">{money(c.pending_fen)}</span>, sortValue: (c) => c.pending_fen },
                { key: "reason", header: "终止依据", cell: (c) => <span className="text-xs text-muted-foreground">{orDash(c.terminate_reason)}</span> },
                { key: "who", header: "经办", cell: (c) => <span className="text-xs">{c.created_by_name}</span> },
              ]}
              empty={<p className="py-6 text-center text-sm text-muted-foreground">还没有农户与这家组织签约。未签约的户照常售粮结清，不受影响。</p>}
            />
          </TabsContent>

          <TabsContent value="pending" className="flex flex-col gap-3">
            <PendingTable title="已指定本组织的待付粮款" rows={pending?.designated ?? []} note="这些计入组织待付" />
            <PendingTable title="有约未指定（待确认）" rows={pending?.suggest ?? []} note="不计入任何组织的待付，付款时确认收款方" />
          </TabsContent>

          <TabsContent value="paid" className="flex flex-col gap-3">
            <DataTable
              dense
              rows={batches}
              rowKey={(b) => b.batch_no ?? b.pay_no_first}
              columns={[
                { key: "at", header: "付款时间", cell: (b) => <span className="tnum text-xs">{dateTime(b.paid_at)}</span>, sortValue: (b) => b.paid_at },
                { key: "batch", header: "汇总付款单", cell: (b) => <span className="tnum text-xs">{b.batch_no ?? `${b.pay_no_first}（单票）`}</span> },
                { key: "amount", header: "金额", align: "right", cell: (b) => <span className="tnum text-success">{money(b.total_fen)}</span>, sortValue: (b) => b.total_fen, footer: (l) => <span className="tnum">{money(l.reduce((n, x) => n + x.total_fen, 0))}</span> },
                { key: "parties", header: "户数 / 单数", align: "right", cell: (b) => <span className="tnum">{b.party_count} / {b.settle_count}</span> },
                { key: "method", header: "渠道", cell: (b) => <span className="text-xs">{b.method_name}</span> },
                { key: "tail", header: "账户尾号", cell: (b) => <span className="tnum text-xs">{b.account_tail ?? "—"}</span> },
                { key: "trade", header: "交易流水", cell: (b) => <span className="tnum text-xs">{orDash(b.trade_no)}</span> },
                {
                  key: "drill",
                  header: "分户清单",
                  cell: (b) => (
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label="导出这份汇总单的分户清单"
                      disabled={!can("data.export")}
                      onClick={() => void drillDown(b.batch_no ?? b.pay_no_first, b.batch_no != null)}
                    >
                      <DownloadIcon />
                    </Button>
                  ),
                },
              ]}
              empty={<p className="py-6 text-center text-sm text-muted-foreground">还没有向这家组织付过粮款。</p>}
            />
            <p className="text-xs text-muted-foreground">
              这里只到「粮站付给组织」为止。组织是否已把钱发到户、发多少，需要回执登记后才有记录——
              没有回执时既不能说农户已收到，也不能说没收到。
            </p>
          </TabsContent>
        </Tabs>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>关闭</Button>
        </DialogFooter>
      </DialogContent>

      {contractFor !== null && (
        <ContractDialog orgPartyId={partyId} onClose={() => setContractFor(null)} onDone={refresh} />
      )}
      {editQual && <OrgQualEditDialog org={org} onClose={() => setEditQual(false)} onSaved={refresh} />}
      {editProfile && party && (
        <PartyFormDialog
          open
          onOpenChange={(v) => (v ? null : setEditProfile(false))}
          initial={formOf(party)}
          parties={allParties}
          subject="代发组织"
          types={[party.party_type]}
          onSaved={() => refresh()}
        />
      )}
    </Dialog>
  );
}

/** 编辑代发组织的资格相关字段（乡镇/村/备注）——地址与账户走「编辑档案」（PartyFormDialog），两处不重复 */
function OrgQualEditDialog({ org, onClose, onSaved }: { org: DisbursementOrg; onClose: () => void; onSaved: () => void }) {
  const [township, setTownship] = useState(org.township ?? "");
  const [village, setVillage] = useState(org.village ?? "");
  const [remark, setRemark] = useState(org.remark ?? "");
  const save = useMutation({
    mutationFn: () => api.disbursementOrgUpdate({ party_id: org.party_id, township: township || null, village: village || null, remark: remark || null }),
    onSuccess: (o) => {
      toast.success(`已更新「${o.name}」的地区/备注`);
      onSaved();
      onClose();
    },
    onError: reportError,
  });
  return (
    <Dialog open onOpenChange={(v) => (v ? null : onClose())}>
      <DialogContent className="max-w-md gap-4">
        <DialogHeader>
          <DialogTitle>编辑地区/备注</DialogTitle>
          <DialogDescription>{org.name}（{org.code}）。地址、开户行、账号请在「编辑档案」维护；这里只改资格相关的地区与备注。</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <Label className="text-xs">
            乡镇
            <Input value={township} onChange={(e) => setTownship(e.target.value)} placeholder="如 西华街道" className={bareControl} />
          </Label>
          <Label className="text-xs">
            村
            <Input value={village} onChange={(e) => setVillage(e.target.value)} placeholder="如 三桥村" className={bareControl} />
          </Label>
        </div>
        <Label className="text-xs">
          备注
          <Input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="协议签订情况等，选填" className={bareControl} />
        </Label>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? "保存中…" : "保存"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PendingTable({ title, rows, note }: { title: string; rows: OrgPendingRow[]; note: string }) {
  return (
    <div className="flex flex-col gap-2">
      <SectionTitle extra={<span className="text-xs text-muted-foreground">{note}</span>}>{title}</SectionTitle>
      <DataTable
        dense
        rows={rows}
        rowKey={(r) => r.settle_no}
        columns={[
          { key: "f", header: "售粮人", cell: (r) => <QuickDetailLink type="party" id={r.party_id}>{r.party_name}</QuickDetailLink>, sortValue: (r) => r.party_name },
          { key: "s", header: "结算单号", cell: (r) => <QuickDetailLink type="settlement" id={r.settle_no} className="tnum text-xs">{r.settle_no}</QuickDetailLink> },
          { key: "date", header: "业务日", cell: (r) => <span className="tnum text-xs">{r.business_date}</span>, sortValue: (r) => r.business_date },
          { key: "payable", header: "应付", align: "right", cell: (r) => <span className="tnum">{money(r.payable_fen)}</span>, sortValue: (r) => r.payable_fen },
          { key: "unpaid", header: "尚欠", align: "right", cell: (r) => <span className="tnum text-warning">{money(r.unpaid_fen)}</span>, sortValue: (r) => r.unpaid_fen, footer: (l) => <span className="tnum">{money(l.reduce((n, x) => n + x.unpaid_fen, 0))}</span> },
          { key: "basis", header: "签约依据", cell: (r) => <ToneBadge tone={(BASIS[r.basis] ?? BASIS.none).tone}>{(BASIS[r.basis] ?? BASIS.none).label}</ToneBadge> },
        ]}
        empty={<p className="py-6 text-center text-sm text-muted-foreground">没有。</p>}
      />
    </div>
  );
}
