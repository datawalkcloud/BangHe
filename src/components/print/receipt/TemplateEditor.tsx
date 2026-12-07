/**
 * 打印模板编辑器（系统 → 打印模板）。
 *
 * 顶部先选**纸张**，再选票据场景：模板按 (场景, 纸型) 各存一份，改这一张纸上的版式不动其它纸。
 * 左侧改配置，右侧即时预览同一张样例数据；保存即覆盖「该场景 + 该纸型」的出厂默认。
 * 核心交互是「动态挑选字段」：每种场景在 scenarios.tsx 里登记了全部可用数据，
 * 这里按分组列出复选项，勾上就出现在票面、去掉就消失，用户不必碰任何代码。
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, DownloadIcon, PlusIcon, PrinterIcon, RotateCcwIcon, Trash2Icon, UploadIcon, WrenchIcon, XIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "sonner";
import { PAPER, PAPER_KINDS } from "@/lib/constants";
import type { PaperKind } from "@/lib/constants";
import { api } from "@/lib/api";
import { nativePrinter, runningInTauri, toNativePaper } from "@/lib/native";
import { useSettings } from "@/hooks/useLookups";
import { actorId, useSession } from "@/store/session";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Choose } from "@/components/business/Choose";
import { CallOut, PageHeader } from "@/components/business/layout";
import { defaultTemplate, normalizeTemplate, presetsFor, uid } from "./defaults";
import { newerFactoryLayoutFor, refreshHintKey } from "./preset-refresh";
import { canMoveGridRow, editGrid, gridCellNeighbors, placeGridCells, type GridOperation, type GridPosition } from "./grid-layout";
import { fingerprint, matchPreset } from "./preset-match";
import { MAX_TEMPLATE_JSON_BYTES, parseTemplateJson, serializeTemplateJson, unavailableTemplateBindings } from "./template-json";
import { receiptLines } from "./escpos";
import { printJob } from "../printPage";
import { SCENARIOS } from "./scenarios";
import { PaperFrame, ReceiptDocument } from "./render";
import { measureQr } from "./QrGraphic";
import { measureCode128 } from "./code128";
import { CODE_SCALE_DOTS, CODE_SCALE_LABEL, type CodeScale, dotsToMm, printableDots, printableMm, scaleOf } from "./code-size";
import { DOT241_DIVISIONS, effectivePaperSpec, MM_TO_PX, parseDot241Division, PAPER_SPEC } from "./paper";
import { activePaper, supportedPapers } from "./silent";
import { effectiveTemplate, useReceiptStore } from "./store";
import type { BlockKind, CodeStyle, GridCell, ReceiptContext, ReceiptScenario, ReceiptSection, ReceiptTemplate } from "./types";
import { BLOCK_LABEL, CODE_STYLE_LABEL } from "./types";

/** 只有热敏纸能进小票机；A4 / 针式是系统打印队列的设备，不是同一台机器 */
const THERMAL: PaperKind[] = ["thermal80", "thermal58"];
const BASE_SETTINGS = "";
type TemplateImport = { filename: string; template: ReceiptTemplate };

/**
 * 「出厂版式已更新」这条提示的「保留我这版」记账。
 * 键里带上当前出厂版式的指纹（`preset-refresh.refreshHintKey`），所以下次出厂再改版式，
 * 键就变了、提示自动重新出现一次——不会因为上次点了「保留」就永远闭嘴。
 */
