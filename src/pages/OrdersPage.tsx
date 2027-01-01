/**
 * 磅单中心（05 §3 `/orders`）。
 *
 * 列表是磅房被查最多的界面，所以筛选条件全部进 URL 之外的本地状态即可，
 * 但合计行必须与筛选同源（mock 层的 summary 与列表同一趟扫描算出，
 * 真实实现是同一条 SQL 的窗口函数，见 03 §9 索引说明）。
 *
 * 手录来源的行整行淡黄底 + 「手录」徽章：颜色不是唯一提示，
 * 黑白打印时徽章文字仍然在（05 §6.2）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { DownloadIcon, FileDownIcon, PrinterIcon, SearchIcon, SlidersHorizontalIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { runningInTauri } from "@/lib/native";
import { ordersApi, type OrderImportPreview, type OrderImportReport } from "@/lib/orders-native";
import type { OrderRow } from "@/mock/api";
import type { OrderFilters } from "@/mock/types";
import type { OrderStatus, PaymentStatus, WeightSource } from "@/lib/constants";
import { searchKeyword } from "@/lib/ticket-code";
import { ORDER_STATUS, PARTY_TYPE, PAYMENT_STATUS, WEIGHT_SOURCE, OPEN_STATUSES } from "@/lib/constants";
import { money, orDash, priceNumber, shiftDay, toKg, toYuanPerKg, todayISO, weight, varietyLabel } from "@/lib/format";
import { csvName } from "@/lib/csv";
import { exportCsvFile, openSavedFile } from "@/lib/export-csv";
import { useStaffNames, useVarieties, useVarietyGrades, useAllVarietyGrades, useCustomFields, useCustomFieldValueRows } from "@/hooks/useLookups";
import { customFieldCsvHeader, formatCustomFieldBareValue, formatCustomFieldValue } from "@/lib/custom-fields";
import { useHotkey } from "@/hooks/useHotkey";
import { actorId, useSession } from "@/store/session";
import { ALL, Choose } from "@/components/business/Choose";
import { DataTable, type Column } from "@/components/ui/data-table";
import { OrderStatusBadge, PaymentStatusBadge, WeightSourceBadge } from "@/components/business/badges";
import { IdCardText } from "@/components/business/IdCardText";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { EmptyState, PAGE_CARD, PageHeader } from "@/components/business/layout";
import { InlineField, bareControl } from "@/components/business/InlineField";
import { useQuickDetail } from "@/components/business/quickDetail";
import { cn } from "cn";

/** 默认只显示磅员天天要看的列，其余收进「列」下拉，1280 px 才放得下 */
const OPTIONAL_COLS = ["party_type", "grade", "id_card", "gross", "tare", "deduct", "goods"] as const;
type OptionalCol = (typeof OPTIONAL_COLS)[number];

/** 附加列在序列中的插入位（键 = 落在哪一列之后），保证勾选顺序不抖动 */
type Slot = { col: Column<OrderRow>; opt?: OptionalCol };

export function OrdersPage() {
  const navigate = useNavigate();
  const can = useSession((s) => s.can);
  const names = useStaffNames();
  const { data: varieties = [] } = useVarieties();

  /** 售粮人自定义字段：定义 + 已填值，铺成磅单表的附加列 */
  const { data: partyFields = [] } = useCustomFields("party");
  const { data: partyFieldValues = [] } = useCustomFieldValueRows("party");
  const [showCf, setShowCf] = useState<Record<number, boolean>>({});
  /** field_id → 定义，只取启用的、按 sort_order */
  const activePartyFields = useMemo(
    () => partyFields.filter((f) => f.is_active === 1).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
    [partyFields],
  );
  /** party_id → (field_id → value_text) */
  const cfValueIndex = useMemo(() => {
    const m = new Map<number, Map<number, string>>();
    for (const r of partyFieldValues) {
      let inner = m.get(r.entity_id);
      if (!inner) { inner = new Map(); m.set(r.entity_id, inner); }
      inner.set(r.field_id, r.value_text);
    }
    return m;
  }, [partyFieldValues]);

  // 「类别」下拉候选 = 现有商品的 category 去重（每个选项都筛得到行，不列字典里没被任何商品用的空类）。
  // 与「商品」是父级 / 叶子的关系：先按类别收窄，再按商品定位。
  const categories = useMemo(() => {
    const s = new Set<string>();
    for (const v of varieties) {
      const c = (v.category ?? "").trim();
      if (c) s.add(c);
    }
    return [...s].sort();
  }, [varieties]);

  const [filters, setFilters] = useState<OrderFilters>({
    dateFrom: shiftDay(todayISO(), -6),
    dateTo: todayISO(),
    status: "all",
    varietyId: "all",
    category: "all",
    grade: "all",
    paymentStatus: "all",
    weightSource: "all",
    keyword: "",
    pageSize: 2000,
  });

  /**
   * 「等级」下拉候选（质检字段，磅单中心新增）：等级字典按商品各定一套（§9.29），
   * 所以候选跟着「商品」走——选了商品就列该商品的启用等级；没选商品就列全部商品
   * 启用等级的名字去重（同名跨商品合并成一个选项，磅单 grade 存的就是名字文本）。
   */
  const selectedVarietyId = typeof filters.varietyId === "number" ? filters.varietyId : null;
  const { data: gradesOfVariety } = useVarietyGrades(selectedVarietyId);
  const { data: gradesAll = [] } = useAllVarietyGrades();
  const gradeOptions = useMemo(() => {
    const source = selectedVarietyId != null ? gradesOfVariety ?? [] : gradesAll;
    const seen = new Set<string>();
    const out: { value: string; label: string }[] = [];
    for (const g of source) {
      if (g.is_active === 1 && !seen.has(g.name)) {
        seen.add(g.name);
        out.push({ value: g.name, label: g.name });
      }
    }
    return out;
  }, [selectedVarietyId, gradesOfVariety, gradesAll]);

  const [kw, setKw] = useState("");
  /**
   * 「代发组织」查询项：候选 = 启用中的代发组织（与「代发组织」页的简表同一取数口）。
   * 筛的是磅单归属的代发组织（票面 agency_payee_name 同一口径）：已结算看结算单收款组织，
   * 未结算看该户生效签约/默认代发方式——站长拿它把某村代发范围内的磅单一次筛出来对账。
   */
  const { data: agencyOrgs = [] } = useQuery({
    queryKey: ["disbursement-org-options"],
    queryFn: () => api.disbursementOrgOptions(),
    staleTime: 300_000,
  });
  const [show, setShow] = useState<Record<OptionalCol, boolean>>({
    party_type: false,
    grade: false,
    id_card: false,
    gross: true,
    tare: true,
    deduct: false,
    goods: false,
  });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchOpen, setBatchOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const importBusyRef = useRef(false);
  const [importReport, setImportReport] = useState<OrderImportReport | null>(null);
  /** 预览结果（只读校验）；确认导入前必须已有预览且全部行合法 */
  const [importPreview, setImportPreview] = useState<OrderImportPreview | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  /** 校验/导入失败时的错误说明（含逐行原因）；有值时留在导入弹窗里展示，不弹结果窗 */
  const [importError, setImportError] = useState<string | null>(null);
  const [templateBusy, setTemplateBusy] = useState(false);
  /** 物理删除待办：仅站长可见；已付款单要多一道勾选 + 更长原因 */
  const [deleteTarget, setDeleteTarget] = useState<OrderRow | null>(null);
  const [deleteReason, setDeleteReason] = useState("");
  const [confirmPaid, setConfirmPaid] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const query = useQuery({
    queryKey: ["orders", filters],
    queryFn: () => api.listOrders(filters),
  });
  const rows = query.data?.rows ?? [];
  const summary = query.data?.summary;

  const patch = (p: Partial<OrderFilters>) => setFilters((f) => ({ ...f, ...p }));

  /**
   * 提交关键字。本版的票面码就是票上那行单号（02 §F1.4），扫一下什么都不用改；这一层兜的是
   * 手上还没结完的**老纸**（上一版比号多两位、更早的带 `BH1:` 头，带着它们去 `LIKE` 就是
   * "扫了没反应"）与枪的回车后缀、全角数字，判据在 `lib/ticket-code::searchKeyword`。
   * 剥完把框里的字一起换成真正去查的那一串：所见即所查。手打的姓名、车牌过不了解析，原样不动。
   */
  const applyKeyword = () => {
    const k = searchKeyword(kw);
    setKw(k);
    patch({ keyword: k });
  };

  /**
   * 附加列不是「加在末尾」，而是插在语义相邻的位置：身份紧跟姓名、毛皮紧跟净重、
   * 货款紧跟应付，这样勾完不必再横向拖找。整列的显示条件收敛进 Slot.opt。
   */
  const allColumns = useMemo<Column<OrderRow>[]>(() => {
    const slots: Slot[] = [
      {
        col: { key: "order_no", header: "磅单号", cell: (r) => <span className="tnum font-medium">{r.order_no}</span>, sortValue: (r) => r.order_no },
      },
      { col: { key: "business_date", header: "业务日期", cell: (r) => <span className="tnum">{r.business_date}</span>, sortValue: (r) => r.business_date } },
      { col: { key: "party_name", header: "售粮人", cell: (r) => <span className="font-medium">{r.party_name}</span>, sortValue: (r) => r.party_name } },
      { opt: "party_type", col: { key: "party_type", header: "身份", cell: (r) => PARTY_TYPE[r.party_type] } },
      { opt: "id_card", col: { key: "id_card", header: "证号", cell: (r) => <IdCardText value={r.id_card_no} partyId={r.party_id} className="tnum text-muted-foreground" /> } },
      { col: { key: "variety_name", header: "商品", cell: (r) => varietyLabel(r.variety_name), sortValue: (r) => varietyLabel(r.variety_name) } },
      { opt: "grade", col: { key: "grade", header: "等级", cell: (r) => orDash(r.grade) } },
      { col: { key: "vehicle_no", header: "车牌", cell: (r) => <span className="tnum">{orDash(r.vehicle_no)}</span> } },
      {
        opt: "gross",
        col: {
          key: "gross",
          header: "毛重",
          align: "right",
          cell: (r) => <span className="tnum">{r.gross_weight_01kg == null ? "—" : weight(r.gross_weight_01kg)}</span>,
          sortValue: (r) => r.gross_weight_01kg,
        },
      },
      {
        opt: "tare",
        col: {
          key: "tare",
          header: "皮重",
          align: "right",
          cell: (r) => <span className="tnum">{r.tare_weight_01kg == null ? "—" : weight(r.tare_weight_01kg)}</span>,
          sortValue: (r) => r.tare_weight_01kg,
        },
      },
      {
        col: {
          key: "net",
          header: "净重",
          align: "right",
          cell: (r) => <span className="tnum">{weight(r.net_weight_01kg)}</span>,
          sortValue: (r) => r.net_weight_01kg,
          footer: () => <span className="tnum">{weight(summary?.net_01kg ?? 0)}</span>,
        },
      },
      {
        opt: "deduct",
        col: { key: "deduct", header: "扣重", align: "right", cell: (r) => <span className="tnum">{weight(r.deduct_total_01kg)}</span>, sortValue: (r) => r.deduct_total_01kg },
      },
      {
        col: {
          key: "settle",
          header: "结算重量",
          align: "right",
          cell: (r) => <span className="tnum">{weight(r.settlement_weight_01kg)}</span>,
          sortValue: (r) => r.settlement_weight_01kg,
          footer: () => <span className="tnum">{weight(summary?.settle_01kg ?? 0)}</span>,
        },
      },
      {
        col: {
          key: "price",
          header: "单价（元/公斤）",
          align: "right",
          cell: (r) => <span className="tnum">{priceNumber(r.price_fen_per_ton)}</span>,
          sortValue: (r) => r.price_fen_per_ton,
        },
      },
      {
        opt: "goods",
        col: {
          key: "goods",
          header: "粮款",
          align: "right",
          cell: (r) => <span className="tnum">{r.goods_amount_fen == null ? "—" : money(r.goods_amount_fen)}</span>,
          sortValue: (r) => r.goods_amount_fen,
        },
      },
      {
        // 人工费用（0064 费用引擎按 inbound+单据 id 汇总）：已确认合计常显，有待确认项时跟小字提示；
        // 悬停看逐项明细（收款对象 / 承担方 / 待确认），点「详情」里的「人工费用」面板可展开完整记录。
        col: {
          key: "fee",
          header: "人工费用",
          align: "right",
          cell: (r) => {
            const total = r.fee_total_fen ?? 0;
            const pending = r.fee_pending_count ?? 0;
            if (total <= 0 && pending === 0) return <span className="tnum text-muted-foreground">—</span>;
            return (
              <span className="tnum" title={r.fee_detail || undefined}>
                {total > 0 && money(total)}
                {pending > 0 && <span className={total > 0 ? "ml-1 text-[10px] text-warning" : "text-[10px] text-warning"}>待确认{pending}</span>}
              </span>
            );
          },
          sortValue: (r) => r.fee_total_fen ?? 0,
          footer: (rs) => <span className="tnum">{money(rs.reduce((s, r) => s + (r.fee_total_fen ?? 0), 0))}</span>,
        },
      },
      {
        col: {
          key: "payable",
          header: "应付",
          align: "right",
          cell: (r) => <span className="tnum font-medium">{money(r.payable_amount_fen)}</span>,
          sortValue: (r) => r.payable_amount_fen,
          footer: () => <span className="tnum">{money(summary?.payable_fen ?? 0)}</span>,
        },
      },
      { col: { key: "status", header: "状态", cell: (r) => <OrderStatusBadge status={r.status} />, sortValue: (r) => r.status } },
      { col: { key: "payment", header: "付款", cell: (r) => <PaymentStatusBadge status={r.payment_status} /> } },
      { col: { key: "source", header: "称重来源", cell: (r) => <WeightSourceBadge source={r.weight_source} /> } },
    ];
    /**
     * 操作列：详情抽屉 + 「重新称重」。
     *
     * 复称与工作台是同一件事——把这张单带回磅房工作台（`search.orderNo`），
     * 由 WeighPanel 走复称那一捕。但「重新称重」只在这张单**确实称过一次之后**才谈得上：
     * 没捕过毛重（草稿 / 已登记 / 已化验 / 待毛重）的是"还没上磅"，那该去工作台首次称重，
     * 不该在列表上伪装成"重称"。所以闸门是"开放态 且 毛重已落库"——
     * 与 `orders.rs::WEIGHABLE`、mock `OPEN_STATUSES` 同源的开放态，再收一道 `gross != null`。
     * 已结算 / 已付清 / 作废 / 拒收的单不能就地重称——那要走红冲 / 退回改重的授权链路，
     * 不在列表给快捷入口。权限只在界面挡（05 §5），真正落库仍由服务端 capture 校验。
     */
    const actionColumn: Column<OrderRow> = {
      key: "__actions",
      header: "操作",
      align: "right",
      /**
       * 钉死在最后：这张表把附加列全勾上时要横向滚两屏，「详情」是每一行都要点的，
       * 跟着滚走等于逼磅员每看一行先拖一次滚动条。pinRight 只负责钉住自己，
       * 位置仍由下面这条拼接顺序保证——它永远是数组最后一项。
       */
      pinRight: true,
      cell: (r) => (
        <div className="flex items-center justify-end gap-1">
          {OPEN_STATUSES.includes(r.status) && r.gross_weight_01kg != null && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-xs"
              title="带回磅房工作台复称"
              onClick={(e) => {
                e.stopPropagation();
                void navigate({ to: "/workstation", search: { orderNo: r.order_no } });
              }}
            >
              重新称重
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-xs"
            onClick={(e) => {
              e.stopPropagation();
              useQuickDetail.getState().open("order", r.order_no);
            }}
          >
            详情
          </Button>
          {can("order.delete") && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-xs text-destructive"
              title="物理删除磅单（仅站长，不可撤销）"
              onClick={(e) => {
                e.stopPropagation();
                setDeleteTarget(r);
                setDeleteReason("");
                setConfirmPaid(false);
              }}
            >
              <Trash2Icon />
              删除
            </Button>
          )}
        </div>
      ),
    };
    const cfCols: Column<OrderRow>[] = activePartyFields
      .filter((f) => showCf[f.id])
      .map((f) => ({
        key: `cf-${f.id}`,
        header: f.label,
        cell: (r) => {
          const text = formatCustomFieldValue(f, cfValueIndex.get(r.party_id)?.get(f.id));
          return <span className="block max-w-[10rem] truncate">{text === "" ? "—" : text}</span>;
        },
        sortValue: (r) => formatCustomFieldValue(f, cfValueIndex.get(r.party_id)?.get(f.id)),
      }));
    return [...slots.filter((s) => !s.opt || show[s.opt]).map((s) => s.col), ...cfCols, actionColumn];
  }, [show, showCf, activePartyFields, cfValueIndex, summary, navigate, can]);

  async function exportCsv() {
    if (rows.length === 0) {
      toast.error("当前筛选结果为空，没有可导出的行");
      return;
    }
    // 手机号、住址与档案自定义字段（如「所属村集体经济组织」）取导出这一刻的档案口径，
    // 与收购台账导出同源；自定义字段列按维护页 sort_order 全部导出（含停用字段的旧值）。
    const parties = await api.listParties("");
    const partyById = new Map(parties.map((p) => [p.id, p]));
    const cfFields = partyFields.slice().sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    const headers = ["磅单号", "业务日期", "售粮人", "手机号", "住址", ...cfFields.map(customFieldCsvHeader), "证号", "商品", "等级", "车牌", "仓房/货位", "毛重kg", "皮重kg", "净重kg", "扣重kg", "结算重量kg", "单价元/公斤", "粮款元", "扣款元", "人工费用元", "人工费用明细", "应付元", "已付元", "状态", "付款状态", "代发组织", "称重来源", "磅员", "制单时间"];
    const data = rows.map((r) => [
      r.order_no,
      r.business_date,
      r.party_name,
      partyById.get(r.party_id)?.phone ?? "",
      partyById.get(r.party_id)?.address ?? "",
      ...cfFields.map((f) => formatCustomFieldBareValue(f, cfValueIndex.get(r.party_id)?.get(f.id))),
      // 全号：这条 CSV 就是"迎检要完整证号"的出口（04 §3.3），落盘后由真库补一条 pii.read 留痕
      r.id_card_no,
      varietyLabel(r.variety_name),
      r.grade ?? "",
      r.vehicle_no ?? "",
      `${r.warehouse_name ?? ""}${r.slot_label ? `/${r.slot_label}` : ""}`,
      r.gross_weight_01kg == null ? "" : toKg(r.gross_weight_01kg),
      r.tare_weight_01kg == null ? "" : toKg(r.tare_weight_01kg),
      r.net_weight_01kg == null ? "" : toKg(r.net_weight_01kg),
      toKg(r.deduct_total_01kg),
      r.settlement_weight_01kg == null ? "" : toKg(r.settlement_weight_01kg),
      r.price_fen_per_ton == null ? "" : toYuanPerKg(r.price_fen_per_ton),
      r.goods_amount_fen == null ? "" : r.goods_amount_fen / 100,
      r.deduction_fee_fen / 100,
      // 人工费用：已确认费用合计（元）+ 逐项明细文本（含对象/承担方，待确认项也会在明细里标出）
      (r.fee_total_fen ?? 0) / 100,
      r.fee_detail ?? "",
      r.payable_amount_fen == null ? "" : r.payable_amount_fen / 100,
      r.paid_amount_fen / 100,
      ORDER_STATUS[r.status].label,
      PAYMENT_STATUS[r.payment_status].label,
      // 代发组织：与票面/「代发组织」筛选同一口径（已结算=结算单收款组织，未结算=生效签约/默认代发方式），
      // 后端在磅单行上现算带出；本单不经代发时留空
      r.agency_payee_name ?? "",
      WEIGHT_SOURCE[r.weight_source].label,
      names(r.weigher_id),
      r.registered_at.slice(0, 19).replace("T", " "),
    ]);
    await exportCsvFile({ filename: csvName(`磅单台账_${filters.dateFrom}_${filters.dateTo}`), headers, rows: data, piiEntity: "weigh_order" });
  }

  useHotkey("ctrl+e", exportCsv, { allowInInput: true });

  const batch = useMutation({
    mutationFn: async () => {
      const list = [...selected];
      for (const no of list) {
        await api.logPrint({
          doc_type: "weigh_order",
          doc_no: no,
          paper: "A4",
          printer_name: "HP LaserJet M403d",
          channel: "preview",
          is_reprint: true,
          operator_id: actorId(),
        });
      }
      return list.length;
    },
    onSuccess: (n) => {
      toast.success(`已按顺序送打 ${n} 张码单（补打，已记授权留痕）`);
      setSelected(new Set());
      setBatchOpen(false);
    },
    onError: () => toast.error("批量打印中断，已打印的张数在打印日志里可查"),
  });

  /** 第一步：只读预览，后端逐行校验并返回全部列；不写库、不建档、不取号 */
  async function runPreview(path: string) {
    if (importBusyRef.current) return;
    importBusyRef.current = true;
    setPreviewBusy(true);
    setImportError(null);
    setImportPreview(null);
    setPreviewPath(null);
    try {
      const preview = await ordersApi.previewOrdersExcel(path);
      setImportPreview(preview);
      setPreviewPath(path);
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      importBusyRef.current = false;
      setPreviewBusy(false);
    }
  }

  /** 第二步：确认导入。后端会重新全量校验并整批写入，任何失败都不留数据 */
  async function confirmImport() {
    if (importBusyRef.current || !previewPath || !importPreview || importPreview.invalid > 0) return;
    importBusyRef.current = true;
    setImportBusy(true);
    setImportError(null);
    try {
      const report = await ordersApi.importOrdersExcel(previewPath);
      setImportReport(report);
      setImportOpen(false);
      setDragOver(false);
      setImportPreview(null);
      setPreviewPath(null);
      await query.refetch();
      toast.success(`磅单导入完成：共 ${report.imported} 张，已全部写入`);
    } catch (e) {
      // 预览后文件被改动或写阶段冲突：清掉预览，要求重新校验
      setImportPreview(null);
      setPreviewPath(null);
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      importBusyRef.current = false;
      setImportBusy(false);
    }
  }

  /** 弹窗里点「选择文件」：原生文件框选 .xlsx 后先预览校验 */
  async function pickImportFile() {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({
        title: "选择磅单导入 Excel",
        multiple: false,
        filters: [{ name: "磅单导入模板", extensions: ["xlsx"] }],
      });
      if (typeof picked !== "string") return;
      await runPreview(picked);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * 弹窗打开期间接管系统拖拽：Tauri 把文件落点作为 webview 事件送进来，
   * HTML5 drop 在原生拖拽开启时收不到，所以监听 onDragDropEvent。
   * 只收 .xlsx，第一个命中文件先进入预览校验；监听失败不影响「选择文件」。
   */
  useEffect(() => {
    if (!importOpen || !runningInTauri()) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void (async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview");
        const off = await getCurrentWebview().onDragDropEvent((event) => {
          const p = event.payload;
          if (p.type === "enter" || p.type === "over") {
            setDragOver(true);
          } else if (p.type === "leave") {
            setDragOver(false);
          } else if (p.type === "drop") {
            setDragOver(false);
            if (importBusyRef.current) return;
            const xlsx = p.paths.find((f) => f.toLowerCase().endsWith(".xlsx"));
            if (!xlsx) {
              toast.error("只支持 .xlsx 文件，请按模板填写后拖入");
              return;
            }
            void runPreview(xlsx);
          }
        });
        if (disposed) off();
        else unlisten = off;
      } catch {
        /* 拖拽通道装不上时退回「选择文件」 */
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
      setDragOver(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importOpen]);

  /** 另存导入模板：模板字节在桌面程序里，选位置落盘后提示里可点开 */
  async function saveTemplate() {
    setTemplateBusy(true);
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const picked = await save({
        title: "保存磅单导入模板",
        defaultPath: "磅禾-磅单导入模板.xlsx",
        filters: [{ name: "Excel 工作簿", extensions: ["xlsx"] }],
      });
      if (typeof picked !== "string") return;
      const path = await ordersApi.saveImportTemplate(picked);
      toast.success(
        <>
          已保存磅禾-磅单导入模板{" "}
          <button
            type="button"
            className="break-all text-left underline underline-offset-2 hover:opacity-80"
            onClick={() => void openSavedFile(path)}
          >
            {path}
          </button>
        </>,
        { duration: 10_000 },
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setTemplateBusy(false);
    }
  }

  const deleteIsPaid = deleteTarget != null && (
    deleteTarget.payment_status === "paid"
    || deleteTarget.payment_status === "partial"
    || deleteTarget.paid_amount_fen > 0
  );
  const deleteMinLen = deleteIsPaid ? 12 : 6;
  const deleteReasonOk = [...deleteReason.trim()].length >= deleteMinLen;

  /** 物理删除：真库事务内级联清理并把删除前整行写进审计，界面只负责二次确认与反馈 */
  async function confirmDelete() {
    if (!deleteTarget || !deleteReasonOk || (deleteIsPaid && !confirmPaid)) return;
    setDeleteBusy(true);
    try {
      const report = await ordersApi.deleteOrder({
        order_no: deleteTarget.order_no,
        reason: deleteReason.trim(),
        confirm_paid: confirmPaid,
      });
      if (report) {
        const parts = [
          `称重轨迹 ${report.deleted_weigh_records} 条`,
          `化验 ${report.deleted_qc_reports} 张`,
          `结算单 ${report.deleted_settlements.length} 张`,
          `付款流水 ${report.deleted_payments} 笔`,
          `打印日志 ${report.deleted_print_logs} 条`,
        ];
        toast.success(`已物理删除 ${report.order_no}（${parts.join(" · ")}；审计保留删除前快照）`);
      } else {
        toast.error("磅单不存在或已被删除，请刷新列表");
      }
      setDeleteTarget(null);
      await query.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setDeleteBusy(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="进货台账"
        description={`共 ${query.data?.total ?? 0} 张 · 净重 ${weight(summary?.net_01kg ?? 0)} · 应付 ${money(summary?.payable_fen ?? 0)}`}
        actions={
          <>
            {runningInTauri() && can("order.create") && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setImportError(null);
                  setImportPreview(null);
                  setPreviewPath(null);
                  setImportOpen(true);
                }}
              >
                <UploadIcon />
                导入磅单
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={selected.size === 0 || !can("print")}
              onClick={() => setBatchOpen(true)}
            >
              <PrinterIcon />
              批量打印{selected.size > 0 ? `（${selected.size}）` : ""}
            </Button>
            <Button size="sm" variant="outline" onClick={exportCsv} disabled={rows.length === 0}>
              <DownloadIcon />
              导出（Ctrl+E）
            </Button>
          </>
        }
      />

      {/* 页面主体就是一张大白卡（PAGE_CARD，与 PageBody 同一常量），卡内不再分块包卡 */}
      <div className={cn(PAGE_CARD, "flex flex-col gap-3")}>
          <div className="filter-bar flex flex-wrap items-center gap-x-2.5 gap-y-2">
            <InlineField label="业务日期" className="w-72">
              <DateRangePicker
                value={{ from: filters.dateFrom ?? "", to: filters.dateTo ?? "" }}
                onChange={(f, t) => patch({ dateFrom: f, dateTo: t })}
                className={bareControl}
              />
            </InlineField>
            <InlineField label="状态" className="w-40">
              <Choose
                aria-label="状态"
                className={bareControl}
                value={filters.status ?? "all"}
                onChange={(v) => patch({ status: v as OrderStatus | "all" })}
                options={[{ value: "all", label: "全部" }, ...(Object.keys(ORDER_STATUS) as OrderStatus[]).map((k) => ({ value: k, label: ORDER_STATUS[k].label }))]}
              />
            </InlineField>
            <InlineField label="商品" className="w-40">
              <Choose
                aria-label="商品"
                className={bareControl}
                value={filters.varietyId === "all" || filters.varietyId == null ? ALL : String(filters.varietyId)}
                // 换商品时把等级一起清掉：等级字典按商品各定一套，留着旧商品的等级只会筛出空表
                onChange={(v) => patch({ varietyId: v === ALL ? "all" : Number(v), grade: "all" })}
                options={[{ value: ALL, label: "全部" }, ...varieties.map((v) => ({ value: String(v.id), label: v.name }))]}
              />
            </InlineField>
            <InlineField label="类别" className="w-40">
              <Choose
                aria-label="类别"
                className={bareControl}
                value={filters.category ?? "all"}
                onChange={(v) => patch({ category: v as string })}
                options={[{ value: "all", label: "全部" }, ...categories.map((c) => ({ value: c, label: c }))]}
              />
            </InlineField>
            <InlineField label="等级" className="w-40">
              <Choose
                aria-label="等级"
                className={bareControl}
                value={filters.grade ?? "all"}
                onChange={(v) => patch({ grade: v as string })}
                options={[{ value: "all", label: "全部" }, ...gradeOptions]}
              />
            </InlineField>
            {agencyOrgs.length > 0 && (
              <InlineField label="代发组织" className="w-52">
                <Choose
                  aria-label="代发组织"
                  className={bareControl}
                  value={filters.agencyOrgId === "all" || filters.agencyOrgId == null ? ALL : String(filters.agencyOrgId)}
                  onChange={(v) => patch({ agencyOrgId: v === ALL ? "all" : Number(v) })}
                  options={[{ value: ALL, label: "全部" }, ...agencyOrgs.map((o) => ({ value: String(o.party_id), label: o.name }))]}
                />
              </InlineField>
            )}
            <InlineField label="付款" className="w-40">
              <Choose
                aria-label="付款状态"
                className={bareControl}
                value={filters.paymentStatus ?? "all"}
                onChange={(v) => patch({ paymentStatus: v as PaymentStatus | "all" })}
                options={[{ value: "all", label: "全部" }, ...(Object.keys(PAYMENT_STATUS) as PaymentStatus[]).map((k) => ({ value: k, label: PAYMENT_STATUS[k].label }))]}
              />
            </InlineField>
            <InlineField label="称重来源" className="w-44">
              <Choose
                aria-label="称重来源"
                className={bareControl}
                value={filters.weightSource ?? "all"}
                onChange={(v) => patch({ weightSource: v as WeightSource | "all" })}
                options={[{ value: "all", label: "全部" }, ...(Object.keys(WEIGHT_SOURCE) as WeightSource[]).map((k) => ({ value: k, label: WEIGHT_SOURCE[k].label }))]}
              />
            </InlineField>
            <InlineField label="关键字" className="min-w-[16rem] flex-1">
              <Input
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") applyKeyword();
                }}
                placeholder="单号 / 姓名 / 证号后 4 位 / 车牌，回车查询"
                className={cn(bareControl, "text-sm")}
              />
            </InlineField>
            <Button size="sm" onClick={applyKeyword}>
              <SearchIcon />
              查询
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setKw("");
                setFilters({ dateFrom: shiftDay(todayISO(), -6), dateTo: todayISO(), status: "all", varietyId: "all", category: "all", grade: "all", paymentStatus: "all", weightSource: "all", keyword: "", pageSize: 2000 });
              }}
            >
              重置
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" variant="outline" />}>
                <SlidersHorizontalIcon />
                列
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>附加列</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {OPTIONAL_COLS.map((k) => (
                    <DropdownMenuCheckboxItem
                      key={k}
                      checked={show[k]}
                      onCheckedChange={(v) => setShow((s) => ({ ...s, [k]: v === true }))}
                    >
                      {OPTIONAL_LABEL[k]}
                    </DropdownMenuCheckboxItem>
                  ))}
                  {activePartyFields.map((f) => (
                    <DropdownMenuCheckboxItem
                      key={`cf-${f.id}`}
                      checked={showCf[f.id] === true}
                      onCheckedChange={(v) => setShowCf((s) => ({ ...s, [f.id]: v === true }))}
                    >
                      {f.label}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <DataTable
            columns={allColumns}
            rows={rows}
            rowKey={(r) => r.order_no}
            loading={query.isPending}
            rowHref={(r) => `/orders/${r.order_no}`}
            selected={selected}
            onSelectedChange={setSelected}
            rowClassName={(r) =>
              cn(
                // 淡黄要同时落到整行和钉住的「操作」格上，所以走 App.css 里这一个类，
                // 不再在这里写 bg-warning-bg（那一档只染得到没钉住的格子）
                r.weight_source === "manual" && "dt-row-manual",
                (r.status === "voided" || r.status === "rejected") && "text-muted-foreground line-through decoration-1",
              )
            }
            empty={
              <EmptyState
                title="没有符合条件的磅单"
                description="换个日期段或清空关键字再试；今天还没开磅的话去工作台取号。"
                action={
                  <Button size="sm" variant="outline" onClick={() => void navigate({ to: "/workstation" })}>
                    去磅房工作台
                  </Button>
                }
              />
            }
            toolbar={
              <span className="text-xs text-muted-foreground">
                末列「详情」在本页右侧弹出完整磅单；Ctrl+点击行可在新窗口并排对单；勾选后可批量补打（需站长授权）。
              </span>
            }
          />
      </div>

      <Dialog open={batchOpen} onOpenChange={setBatchOpen}>
        <DialogContent className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="text-sm">批量打印 {selected.size} 张码单</DialogTitle>
            <DialogDescription className="text-xs">
              会依次送打选中的码单，中途失败会停在失败那张并提示重试。
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-40 overflow-y-auto border p-2 text-xs">
            {[...selected].map((no) => (
              <div key={no} className="tnum flex items-center gap-2">
                <Checkbox checked aria-label={no} className="pointer-events-none" />
                {no}
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setBatchOpen(false)}>
              取消
            </Button>
            <Button onClick={() => batch.mutate()} disabled={batch.isPending}>
              <PrinterIcon />
              开始送打
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={importOpen}
        onOpenChange={(open) => {
          if (!open && importBusy) return;
          setImportOpen(open);
        }}
      >
        <DialogContent className={cn("max-w-[520px]", importPreview && "w-[92vw] max-w-[1080px]")}>
          <DialogHeader>
            <DialogTitle className="text-sm">{importPreview ? "导入预览 · 确认后写入" : "导入磅单"}</DialogTitle>
            <DialogDescription className="text-xs leading-relaxed">
              按模板填写后，把 .xlsx 文件拖到下方区域或点击选择文件；先预览校验全部行与全部列，
              确认无误后再执行导入。只要有一行不合规就不能确认导入，不会出现部分成功、部分失败。
            </DialogDescription>
          </DialogHeader>
          {importPreview ? (
            <>
              <div
                className={cn(
                  "rounded border px-2.5 py-2 text-xs leading-relaxed",
                  importPreview.invalid > 0
                    ? "border-destructive/40 bg-destructive/5 text-destructive"
                    : "border-emerald-500/40 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400",
                )}
              >
                共 {importPreview.total} 行 · 校验通过 {importPreview.valid} 行 · 不通过 {importPreview.invalid} 行
                {importPreview.invalid > 0
                  ? "。存在不合法的行，不能确认导入；请按下方提示修正 Excel 后重新选择文件。"
                  : "。全部通过，确认后将整批写入，任一行失败会整体回滚。"}
                <span className="ml-1 break-all text-muted-foreground">（{previewPath}）</span>
              </div>
              <div className="max-h-[46vh] overflow-auto border text-xs">
                <table className="w-max min-w-full border-collapse">
                  <thead className="sticky top-0 z-10 bg-muted">
                    <tr>
                      <th className="border-b px-2 py-1.5 text-left font-medium">行号</th>
                      {importPreview.headers.map((h) => (
                        <th key={h} className="border-b px-2 py-1.5 text-left font-medium whitespace-nowrap">
                          {h}
                        </th>
                      ))}
                      <th className="border-b px-2 py-1.5 text-left font-medium">校验结果</th>
                    </tr>
                  </thead>
                  <tbody>
                    {importPreview.rows.map((r) => (
                      <tr key={r.row} className={r.ok ? "" : "bg-destructive/5"}>
                        <td className="border-b px-2 py-1 tnum">{r.row}</td>
                        {importPreview.headers.map((_, i) => (
                          <td key={i} className="border-b px-2 py-1 whitespace-nowrap">
                            {r.cells[i] || <span className="text-muted-foreground">—</span>}
                          </td>
                        ))}
                        <td
                          className={cn(
                            "border-b px-2 py-1",
                            r.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive",
                          )}
                        >
                          {r.message}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <DialogFooter className="flex-row items-center justify-between gap-2 sm:justify-between">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void pickImportFile()}
                  disabled={previewBusy || importBusy}
                >
                  <UploadIcon />
                  重新选择文件
                </Button>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="outline" onClick={() => setImportOpen(false)} disabled={importBusy}>
                    取消
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => void confirmImport()}
                    disabled={importBusy || previewBusy || importPreview.invalid > 0}
                  >
                    {importBusy ? "正在导入…" : `确认导入（${importPreview.valid} 张）`}
                  </Button>
                </div>
              </DialogFooter>
            </>
          ) : (
            <>
              <div
                className={cn(
                  "flex flex-col items-center justify-center gap-2.5 rounded-lg border-2 border-dashed px-6 py-9 text-center transition-colors",
                  dragOver ? "border-primary bg-primary/5" : "border-muted-foreground/30",
                  (previewBusy || importBusy) && "opacity-70",
                )}
              >
                <UploadIcon className={cn("size-8", dragOver ? "text-primary" : "text-muted-foreground")} />
                <p className="text-sm">
                  {previewBusy
                    ? "正在校验，请稍候…"
                    : dragOver
                      ? "松开鼠标即可预览校验"
                      : "把 Excel 文件拖到这里"}
                </p>
                <p className="text-xs text-muted-foreground">仅支持 .xlsx（Excel / WPS 工作簿），先校验后确认导入</p>
                <Button size="sm" variant="outline" onClick={() => void pickImportFile()} disabled={previewBusy}>
                  <UploadIcon />
                  选择文件
                </Button>
              </div>
              <DialogFooter className="flex-row items-center justify-between gap-2 sm:justify-between">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void saveTemplate()}
                  disabled={templateBusy || previewBusy}
                >
                  <FileDownIcon />
                  {templateBusy ? "保存中…" : "下载模板（磅禾-磅单导入模板.xlsx）"}
                </Button>
                <Button size="sm" variant="outline" onClick={() => setImportOpen(false)} disabled={previewBusy}>
                  取消
                </Button>
              </DialogFooter>
            </>
          )}
          {importError && (
            <div className="rounded border border-destructive/40 bg-destructive/5 p-2.5 text-xs leading-relaxed text-destructive">
              <div className="mb-1 font-medium">文件未导入，未写入任何数据</div>
              <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words">{importError}</div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={importReport !== null} onOpenChange={(open) => { if (!open) setImportReport(null); }}>
        <DialogContent className="max-w-[720px]">
          <DialogHeader>
            <DialogTitle className="text-sm">磅单导入结果</DialogTitle>
            <DialogDescription className="text-xs">
              共 {importReport?.total ?? 0} 行 · 已全部写入 {importReport?.imported ?? 0} 张（整批校验通过，无失败行）
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[360px] overflow-y-auto border text-xs">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 bg-muted">
                <tr>
                  <th className="border-b px-2 py-1.5 text-left font-medium">行号</th>
                  <th className="border-b px-2 py-1.5 text-left font-medium">售粮人</th>
                  <th className="border-b px-2 py-1.5 text-left font-medium">结果</th>
                  <th className="border-b px-2 py-1.5 text-left font-medium">说明 / 单号</th>
                </tr>
              </thead>
              <tbody>
                {(importReport?.rows ?? []).map((r) => (
                  <tr key={r.row} className={r.ok ? "" : "bg-destructive/5"}>
                    <td className="border-b px-2 py-1 tnum">{r.row}</td>
                    <td className="border-b px-2 py-1">{r.party_name || "—"}</td>
                    <td className="border-b px-2 py-1">{r.ok ? "成功" : "失败"}</td>
                    <td className="border-b px-2 py-1">
                      {r.ok ? (
                        <>
                          {r.order_no}
                          {r.message && r.message !== "导入成功" && (
                            <span className="ml-1 text-muted-foreground">（{r.message}）</span>
                          )}
                        </>
                      ) : (
                        r.message
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <DialogFooter>
            <Button onClick={() => setImportReport(null)}>关闭</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <DialogContent className="max-w-[520px]">
          <DialogHeader>
            <DialogTitle className="text-sm text-destructive">物理删除磅单 {deleteTarget?.order_no}</DialogTitle>
            <DialogDescription className="text-xs">
              {deleteTarget?.party_name} · 应付 {money(deleteTarget?.payable_amount_fen ?? 0)} · 状态 {deleteTarget ? ORDER_STATUS[deleteTarget.status].label : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <div className="rounded border border-destructive/40 bg-destructive/5 p-2.5 leading-relaxed">
              磅单行、称重轨迹、化验单、结算与付款流水、打印日志及抓拍附件将<strong>一并从数据库抹除</strong>，
              不可撤销。删除前整行与关联摘要会写入审计日志，迎检可查「谁、何时、为什么删」。
              若只是账上作废，请改用详情页的「作废」。
            </div>
            {deleteIsPaid && (
              <label className="flex cursor-pointer items-start gap-2 rounded border border-destructive/40 p-2.5">
                <Checkbox
                  checked={confirmPaid}
                  onCheckedChange={(v) => setConfirmPaid(v === true)}
                  className="mt-0.5"
                />
                <span className="leading-relaxed">
                  该单已有付款流水（已付 {money(deleteTarget?.paid_amount_fen ?? 0)}），我已核对付款流水并确认线下处理完毕，
                  同意一并删除付款记录。
                </span>
              </label>
            )}
            <InlineField label="删除原因">
              <Input
                value={deleteReason}
                onChange={(e) => setDeleteReason(e.target.value)}
                placeholder={deleteIsPaid ? "至少 12 字，写明付款流水如何核对与处理" : "至少 6 字，写明为什么把这整张磅单抹掉"}
                className={bareControl}
                autoFocus
              />
            </InlineField>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>取消</Button>
            <Button
              variant="destructive"
              disabled={deleteBusy || !deleteReasonOk || (deleteIsPaid && !confirmPaid)}
              onClick={() => void confirmDelete()}
            >
              <Trash2Icon />
              {deleteBusy ? "删除中…" : "确认物理删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const OPTIONAL_LABEL: Record<OptionalCol, string> = {
  party_type: "身份类型",
  grade: "等级",
  id_card: "证号",
  gross: "毛重",
  tare: "皮重",
  deduct: "扣重合计",
  goods: "粮款",
};