const REFRESH_DISMISS_KEY = "banghe-receipt-layout-refresh";
function readRefreshDismissals(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(REFRESH_DISMISS_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function writeRefreshDismissal(key: string): string[] {
  const next = [...new Set([...readRefreshDismissals(), key])];
  try {
    localStorage.setItem(REFRESH_DISMISS_KEY, JSON.stringify(next));
  } catch {
    // 存不下（隐私模式/配额）也只是这条提示会再出现一次，不影响任何数据
  }
  return next;
}

/**
 * 编辑器的场景标签页。
 *
 * `outbound_order`（出库码单）刻意不在其中：出库自 2026-11-25 合一，三个出票点（详情页 / 出库板 /
 * 工作台 F9）全打出库磅单那一张，这一票种只剩 `print_log` 里的历史留痕。场景注册表与 `doc_type`
 * 值域都留着（老单据的打印记录要能读回当时那套版式），但标签排里摆一页没人打的票＝骗人进去调版式。
 */
const SCENARIO_LIST = (Object.values(SCENARIOS) as { id: ReceiptScenario; label: string; entry: string }[]).filter(
  (s) => s.id !== "outbound_order",
);

export function ReceiptTemplateEditor() {
  const canEdit = useSession((s) => s.can("setting.write"));
  const save = useReceiptStore((s) => s.saveTemplate);
  const reset = useReceiptStore((s) => s.resetTemplate);
  // 站点级小票机实测列数：票面折行的头号原因是它比实机大
  const thermalCols = useReceiptStore((s) => s.thermalCols);
  const setThermalCols = useReceiptStore((s) => s.setThermalCols);
  // 241 纸张等分是站点设置（机器装什么纸），编辑器也能就地改，预览与测试票立即按新高度走
  const qc = useQueryClient();
  const { data: settings = [] } = useSettings();
  const [divisionOverride, setDivisionOverride] = useState<ReturnType<typeof parseDot241Division> | null>(null);
  const division = divisionOverride ?? parseDot241Division(settings.find((s) => s.key === "print_dot241_division")?.value);
  async function changeDivision(v: string) {
    if (!canEdit) return;
    try {
      await api.saveSetting("print_dot241_division", v, actorId());
      // 桌面端 refetch 会带回新值；演示端同一批对象被复用，本地先认这次点击，别让预览停在旧纸高
      setDivisionOverride(parseDot241Division(v));
      await qc.invalidateQueries({ queryKey: ["settings"] });
      toast.success(`241 纸张已切换为 ${DOT241_DIVISIONS[parseDot241Division(v)].label}`);
    } catch (e) {
      toast.error(`纸张等分没存上：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 设备台账：顶部纸张标签页取所有登记机器的纸型并集，"当前用纸"那格标在默认那台的纸上。
   * 与工作台/预览框同一个 query key，不重复拉。
   */
  const { data: devices = [] } = useQuery({ queryKey: ["devices"], queryFn: () => api.listDevices(), staleTime: 60_000 });
  const printerPaper = activePaper(devices);
  /**
   * 标签页 = 台账里登记过的打印机能装的纸型并集（并集的理由与脏配置的兜底都在 `silent.supportedPapers`
   * 里，那边已经把当前用纸算进去了）。
   */
  const papers = useMemo(() => supportedPapers(devices), [devices]);

  const [scenario, setScenario] = useState<ReceiptScenario>("weigh_order");
  const spec = SCENARIOS[scenario];
  /** 站长在纸张标签页上手动切过的那一档；没手动切过就跟随打印机 */
  const [pickedPaper, setPickedPaper] = useState<PaperKind | null>(null);
  // 当前编辑的纸型：手动切的 > 台账那台机选的纸 > 该场景出厂那张纸（没配机器时）
  const paper = pickedPaper ?? printerPaper ?? defaultTemplate(scenario).paper;
  const savedTemplates = useReceiptStore((s) => s.custom[scenario]);
  // 已保存的共享模板可在设备接入前编辑和测试。
  const paperTabs = PAPER_KINDS.filter((kind) => kind === paper || papers.includes(kind) || savedTemplates?.[kind]);

  const [draft, setDraft] = useState<ReceiptTemplate>(() => effectiveTemplate(scenario, paper));
  const [importedFile, setImportedFile] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<TemplateImport | null>(null);
  const [templateIo, setTemplateIo] = useState<"import" | "export" | null>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const [chosenPreviewZoom, setPreviewZoom] = useState<"fit" | 1>();
  // 宽纸缩进侧栏后小字难以辨认，默认以实际字号编辑，整张版式可切到适应宽度。
  const previewZoom = chosenPreviewZoom ?? (THERMAL.includes(draft.paper) ? "fit" : 1);
  const propertiesRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const presets = useMemo(() => presetsFor(scenario, paper), [scenario, paper]);
  /**
   * 出厂版式改版了、而这一份是站点自己动过的：给一条一键提示，不背着人覆盖。
   * 「存过一次但一格没改」的那种在存储载入时就被换成新版式了（`preset-refresh`），
   * 走到这里的必然撞得上新版式，所以这条提示只会在真有定制内容时出现。
   */
  const freshLayout = useMemo(() => newerFactoryLayoutFor(draft), [draft]);
  const [refreshDismissals, setRefreshDismissals] = useState<string[]>(readRefreshDismissals);
  const showRefreshHint = !!freshLayout && !refreshDismissals.includes(refreshHintKey(freshLayout));
  /** 241 各等分纸高是硬边界：内容高度超了就要在编辑器里说，别等打到纸上才发现 */
  const [fit, setFit] = useState<{ mm: number; usable: number } | null>(null);
  useEffect(() => {
    if (paper !== "dot241") {
      setFit(null);
      return;
    }
    const id = window.requestAnimationFrame(() => {
      const last = previewRef.current?.querySelector("#print-root")?.lastElementChild;
      if (!(last instanceof HTMLElement)) return;
      const m = PAPER_SPEC.dot241.marginMm;
      setFit({
        mm: (last.offsetTop + last.offsetHeight) / MM_TO_PX - m.top,
        usable: DOT241_DIVISIONS[division].heightMm - m.top - m.bottom,
      });
    });
    return () => window.cancelAnimationFrame(id);
  }, [draft, paper, division]);
  /**
   * 预设下拉显示哪一项，看的是**当前草稿撞上了哪一份预设**，不是"上次点了什么"。
   *
   * 从前这里存的是状态、载入完立刻复位到「载入预设…」，于是点下去草稿已经被整份覆盖，
   * 控件上却看不出选了谁——现场只当没点上。按内容认还附带一个好处：改过任何一项就谁都不撞，
   * 控件自己回到「载入预设…」，因为那份已经不是任何预设了，硬写个预设名反倒是骗人。
   * 判据在 `preset-match.ts`，自检脚本直接断言它（S 段）。
   */
  const presetChoice = useMemo(() => {
    const hit = matchPreset(draft, presets);
    return hit >= 0 ? String(hit) : "__preset__";
  }, [draft, presets]);

  const [selection, setSelection] = useState<{ sectionId: string; cell?: GridPosition }>({ sectionId: BASE_SETTINGS });
  const activeSection = draft.sections.find((section) => section.id === selection.sectionId);
  const sectionIndex = activeSection ? draft.sections.indexOf(activeSection) : -1;
  const gridRows = activeSection?.kind === "grid" ? activeSection.rows ?? [] : [];
  const cell = selection.cell;
  const firstCellRow = gridRows.findIndex((row) => row.cells.length > 0);
  const selectedCell = cell && gridRows[cell.r]?.cells[cell.c]
    ? cell
    : firstCellRow >= 0 ? { r: firstCellRow, c: 0 } : undefined;

  // 切换场景或纸张时载入「这一张纸上的这一票」当前生效模板（用户覆盖优先；effectiveTemplate 会补回必备码）
  useEffect(() => {
    setDraft((current) => current.scenario === scenario && current.paper === paper
      ? current
      : effectiveTemplate(scenario, paper));
    setSelection({ sectionId: BASE_SETTINGS });
    propertiesRef.current?.scrollTo({ top: 0 });
    previewRef.current?.scrollTo({ top: 0, left: 0 });
  }, [scenario, paper]);

  function loadImportedTemplate({ template, filename }: TemplateImport) {
    setPendingImport(null);
    setScenario(template.scenario);
    setPickedPaper(template.paper);
    setDraft(template);
    setImportedFile(filename);
    setSelection({ sectionId: BASE_SETTINGS });
    propertiesRef.current?.scrollTo({ top: 0 });
    previewRef.current?.scrollTo({ top: 0, left: 0 });
    const missing = unavailableTemplateBindings(template);
    if (missing.length) {
      toast.warning("模板里有本机无法识别的字段", {
        description: missing.slice(0, 6).join("、") + (missing.length > 6 ? `等 ${missing.length} 项` : ""),
      });
    }
  }

  async function importJson(file: File) {
    setTemplateIo("import");
    try {
      if (file.size > MAX_TEMPLATE_JSON_BYTES) throw new Error("模板文件不能超过 1 MB");
      const template = parseTemplateJson(await file.text());
      const imported = { filename: file.name, template };
      const saved = normalizeTemplate(savedTemplates?.[paper] ?? defaultTemplate(scenario, paper));
      if (importedFile || fingerprint(draft) !== fingerprint(saved)) {
        setPendingImport(imported);
      } else {
        loadImportedTemplate(imported);
      }
    } catch (e) {
      toast.error(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setTemplateIo(null);
    }
  }

  async function exportJson() {
    setTemplateIo("export");
    try {
      const content = serializeTemplateJson(draft);
      const filename = `磅禾打印模板-${spec.label}-${PAPER[paper]}.json`;
      if (runningInTauri()) {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const path = await save({ title: "导出打印模板", defaultPath: filename, filters: [{ name: "JSON 模板", extensions: ["json"] }] });
        if (!path) return;
        const { invoke } = await import("@tauri-apps/api/core");
        const saved = await invoke<string>("export_write", { path, content, format: "json" });
        toast.success("模板已导出", { description: saved });
      } else {
        const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (e) {
      toast.error(`导出失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setTemplateIo(null);
    }
  }

  function revealOnPaper(sectionId: string, cell?: GridPosition) {
    requestAnimationFrame(() => {
      const preview = previewRef.current;
      if (!preview) return;
      const section = preview.querySelector(sectionId === BASE_SETTINGS
        ? "[data-receipt-header]"
        : `[data-receipt-section="${CSS.escape(sectionId)}"]`);
      const target = cell ? section?.querySelector(`[data-receipt-cell="${cell.r}:${cell.c}"]`) : section;
      if (!target) return;
      const view = preview.getBoundingClientRect();
      const bounds = target.getBoundingClientRect();
      preview.scrollBy({
        top: bounds.top < view.top + 8 || bounds.bottom > view.bottom - 8 ? bounds.top - view.top - 12 : 0,
        left: bounds.left < view.left + 8 || bounds.right > view.right - 8 ? bounds.left - view.left - 12 : 0,
      });
    });
  }

  function selectSection(sectionId: string, fromPreview = false, cell?: GridPosition) {
    setSelection({ sectionId, cell });
    propertiesRef.current?.scrollTo({ top: 0 });
    if (!fromPreview) revealOnPaper(sectionId);
  }

  function selectFromPreview(event: MouseEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof Element) || window.getSelection()?.type === "Range") return;
    const sectionId = target.closest<HTMLElement>("[data-receipt-section]")?.dataset.receiptSection;
    const position = target.closest<HTMLElement>("[data-receipt-cell]")?.dataset.receiptCell;
    if (sectionId) {
      const [r, c] = position?.split(":").map(Number) ?? [];
      selectSection(sectionId, true, position ? { r, c } : undefined);
    } else if (target.closest("[data-receipt-header]")) {
      selectSection(BASE_SETTINGS, true);
    }
  }

  const sample = useMemo(() => spec.sampleContext(), [scenario]);

  /** 正在跑哪一种出纸动作：测试票 / 自检票。同时只允许一个——两条设备命令会抢同一台机器 */
  const [printing, setPrinting] = useState<null | "test" | "self">(null);

  // "本机能连上哪台小票机"的实时结论，不在前端抄常量（与设备中心同一条 usbprint 通道）
  const printers = useQuery({
    queryKey: ["receipt", "printers"],
    queryFn: async () => {
      const res = await nativePrinter.list();
      return res.available
        ? { ok: true as const, devices: res.data ?? [] }
        : { ok: false as const, error: res.error };
    },
    staleTime: 60_000,
  });
  const printerNote = (() => {
    const d = printers.data;
    if (!d) return "正在查找小票机…";
    if (!d.ok) return `设备通道不可用：${d.error}`;
    if (d.devices.length === 0) return "未发现可直连的小票机：请确认 USB 小票机已插好并装了驱动";
    const [first, ...rest] = d.devices;
    return `小票机：${first.label}${rest.length ? ` 等 ${d.devices.length} 台` : ""}`;
  })();

  function patch(p: Partial<ReceiptTemplate>) {
    setDraft((d) => ({ ...d, ...p }));
  }
  function updateSection(id: string, p: Partial<ReceiptSection>) {
    setDraft((d) => ({ ...d, sections: d.sections.map((s) => (s.id === id ? { ...s, ...p } : s)) }));
  }
  function moveSection(id: string, dir: -1 | 1) {
    setDraft((d) => {
      const i = d.sections.findIndex((s) => s.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= d.sections.length) return d;
      const next = [...d.sections];
      [next[i], next[j]] = [next[j], next[i]];
      return { ...d, sections: next };
    });
  }
  function removeSection(id: string) {
    // 带必备标记的区块（出库码单的凭单码）不给删：删了这张纸在系统里就查不到。
    // 磅单那枚凭票码已改为可选，走同一条删除路径
    setDraft((d) => ({ ...d, sections: d.sections.filter((s) => s.id !== id || s.required) }));
    const index = draft.sections.findIndex((s) => s.id === id);
    selectSection(draft.sections[index + 1]?.id ?? draft.sections[index - 1]?.id ?? BASE_SETTINGS);
  }
  function addSection(kind: BlockKind) {
    const id = uid();
    const afterId = activeSection?.id;
    setDraft((current) => {
      const index = current.sections.findIndex((section) => section.id === afterId);
      const insertAt = index >= 0 ? index + 1 : current.sections.length;
      const before = current.sections.slice(0, insertAt);
      let section: ReceiptSection;
      switch (kind) {
        case "grid": {
          const grids = before.filter((section) =>
            section.kind === "grid" && section.rows?.some((row) => row.cells.length > 0)).reverse();
          // 票头、票尾也可能用无框表格排版。没有明确选中它们时，优先跟随正文格线。
          const reference = grids.find((grid) => grid.id === afterId)
            ?? grids.find((grid) => grid.rows?.some((row) => row.cells.some((cell) => cell.border !== false)))
            ?? grids[0];
          const { width } = placeGridCells(reference?.rows ?? []);
          const cells = Array.from({ length: width }, (_, col): GridCell =>
            col === 0 ? { label: "新格子", key: spec.fields[0]?.key } : { label: "" });
          section = { id, kind, title: "表格版式", rows: [{ cells }], colWidths: reference?.colWidths?.slice(0, width) };
          break;
        }
        case "kv":
          section = { id, kind, title: "新字段区", fields: [] };
          break;
        case "table": {
          const table = spec.tables?.[0];
          section = { id, kind, title: table?.label ?? "表格", dataset: table?.dataset, columns: table?.columns.map((c) => c.key) };
          break;
        }
        case "sign":
          section = { id, kind, title: "署名", signers: ["经办人", "复核"] };
          break;
        case "qr":
          section = { id, kind, title: "条码 / 二维码", text: "{{ticket_code}}", qrCaption: true };
          break;
        case "text":
          section = { id, kind, text: "说明：{{空缺}}" };
          break;
      }
      return { ...current, sections: [...before, section, ...current.sections.slice(insertAt)] };
    });
    selectSection(id);
  }

  function doSave() {
    if (!canEdit) {
      toast.error("只有站长能保存打印模板");
      return;
    }
    // 纸型由顶部标签页决定：不让草稿里残留的值把这份版式存进别的纸型格子
    save({ ...draft, paper });
    setImportedFile(null);
    toast.success(`${PAPER[paper]} · ${spec.label}已保存，该场景用这张纸打印即取此版式`);
  }
  function doReset() {
    if (!canEdit) {
      toast.error("只有站长能恢复默认模板");
      return;
    }
    // 只摘这一张纸上的覆盖：同一票种在别的纸上调好的版式不该跟着一起回出厂
    reset(scenario, paper);
    setDraft(defaultTemplate(scenario, paper));
    setImportedFile(null);
    selectSection(BASE_SETTINGS);
    toast.success(`${PAPER[paper]} · ${spec.label}已恢复出厂默认`);
  }
  /**
   * 打印测试：把右侧预览（当前版式 + 样例数据）打成一张**真票**。
   *
   * 热敏纸走小票机——ESC/POS 直连出字节，和业务打印是同一条通道，
   * 所以"测试打出来对，正式单就一样对"。A4 / 针式由系统打印队列输出，
   * 小票机吃不了这种纸，只能回落到窗口打印预览。
   */
  async function doPrintTest() {
    if (!THERMAL.includes(draft.paper)) {
      toast.message("该纸型不走小票机", {
        description: `${PAPER[draft.paper]}已改为窗口打印预览，小票机只支持 58 / 80 热敏纸。`,
      });
      // 与业务打印同一条通道：预览里这块纸原样进打印文档，打出来就是右侧这一版
      const node = document.getElementById("print-root");
      if (!node) return;
      const geom = effectivePaperSpec(draft.paper, division);
      await printJob({
        title: `${draft.name} 测试票`,
        widthMm: geom.widthMm,
        heightMm: geom.heightMm,
        marginMm: geom.marginMm,
        node,
      });
      return;
    }
    setPrinting("test");
    try {
      // 测试票按票面纸型出：它要证明的是"这一版在大纸上长这样"，
      // 现场那台机器装的是哪卷纸是另一回事（那由设备台账说了算，业务出票时才参与）
      const res = await nativePrinter.receipt(receiptLines(draft, sample, { machinePaper: draft.paper }), {
        paper: toNativePaper(draft.paper),
        cols: thermalCols ?? undefined,
        copies: 1,
      });
      if (!res.available) {
        toast.error(res.error);
        return;
      }
      const out = res.data;
      if (out?.ok) {
        toast.success(`测试票已送到小票机 · ${out.device} · ${out.elapsedMs}ms`);
        return;
      }
      toast.error(`小票机没有出纸：${out?.error ?? res.error ?? "未知原因"}`, {
        description: "可按「小票机自检」判断是机器的问题，还是这一版票面排得放不下。",
      });
    } finally {
      setPrinting(null);
    }
  }

  /**
   * 小票机自检：与现场排障工装（tools/escpos-probe）同一份票面，
   * 一张纸判读通道 / 中文字库 / 栅格列数 / 切刀四件事。
   * 与"打印测试"配对使用——出纸异常时，先分清是机器的问题还是版面的问题。
   */
  async function doSelfTest() {
    setPrinting("self");
    try {
      const res = await nativePrinter.selfTest({ paper: toNativePaper(draft.paper) });
      if (!res.available) {
        toast.error(res.error);
        return;
      }
      const out = res.data;
      if (out?.ok) toast.success(`自检票已送出 · ${out.device} · ${out.elapsedMs}ms`);
      else toast.error(`自检票没有出纸：${out?.error ?? res.error ?? "未知原因"}`);
    } finally {
      setPrinting(null);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <input
        type="file"
        ref={importInput}
        accept=".json,application/json"
        aria-label="选择打印模板 JSON"
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void importJson(file);
        }}
      />
      <AlertDialog open={pendingImport !== null} onOpenChange={(open) => { if (!open) setPendingImport(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>替换未保存的草稿？</AlertDialogTitle>
            <AlertDialogDescription>
              导入 {pendingImport?.filename} 会替换当前草稿。你可以先取消并导出当前草稿，再导入这份文件。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (pendingImport) loadImportedTemplate(pendingImport); }}>
              导入并预览
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <PageHeader
        title="打印模板"
        description={`${spec.label} · 触发于${spec.entry}`}
        actions={
          <div className="flex flex-wrap gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" variant="outline" disabled={templateIo !== null} />}>
                {templateIo ? <Spinner /> : null}
                导入 / 导出
                <ChevronDownIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => importInput.current?.click()}>
                  <UploadIcon />导入 JSON
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void exportJson()}>
                  <DownloadIcon />导出当前模板
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button size="sm" variant="outline" onClick={doPrintTest} disabled={printing !== null}>
              {printing === "test" ? <Spinner /> : <PrinterIcon />}
              打印测试
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={doSelfTest}
              disabled={printing !== null}
              title="自检票：分清是机器问题还是版式问题"
            >
              {printing === "self" ? <Spinner /> : <WrenchIcon />}
              小票机自检
            </Button>
            <Button size="sm" variant="outline" onClick={doReset}>
              <RotateCcwIcon />
              恢复默认
            </Button>
            <Button size="sm" onClick={doSave}>
              保存模板
            </Button>
          </div>
        }
      />

      {/*
        纸张切换（在场景之上）：模板按「场景 × 纸型」各存一份，先选纸、再调那张纸上的这一票。
        候选来自台账那台打印机支持的纸型；没登记打印机时四种都开，那会儿出纸本来就走窗口预览。
      */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-6 pt-3">
        <Tabs value={paper} onValueChange={(v) => {
          setPickedPaper(v as PaperKind);
          setImportedFile(null);
        }} className="gap-0">
          <TabsList className="h-auto max-w-full flex-wrap justify-start">
            {paperTabs.map((k) => (
              <TabsTrigger key={k} value={k} className="flex-none text-sm">
                {PAPER[k]}
                {k === printerPaper && <span className="ml-1 text-[10px] opacity-70">当前用纸</span>}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {paper === "dot241" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">241 纸张等分</span>
            {(Object.entries(DOT241_DIVISIONS) as [keyof typeof DOT241_DIVISIONS, (typeof DOT241_DIVISIONS)[keyof typeof DOT241_DIVISIONS]][]).map(
              ([key, d]) => (
                <Button
                  key={key}
                  size="xs"
                  variant={division === key ? "secondary" : "outline"}
                  disabled={!canEdit}
                  title={d.note}
                  onClick={() => void changeDivision(key)}
                >
                  {d.label} · {d.heightMm}mm
                </Button>
              ),
            )}
            <span className="text-[10px] text-muted-foreground">整张纸的高度，按机器里装的连续纸选</span>
          </div>
        )}
        <p className="text-[10px] text-muted-foreground">
          {printerPaper
            ? `改的是「${PAPER[paper]}」上存的版式，换纸型不动别的纸；打印时按默认打印机装的那张纸取对应那一套`
            : "设备中心还没登记打印机：四种纸都可调，出纸走窗口打印预览"}
        </p>
      </div>

      {/* 场景切换 */}
      <Tabs
        value={scenario}
        onValueChange={(v) => {
          setScenario(v as ReceiptScenario);
          setImportedFile(null);
        }}
        className="gap-0 border-b px-6"
      >
        <TabsList className="mb-2 h-auto max-w-full flex-wrap justify-start">
          {SCENARIO_LIST.map((s) => (
            <TabsTrigger key={s.id} value={s.id} className="flex-none">
              {s.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {importedFile && (
        <div className="border-b bg-primary/5 px-6 py-2 text-xs text-muted-foreground break-all" role="status">
          已载入 {importedFile} 的预览草稿。{canEdit ? "点「保存模板」应用到当前票种和纸型。" : "请由站长保存模板。"}
        </div>
      )}

      {!canEdit && (
        <div className="px-6 pt-3">
          <CallOut tone="info" title="保存需站长权限">
            改动只在这次打开时有效，点保存也不会写入该场景的模板。
          </CallOut>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(0,1fr)] gap-3 px-4 py-3 lg:grid-cols-[minmax(340px,2fr)_minmax(0,3fr)] lg:grid-rows-1 lg:px-6">
        <div className="flex min-h-0 min-w-0 flex-col rounded-md border bg-card">
          <div className="space-y-1 border-b p-3">
            <Label htmlFor="receipt-edit-section" className="text-xs">编辑位置</Label>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Choose
                  id="receipt-edit-section"
                  size="sm"
                  value={activeSection?.id ?? BASE_SETTINGS}
                  onChange={(id) => selectSection(id)}
                  options={[
                    { value: BASE_SETTINGS, label: "基础设置" },
                    ...draft.sections.map((sec, index) => ({
                      value: sec.id,
                      label: `${index + 1}. ${sec.title?.trim() || BLOCK_LABEL[sec.kind]}`,
                    })),
                  ]}
                />
              </div>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={<Button size="sm" variant="outline" className="shrink-0" />}
                  title={activeSection ? "在当前区块后添加" : "在票面末尾添加"}
                >
                  <PlusIcon />
                  添加区块
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {(["kv", "table", "grid", "sign", "text", "qr"] as BlockKind[]).map((kind) => (
                    <DropdownMenuItem key={kind} onClick={() => addSection(kind)}>
                      {BLOCK_LABEL[kind]}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          <div ref={propertiesRef} className="min-h-0 flex-1 overflow-y-auto p-3">
            {activeSection ? (
              <SectionEditor
                key={activeSection.id}
                sec={activeSection}
                scenario={scenario}
                paper={draft.paper}
                sample={sample}
                index={sectionIndex}
                total={draft.sections.length}
                cell={selectedCell}
                onCellSelect={(cell) => {
                  setSelection({ sectionId: activeSection.id, cell });
                  revealOnPaper(activeSection.id, cell);
                }}
                onPatch={(p) => updateSection(activeSection.id, p)}
                onMove={(dir) => {
                  moveSection(activeSection.id, dir);
                  revealOnPaper(activeSection.id, selectedCell);
                }}
                onRemove={() => removeSection(activeSection.id)}
              />
            ) : (
              <section className="space-y-2">
                <h3 className="text-sm font-semibold">基础设置</h3>
                {showRefreshHint && freshLayout && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-black/15 bg-black/[0.03] px-2.5 py-2 text-xs">
                    <span className="min-w-0 flex-1">出厂的「{freshLayout.name}」这轮改了版式。你这版自己动过，不替你覆盖。</span>
                    <Button
                      size="sm"
                      onClick={() => {
                        setDraft(structuredClone(freshLayout));
                        setImportedFile(null);
                        setSelection({ sectionId: BASE_SETTINGS });
                        toast.message(`已换成新版式「${freshLayout.name}」`, { description: "点「保存模板」后，该场景打印即用这份版式。" });
                      }}
                    >
                      换成新版式
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setRefreshDismissals(writeRefreshDismissal(refreshHintKey(freshLayout)))}>
                      保留我这版
                    </Button>
                  </div>
                )}
                {presets.length > 1 && (
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    载入版式预设
                    <Choose
                      value={presetChoice}
                      onChange={(v) => {
                        if (v === "__preset__") return;
                        const preset = presets[Number(v)];
                        if (!preset) return;
                        setDraft(structuredClone(preset));
                        setImportedFile(null);
                        setSelection({ sectionId: BASE_SETTINGS });
                        previewRef.current?.scrollTo({ top: 0 });
                        toast.message(`已载入「${preset.name}」`, {
                          description: "点「保存模板」后，该场景打印即用这份版式。",
                        });
                      }}
                      options={[
                        { value: "__preset__", label: "载入预设…" },
                        ...presets.map((p, i) => ({ value: String(i), label: p.name })),
                      ]}
                      size="sm"
                      aria-label="载入版式预设"
                    />
                    <span className="text-[10px] text-muted-foreground">
                      选一份整体覆盖当前编辑区，保存后才对该场景打印生效。这里显示的是「当前这份撞上了哪套预设」，改过任何一项就回到「载入预设…」——那份已经不是预设了。
                    </span>
                  </Label>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    票据标题
                    <Input value={draft.title} onChange={(e) => patch({ title: e.target.value })} className="h-8 text-sm" />
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    联次说明
                    <Input value={draft.copyNote} onChange={(e) => patch({ copyNote: e.target.value })} className="h-8 text-sm" />
                  </Label>
                  {/* 纸型与版式都不在这里选：纸型是顶部标签页（也是存储键的一维），版式由它推——
                      旧的下拉能让人把 80 热敏的票存成 A4 版式，那是现场调不平的坑 */}
                  <p className="col-span-2 text-[10px] text-muted-foreground">
                    纸型跟随顶部标签页（当前{PAPER[paper]}），版式按纸型自动定；要改别的纸回顶部切一格
                  </p>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    补打角标
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showReprintBadge} onCheckedChange={(v) => patch({ showReprintBadge: v })} />
                      <span className="text-xs">{draft.showReprintBadge ? "显示" : "隐藏"}</span>
                    </span>
                  </Label>
                  {/* 票头三项：关掉的是票头本来就有的东西，不是往热敏票上加新行。
                      地址 / 电话只在单据风格（A4 / 241）票头出现，小票风格票头不印它们 */}
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    站点名
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showStationName !== false} onCheckedChange={(v) => patch({ showStationName: v })} />
                      <span className="text-xs">{draft.showStationName !== false ? "显示" : "隐藏"}</span>
                    </span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    站点地址
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showStationAddress !== false} onCheckedChange={(v) => patch({ showStationAddress: v })} />
                      <span className="text-xs">{draft.showStationAddress !== false ? "显示" : "隐藏"}</span>
                    </span>
                    <span className="text-[10px] text-muted-foreground">地址 / 电话只出现在单据风格（A4 / 241）票头，热敏小票票头不印这两行</span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    站点电话
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showStationPhone !== false} onCheckedChange={(v) => patch({ showStationPhone: v })} />
                      <span className="text-xs">{draft.showStationPhone !== false ? "显示" : "隐藏"}</span>
                    </span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    票据标题
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showTitle !== false} onCheckedChange={(v) => patch({ showTitle: v })} />
                      <span className="text-xs">{draft.showTitle !== false ? "显示" : "隐藏"}</span>
                    </span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    标题行距
                    <Choose
                      value={String(draft.headerLeading ?? "")}
                      onChange={(v) => patch({ headerLeading: v ? Number(v) : undefined })}
                      options={[{ value: "", label: "自动" }, ...[1.2, 1.3, 1.4, 1.6].map((n) => ({ value: String(n), label: String(n) }))]}
                      size="sm"
                      aria-label="标题行距"
                    />
                    <span className="text-[10px] text-muted-foreground">
                      只管 A4 / 241 票头那两行；自动=沿票面 1.6。字撑得高不等于字大，收到 1.2 省出来的高度够表格多排一行
                    </span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    联次说明
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showCopyNote !== false} onCheckedChange={(v) => patch({ showCopyNote: v })} />
                      <span className="text-xs">{draft.showCopyNote !== false ? "显示" : "隐藏"}</span>
                    </span>
                    <span className="text-[10px] text-muted-foreground">票头与票尾的联次说明一起隐藏</span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    单号
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showDocNo !== false} onCheckedChange={(v) => patch({ showDocNo: v })} />
                      <span className="text-xs">{draft.showDocNo !== false ? "显示" : "隐藏"}</span>
                    </span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    日期
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showDocDate !== false} onCheckedChange={(v) => patch({ showDocDate: v })} />
                      <span className="text-xs">{draft.showDocDate !== false ? "显示" : "隐藏"}</span>
                    </span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    票头分隔线
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showHeaderRule !== false} onCheckedChange={(v) => patch({ showHeaderRule: v })} />
                      <span className="text-xs">{draft.showHeaderRule !== false ? "显示" : "隐藏"}</span>
                    </span>
                  </Label>
                  <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
                    系统票尾
                    <span className="flex h-8 items-center gap-2">
                      <Switch checked={draft.showFooter !== false} onCheckedChange={(v) => patch({ showFooter: v })} />
                      <span className="text-xs">{draft.showFooter !== false ? "显示" : "隐藏"}</span>
                    </span>
                  </Label>
                  <Label className="col-span-2 flex flex-col gap-1 text-xs text-muted-foreground">
                    小票机列数（汉字占 2 列）
                    <Choose
                      value={thermalCols === null ? "auto" : String(thermalCols)}
                      onChange={(v) => setThermalCols(v === "auto" ? null : Number(v))}
                      options={[
                        { value: "auto", label: "自动（按纸型：80 → 48 列 / 58 → 32 列）" },
                        { value: "48", label: "48 列" },
                        { value: "42", label: "42 列" },
                        { value: "32", label: "32 列" },
                        { value: "24", label: "24 列" },
                      ]}
                      size="sm"
                      aria-label="小票机列数"
                    />
                    <span className="text-[10px] text-muted-foreground">
                      票面折行几乎都是这个数比实机大。点「小票机自检」打一张，标尺折到第几格就填几。
                    </span>
                  </Label>
                </div>
              </section>
            )}
          </div>
        </div>

        {/* 右：实时预览（按真实纸型 mm 排版，所见即所得）。标题行固定，只有票面滚 */}
        <div className="order-first flex min-h-0 min-w-0 flex-col rounded-md border bg-muted/30 lg:order-none">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b p-3">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold">实时预览</h3>
              <p className="text-xs text-muted-foreground">点击票面内容，打开对应设置</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-muted-foreground">
                {draft.paper === "dot241" ? DOT241_DIVISIONS[division].note : PAPER_SPEC[draft.paper].note}
              </span>
              <Button size="xs" variant="outline" onClick={() => setPreviewZoom(previewZoom === "fit" ? 1 : "fit")}>
                {previewZoom === "fit" ? "实际大小" : "适应宽度"}
              </Button>
            </div>
          </div>
          {fit && fit.mm > fit.usable && (
            <div className="border-b border-warning/40 bg-warning/10 px-3 py-1.5 text-[11px] text-warning">
              当前版式约 {fit.mm.toFixed(1)}mm，超过{DOT241_DIVISIONS[division].label}可打高度 {fit.usable.toFixed(1)}mm；
              请减少行、缩小字号或换更大的等分纸。
            </div>
          )}
          <div ref={previewRef} className="min-h-0 flex-1 overflow-auto p-3">
            {/* 出纸去向：热敏走小票机（ESC/POS 直连），A4 / 针式走系统打印队列——打印测试据此分流 */}
            <p className="mb-2 text-[10px] text-muted-foreground">
              {THERMAL.includes(draft.paper)
                ? printerNote
                : `${PAPER[draft.paper]}不进小票机，「打印测试」将走窗口打印预览`}
            </p>
            <div className="receipt-layout-preview" onClick={selectFromPreview}>
              <PaperFrame paper={draft.paper} zoom={previewZoom}>
                <ReceiptDocument
                  template={draft}
                  context={sample}
                  heightMmOverride={draft.paper === "dot241" ? DOT241_DIVISIONS[division].heightMm : undefined}
                  markEmptySections
                  editorSelection={{ sectionId: activeSection?.id, cell: selectedCell }}
                />
              </PaperFrame>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ----------------------------------------------------- 单个区块编辑器 */

function SectionEditor({
  sec,
  scenario,
  paper,
  sample,
  index,
  total,
  cell,
  onCellSelect,
  onPatch,
  onMove,
  onRemove,
}: {
  sec: ReceiptSection;
  scenario: ReceiptScenario;
  paper: PaperKind;
  sample: ReceiptContext;
  index: number;
  total: number;
  cell?: GridPosition;
  onCellSelect: (cell: GridPosition) => void;
  onPatch: (p: Partial<ReceiptSection>) => void;
  onMove: (d: -1 | 1) => void;
  onRemove: () => void;
}) {
  const spec = SCENARIOS[scenario];

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5">
          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">{BLOCK_LABEL[sec.kind]}</span>
          {sec.required && (
            <span className="rounded border border-primary/40 px-1.5 py-0.5 text-[10px] text-primary" title="流程必备件，编辑器里删不掉">
              必备
            </span>
          )}
        </span>
        <div className="flex items-center gap-1">
          <Button size="xs" variant="ghost" disabled={index === 0} onClick={() => onMove(-1)} aria-label="上移">
            <ArrowUpIcon />
          </Button>
          <Button size="xs" variant="ghost" disabled={index === total - 1} onClick={() => onMove(1)} aria-label="下移">
            <ArrowDownIcon />
          </Button>
          {/* 必备区块不给删除入口，而不是给一个点了没反应的灰色按钮：删不掉是设计，不是故障 */}
          {!sec.required && (
            <Button size="xs" variant="ghost" onClick={onRemove}>
              <Trash2Icon />
              删除区块
            </Button>
          )}
        </div>
      </div>

      {(sec.kind === "kv" || sec.kind === "table" || sec.kind === "grid" || sec.kind === "sign" || sec.kind === "qr") && (
        <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
          区块标题
          <Input value={sec.title ?? ""} onChange={(e) => onPatch({ title: e.target.value })} className="h-7 text-xs" />
          {sec.kind === "kv" && (
            <span className="text-[10px] text-muted-foreground">
              字段区建一个就够：标题留空时，票面小标题按字段分组自动带出。
            </span>
          )}
        </Label>
      )}

      {sec.kind === "kv" && <KvPicker sec={sec} scenario={scenario} onPatch={onPatch} />}
      {sec.kind === "table" && spec.tables && (
        <TablePicker sec={sec} scenario={scenario} onPatch={onPatch} />
      )}
      {sec.kind === "grid" && (
        <GridEditor sec={sec} scenario={scenario} onPatch={onPatch} selected={cell} onSelect={onCellSelect} />
      )}
      {sec.kind === "sign" && <SignEditor sec={sec} onPatch={onPatch} />}
      {sec.kind === "qr" && <CodeEditor sec={sec} scenario={scenario} paper={paper} sample={sample} onPatch={onPatch} />}
      {sec.kind === "text" && (
        <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
          文本（支持 {"{{字段key}}"} 占位，如 {"{{remark}}"}）
          <Textarea
            value={sec.text ?? ""}
            onChange={(e) => onPatch({ text: e.target.value })}
            rows={2}
            className="h-14 min-h-0 resize-y bg-background px-2 py-1 text-xs"
          />
        </Label>
      )}
    </section>
  );
}

/**
 * 码区块：能改的是"出哪种码、码画多大、要不要在旁边印一行字"，不改载荷。
 *
 * 必备区块（出库码单的凭单码）的载荷一律只读：改错一个字符的票仍然印得出来、只是永远扫不到单，
 * 这种错在票面上完全看不出来，等到窗口才发现。站长自己新加的码（收款码、小程序码之类）、
 * 以及磅单那枚已改为可选的凭票码没有这道锁，放开编辑。
 *
 * 尺寸这一档从前只管 A4 与预览（小票机恒用固件默认的 4 点），现在三条出纸路都读它，
 * 所以下面报出来的毫米数在热敏纸上也成立。
 */
function CodeEditor({
  sec,
  scenario,
  paper,
  sample,
  onPatch,
}: {
  sec: ReceiptSection;
  scenario: ReceiptScenario;
  paper: PaperKind;
  sample: ReceiptContext;
  onPatch: (p: Partial<ReceiptSection>) => void;
}) {
  const spec = SCENARIOS[scenario];
  // 本场景里能当载荷用的凭据字段（约定：key 以 _code 结尾的都是"可扫码的定位符"）
  const codeFields = spec.fields.filter((f) => f.key.endsWith("_code"));
  const style: CodeStyle = sec.codeStyle ?? "qr";
  const scale = scaleOf(sec.qrScale);

  // 拿样例数据把 {{字段}} 解析成真实载荷，只为报尺寸用（真票上解析的是这一张单自己的号）
  const payload = (sec.text ?? "")
    .replace(/\{\{(.+?)\}\}/g, (_, key: string) => {
      const v = spec.resolveField(String(key).trim(), sample);
      return typeof v === "string" ? v : v == null ? "" : String(v);
    })
    .trim();
  const qr = payload && style !== "barcode" ? measureQr(payload, scale, printableDots(paper)) : null;
  const bar = payload && style !== "qr" ? measureCode128(payload, paper, scale) : null;

  return (
    <div className="space-y-1.5">
      <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
        码的内容（支持 {"{{字段key}}"} 占位）
        <Input
          value={sec.text ?? ""}
          onChange={(e) => onPatch({ text: e.target.value })}
          readOnly={sec.required}
          className={`h-7 text-xs font-mono ${sec.required ? "bg-muted/50 text-muted-foreground" : "bg-background"}`}
        />
        <span className="text-[10px] text-muted-foreground">
          {sec.required
            ? "流程必备件，只读：这一栏错了照样能打票，但那张票永远扫不出单号。"
            : `本场景可用作载荷的字段：${codeFields.map((f) => `{{${f.key}}} ${f.label}`).join("　") || "（无）"}`}
        </span>
      </Label>

      <div className="grid grid-cols-2 gap-2">
        <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
          码制
          <Choose
            aria-label="码制"
            size="sm"
            value={style}
            onChange={(v) => onPatch({ codeStyle: v as CodeStyle })}
            options={(["qr", "barcode", "both"] as CodeStyle[]).map((k) => ({ value: k, label: CODE_STYLE_LABEL[k] }))}
          />
        </Label>
        <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
          尺寸
          <Choose
            aria-label="码的尺寸"
            size="sm"
            value={String(scale)}
            onChange={(v) => onPatch({ qrScale: Number(v) as CodeScale })}
            options={([1, 2, 3, 4, 5] as CodeScale[]).map((k) => ({
              value: String(k),
              label: `${CODE_SCALE_LABEL[k]}（${dotsToMm(CODE_SCALE_DOTS[k])}mm/模块）`,
            }))}
          />
        </Label>
      </div>

      {/* 选了码制就报它在这张纸上的真实尺寸：能不能扫，看的是毫米，不是"大/中/小"这种形容词 */}
      {(qr != null || bar != null) && (
        <p className="text-[10px] text-muted-foreground">
          {[
            qr ? `二维码约 ${qr.sideMm.toFixed(1)}mm 见方${qr.shrunk ? `（${PAPER[paper]}放不下，已压到 ${qr.dots} 点/模块）` : ""}` : null,
            bar ? `条码约 ${bar.widthMm.toFixed(1)}mm 宽${bar.shrunk ? `（${PAPER[paper]}放不下，已压到 ${bar.dots.toFixed(2)} 点/模块）` : ""}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          {bar?.shrunk
            ? "。再宽就得换纸型或只扫二维码"
            : qr?.shrunk
              ? "。再宽就得换纸型"
              : `；本纸型可打宽度 ${printableMm(paper).toFixed(0)}mm`}
        </p>
      )}
      <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
        码下方印码内容
        <span className="flex h-8 items-center gap-2">
          <Switch checked={sec.qrCaption === true} onCheckedChange={(v) => onPatch({ qrCaption: v })} />
          <span className="text-xs">{sec.qrCaption ? "印" : "不印"}</span>
        </span>
      </Label>
      <p className="text-[10px] text-muted-foreground">
        建议保持开启：票面晒白或码被磨花时，还能照着这行字人工认出是哪张单。想省纸才关。
      </p>
      <p className="text-[10px] text-muted-foreground">
        结算窗口的枪扫不动二维码时，把码制切成「二维码 + 条码都打」，两种枪都能读。
      </p>
    </div>
  );
}

/** 字段区：按分组列出全部可选数据，勾选即加入票面；票面顺序 = 下面这份清单的顺序 */
function KvPicker({
  sec,
  scenario,
  onPatch,
}: {
  sec: ReceiptSection;
  scenario: ReceiptScenario;
  onPatch: (p: Partial<ReceiptSection>) => void;
}) {
  const spec = SCENARIOS[scenario];
  const selected = sec.fields ?? [];
  const defOf = (k: string) => spec.fields.find((f) => f.key === k);

  function setFields(next: string[]) {
    onPatch({ fields: next });
  }
  function toggle(key: string, on: boolean) {
    // 新勾的接在末尾：票面顺序就是这份清单的顺序，不再被字段目录悄悄重排
    setFields(on ? [...selected, key] : selected.filter((k) => k !== key));
  }
  function move(i: number, d: -1 | 1) {
    const j = i + d;
    if (j < 0 || j >= selected.length) return;
    const next = [...selected];
    [next[i], next[j]] = [next[j], next[i]];
    setFields(next);
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">已选 {selected.length} 项</span>
        {selected.length > 0 && (
          <Button size="xs" variant="ghost" onClick={() => setFields([])}>
            清空
          </Button>
        )}
      </div>
      {spec.groups.map((g) => {
        const groupFields = spec.fields.filter((f) => f.group === g);
        if (groupFields.length === 0) return null;
        return (
          <div key={g} className="rounded border bg-background/60 p-1.5">
            <p className="mb-1 text-[10px] font-medium text-muted-foreground">{g}</p>
            <div className="grid grid-cols-2 gap-x-2 gap-y-1">
              {groupFields.map((f) => (
                <label key={f.key} className="flex items-center gap-1.5 text-xs">
                  <Checkbox checked={selected.includes(f.key)} onCheckedChange={(v) => toggle(f.key, v === true)} />
                  <span className="truncate" title={f.label}>
                    {f.label}
                  </span>
                </label>
              ))}
            </div>
          </div>
        );
      })}
      {selected.length > 0 && (
        <Collapsible className="rounded border bg-background/60 p-1.5">
          <CollapsibleTrigger className="cursor-pointer text-[10px] font-medium text-muted-foreground">
            票面顺序（{selected.length} 项 · 这一列就是打印顺序，可上下调）
          </CollapsibleTrigger>
          <CollapsibleContent>
          <ol className="mt-1 space-y-0.5">
            {selected.map((k, i) => {
              const def = defOf(k);
              return (
                <li key={k} className="flex items-center gap-1 text-xs">
                  <span className="tnum w-5 shrink-0 text-right text-muted-foreground">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate" title={def?.label ?? k}>
                    {def?.label ?? k}
                  </span>
                  {def?.group && <span className="shrink-0 text-[10px] text-muted-foreground">{def.group}</span>}
                  <Button size="xs" variant="ghost" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`上移 ${def?.label ?? k}`}>
                    <ArrowUpIcon />
                  </Button>
                  <Button size="xs" variant="ghost" disabled={i === selected.length - 1} onClick={() => move(i, 1)} aria-label={`下移 ${def?.label ?? k}`}>
                    <ArrowDownIcon />
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => toggle(k, false)} aria-label={`从票面移除 ${def?.label ?? k}`}>
                    <XIcon />
                  </Button>
                </li>
              );
            })}
          </ol>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

function GridEditor({
  sec,
  scenario,
  onPatch,
  selected,
  onSelect,
}: {
  sec: ReceiptSection;
  scenario: ReceiptScenario;
  onPatch: (p: Partial<ReceiptSection>) => void;
  selected?: GridPosition;
  onSelect: (cell: GridPosition) => void;
}) {
  const spec = SCENARIOS[scenario];
  const rows = sec.rows ?? [];
  const at = selected ?? { r: 0, c: 0 };
  const current = rows[at.r]?.cells[at.c];
  const layout = placeGridCells(rows);
  const placed = layout.rows[at.r]?.[at.c];
  const { left, right, below } = gridCellNeighbors(layout, placed);
  const cols = layout.width;
  const cellOptions = rows.flatMap((row, r) => row.cells.map((cell, c) => ({
    value: `${r}:${c}`,
    label: `第 ${r + 1} 行 · 第 ${c + 1} 格 · ${cell.label || spec.fields.find((f) => f.key === cell.key)?.label || cell.key || "空白格"}`,
    position: { r, c },
  })));
  const fieldOptions = [
    { value: "", label: "空白格（票面留空供手写）" },
    ...spec.fields.map((f) => ({ value: f.key, label: f.label })),
  ];
  // 「重量单位」这一档只在重量类格子上出现：金额、百分数那些格式化出口本来就不带后缀，给了开关也没效果。
  // 绑定的分享 JSON 里格子常常没写 kind，所以退回字段目录去认这一格是什么
  const currentField = spec.fields.find((f) => f.key === current?.key);
  const currentKind = current?.kind ?? currentField?.kind;
  const weightCell = currentKind === "weight" || currentKind === "ton";

  function apply(operation: GridOperation, span?: number) {
    const edit = editGrid(sec, at, operation, span);
    if (!edit) return;
    onPatch(edit.patch);
    if (edit.position) onSelect(edit.position);
  }

  function patchCell(patch: Partial<GridCell>) {
    onPatch({
      rows: rows.map((row, r) => r === at.r
        ? { cells: row.cells.map((cell, c) => c === at.c ? { ...cell, ...patch } : cell) }
        : row),
    });
  }
  function colWeight(i: number) {
    const w = sec.colWidths?.[i];
    return typeof w === "number" && w > 0 ? w : 1;
  }
  /** 选中格跨了几列就改几列：输入的是这几列的总份数，按列平均摊回去 */
  function setSelectedWidth(value: number) {
    if (!placed) return;
    const { col: start, width: span } = placed;
    const next = Array.from({ length: cols }, (_, i) => colWeight(i));
    const per = Math.max(0.2, value || 1) / span;
    for (let k = start; k < Math.min(cols, start + span); k++) next[k] = per;
    onPatch({ colWidths: next });
  }
  function setRowHeight(value: number | null) {
    const next = Array.from({ length: rows.length }, (_, i) => sec.rowHeights?.[i] ?? 0);
    next[at.r] = value ?? 0;
    onPatch({ rowHeights: next });
  }
  const selectedSpan = placed?.width ?? 1;
  const selectedStart = placed?.col ?? 0;
  const spanLimit = selectedSpan + ((right ?? left)?.width ?? 1) - 1;
  const selectedWidth = Array.from({ length: selectedSpan }, (_, k) => colWeight(selectedStart + k)).reduce((a, b) => a + b, 0);

  return (
    <div className="space-y-3">
      {current && (
        <div className="space-y-1">
          <Label htmlFor="receipt-edit-cell" className="text-xs font-semibold">选中单元格</Label>
          <Choose
            id="receipt-edit-cell"
            size="sm"
            value={`${at.r}:${at.c}`}
            options={cellOptions}
            onChange={(value) => {
              const option = cellOptions.find((item) => item.value === value);
              if (option) onSelect(option.position);
            }}
          />
        </div>
      )}
      <section aria-label="表格操作" className="space-y-2 rounded border bg-muted/25 p-2">
        <div className="flex flex-wrap items-center gap-1">
          <Button size="xs" variant="outline" onClick={() => apply("addRow")}>
            <PlusIcon />添加行
          </Button>
          <Button size="xs" variant="outline" disabled={rows.length <= 1} onClick={() => apply("deleteRow")}>
            <Trash2Icon />删除行
          </Button>
          <Button size="xs" variant="ghost" disabled={!canMoveGridRow(layout, at.r, at.r - 1)} onClick={() => apply("moveUp")} aria-label="上移行">
            <ArrowUpIcon />
          </Button>
          <Button size="xs" variant="ghost" disabled={!canMoveGridRow(layout, at.r, at.r + 1)} onClick={() => apply("moveDown")} aria-label="下移行">
            <ArrowDownIcon />
          </Button>
        </div>
        {placed && (
          <>
            <div className="flex flex-wrap gap-1">
              <Button size="xs" variant="outline" onClick={() => apply("addCell")} title="在选中格右侧添加空格">
                <PlusIcon />添加格
              </Button>
              <Button size="xs" variant="outline" disabled={!left && !right} onClick={() => apply("deleteCell")} title="删除选中格，由相邻同高的格子补齐">
                <Trash2Icon />删除格
              </Button>
              <Button size="xs" variant="outline" disabled={!right} onClick={() => apply("mergeRight")} title="与右侧同高的格子合并">
                向右合并
              </Button>
              <Button size="xs" variant="outline" disabled={!below} onClick={() => apply("mergeDown")} title="与下方同宽且对齐的格子合并">
                向下合并
              </Button>
              <Button size="xs" variant="outline" disabled={placed.width <= 1} onClick={() => apply("splitAcross")}>
                横向拆分
              </Button>
              <Button size="xs" variant="outline" disabled={placed.height <= 1} onClick={() => apply("splitDown")}>
                纵向拆分
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">向右合并需等高，向下合并需等宽对齐。合并保留选中格内容。</p>
          </>
        )}
      </section>
      {current && (
        <div className="space-y-1.5 rounded border border-primary/40 bg-muted/40 p-2">
          <h4 className="text-xs font-semibold">单元格属性</h4>
          {(current.rowspan ?? 1) > 1 && <p className="text-xs text-muted-foreground">纵跨 {current.rowspan} 行</p>}
          <Label className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
            标签文字
            <Input value={current.label ?? ""} onChange={(e) => patchCell({ label: e.target.value })} className="h-8 text-xs" />
          </Label>
          <Label className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
            绑定字段
            <Choose
              value={current.key ?? ""}
              onChange={(v) => {
                const def = spec.fields.find((f) => f.key === v);
                patchCell({ key: v || undefined, kind: def?.kind ?? "text", head: false });
              }}
              options={fieldOptions}
              size="sm"
              aria-label="绑定字段"
            />
          </Label>
          <div className="flex flex-wrap items-center gap-1.5">
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              跨列
              <Input
                type="number"
                min={1}
                max={spanLimit}
                value={selectedSpan}
                disabled={!left && !right}
                onChange={(e) => apply("resizeAcross", Number(e.target.value))}
                className="h-7 w-14 text-xs"
              />
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground" title="这一格所在列的总宽度（同一列的上下格一起变）">
              本格列宽
              <Input
                type="number"
                min={0.2}
                step={0.5}
                value={Number(selectedWidth.toFixed(2))}
                onChange={(e) => setSelectedWidth(Number(e.target.value))}
                className="h-7 w-14 text-xs"
              />
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              本行高 px
              <Input
                type="number"
                min={0}
                step={2}
                value={sec.rowHeights?.[at.r] || ""}
                placeholder="自动"
                onChange={(e) => setRowHeight(e.target.value ? Number(e.target.value) : null)}
                className="h-7 w-14 text-xs"
              />
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              字号
              <Choose
                value={String(current.fontSize ?? 12)}
                onChange={(v) => patchCell({ fontSize: Number(v) })}
                options={[10, 11, 12, 13, 14, 16, 18, 20].map((n) => ({ value: String(n), label: `${n}px` }))}
                size="sm"
                aria-label="字号"
              />
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground" title="这一格的行距倍数。自动=表头格沿票面 1.6、取值格 1.35；241 那种一行四栏的表格把字号调大时，先收表头格的行距，行高才不会跟着字号一起顶出纸。">
              行距
              <Choose
                value={String(current.lineHeight ?? "")}
                onChange={(v) => patchCell({ lineHeight: v ? Number(v) : undefined })}
                options={[{ value: "", label: "自动" }, ...[1.2, 1.3, 1.4, 1.6].map((n) => ({ value: String(n), label: String(n) }))]}
                size="sm"
                aria-label="行距"
              />
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Checkbox
                checked={!!current.head}
                onCheckedChange={(v) => patchCell({ head: v === true, key: v === true ? undefined : current.key })}
              />
              表头格
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[11px] text-muted-foreground">对齐</span>
            {(["left", "center", "right"] as const).map((a) => (
              <Button
                key={a}
                size="xs"
                variant={current.align === a ? "secondary" : "outline"}
                onClick={() => patchCell({ align: a })}
              >
                {({ left: "左", center: "中", right: "右" }[a])}
              </Button>
            ))}
            <span className="ml-1 text-[11px] text-muted-foreground">上下</span>
            {(["top", "middle", "bottom"] as const).map((a) => (
              <Button
                key={a}
                size="xs"
                variant={(current.valign ?? (current.head || !current.label ? "middle" : "top")) === a ? "secondary" : "outline"}
                onClick={() => patchCell({ valign: a })}
              >
                {({ top: "上", middle: "中", bottom: "下" }[a])}
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Checkbox checked={!!current.bold} onCheckedChange={(v) => patchCell({ bold: v === true })} />
              加粗
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Checkbox checked={!!current.italic} onCheckedChange={(v) => patchCell({ italic: v === true })} />
              斜体
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Checkbox checked={current.border !== false} onCheckedChange={(v) => patchCell({ border: v === true })} />
              框线
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Checkbox checked={!!current.nowrap} onCheckedChange={(v) => patchCell({ nowrap: v === true })} />
              不换行
            </label>
            {weightCell && (
              <label
                className="flex items-center gap-1 text-[11px] text-muted-foreground"
                title="关掉后这一格只印数字：单位写在表头那一格（如「单位：kg、元」「毛重（kg）」）时，值上再带一个 kg 既重复又挤窄列"
              >
                <Checkbox checked={current.showUnit !== false} onCheckedChange={(v) => patchCell({ showUnit: v === true })} />
                重量单位
              </label>
            )}
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              底色
              <input
                type="color"
                value={current.bg ?? "#ffffff"}
                onChange={(e) => patchCell({ bg: e.target.value })}
                className="h-6 w-8 cursor-pointer rounded border border-border bg-background p-0"
              />
              {current.bg && (
                <Button size="xs" variant="ghost" onClick={() => patchCell({ bg: undefined })}>
                  清除
                </Button>
              )}
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              内边距
              <Input
                type="number"
                min={0}
                max={20}
                value={current.padding ?? ""}
                placeholder="默认"
                onChange={(e) => patchCell({ padding: e.target.value ? Number(e.target.value) : undefined })}
                className="h-7 w-14 text-xs"
              />
            </label>
          </div>
        </div>
      )}
      <Collapsible>
        <CollapsibleTrigger
          render={<Button size="sm" variant="outline" />}
          className="group w-full justify-between"
        >
          各列宽度
          <ChevronDownIcon className="group-aria-expanded:rotate-180" />
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 pt-2">
          <div className="rounded border bg-background/60 p-1.5">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[10px] font-medium text-muted-foreground">列宽（相对份数，1 = 等宽）</span>
              <Button size="xs" variant="ghost" onClick={() => onPatch({ colWidths: undefined })}>
                恢复等宽
              </Button>
            </div>
            <div className="flex flex-wrap gap-1">
              {Array.from({ length: cols }, (_, i) => (
                <label key={i} className="flex items-center gap-0.5 text-[10px] text-muted-foreground" title={`第 ${i + 1} 列`}>
                  {i + 1}
                  <Input
                    type="number"
                    min={0.2}
                    step={0.5}
                    value={Number(colWeight(i).toFixed(2))}
                    onChange={(e) => {
                      const next = Array.from({ length: cols }, (_, k) => colWeight(k));
                      next[i] = Math.max(0.2, Number(e.target.value) || 1);
                      onPatch({ colWidths: next });
                    }}
                    className="h-6 w-12 px-1 text-[10px]"
                  />
                </label>
              ))}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/** 表格区：选数据集 + 选列 */function TablePicker({
  sec,
  scenario,
  onPatch,
}: {
  sec: ReceiptSection;
  scenario: ReceiptScenario;
  onPatch: (p: Partial<ReceiptSection>) => void;
}) {
  const spec = SCENARIOS[scenario];
  const tables = spec.tables ?? [];
  const current = tables.find((t) => t.dataset === sec.dataset) ?? tables[0];
  const cols = sec.columns ?? current?.columns.map((c) => c.key) ?? [];

  function setDataset(dataset: string) {
    const t = tables.find((x) => x.dataset === dataset);
    onPatch({ dataset, columns: t?.columns.map((c) => c.key) ?? [] });
  }
  function toggleCol(key: string, on: boolean) {
    onPatch({ columns: on ? [...cols, key] : cols.filter((k) => k !== key) });
  }

  if (!current) return <p className="text-xs text-muted-foreground">该场景没有可打印的表格数据。</p>;

  return (
    <div className="space-y-2">
      <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
        数据集
        <Choose value={sec.dataset ?? current.dataset} onChange={setDataset} options={tables.map((t) => ({ value: t.dataset, label: t.label }))} size="sm" aria-label="数据集" />
      </Label>
      <div className="grid grid-cols-2 gap-x-2 gap-y-1 rounded border bg-background/60 p-1.5">
        {current.columns.map((c) => (
          <label key={c.key} className="flex items-center gap-1.5 text-xs">
            <Checkbox checked={cols.includes(c.key)} onCheckedChange={(v) => toggleCol(c.key, v === true)} />
            <span>{c.label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** 署名区：可增删署名栏 */
function SignEditor({ sec, onPatch }: { sec: ReceiptSection; onPatch: (p: Partial<ReceiptSection>) => void }) {
  const signers = sec.signers ?? [];
  function setSigners(next: string[]) {
    onPatch({ signers: next });
  }
  return (
    <div className="space-y-1.5">
      {signers.map((s, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <Input value={s} onChange={(e) => setSigners(signers.map((x, j) => (j === i ? e.target.value : x)))} className="h-7 text-xs" />
          <Button size="xs" variant="ghost" onClick={() => setSigners(signers.filter((_, j) => j !== i))} aria-label="删除署名">
            <Trash2Icon />
          </Button>
        </div>
      ))}
      <Button size="xs" variant="outline" onClick={() => setSigners([...signers, "新署名"])}>
        <PlusIcon />
        添加署名栏
      </Button>
    </div>
  );
}
