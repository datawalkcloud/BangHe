/**
 * 出库单的「地磅称重」（02 §M11 F11.6、03 §9.12/§9.28，迁移 0029）。
 *
 * 这是磅房工作台③称重区（`workstation/WeighPanel`）的出库侧对应物：**同一块读数的样子、
 * 同一套现场纪律**，因为磅员在两个页面上干的是同一件事——车在磅上、手在键盘上。
 * 所以这里刻意照抄三条，不因"这是出库页"而走样：
 *  1. **读数未稳定不允许捕获**：按钮置灰并写出为什么灰（05 §5「禁用必须带文字」）。
 *  2. **毛重 / 皮重那一格本身就是手录入口**（2026-10-09 与③称重区同批改版，那块「手工录入读数」
 *     开关连同下面两个框一起撤了）：没捕过的格子直接是录入框，捕过的要改点数值右边的「修改」。
 *     仪表离线时不必先拨开关再点按钮——现场没道理为一台坏掉的串口卡住一车货。手录会标在单据的
 *     「重量来源」上（`weight_source`），迎检逐条核对就看这一格；出库侧这一格**看证据不粘滞**
 *     （`outbound.rs`：由"当前采用的那一捕是不是手录"决定，仪表恢复后重捕一次即改回「地磅」），
 *     与磅单那条"手录过就永久是手录"不同，别把两边的话术抄串。
 *  3. **毛皮齐备则净重必须为正**：判据在服务端（`outbound::capture`），这里只负责把那句中文
 *     原因原样透传——面板不自己编"保存失败"，现场要知道到底哪儿不对。
 *
 * 与③称重区的三处不同，是出库本身没有的东西，不是偷懒：
 *  - **没有价闸**（02 §F1.4）：出库单价随时可改，完成出库那一刻才复算货款；
 *  - **没有皮重容差**：`party.last_tare_01kg` 是售粮人反复送粮攒的历史皮，出库领出方没有；
 *  - **不推进状态机、不出票、不去结算**：出库链只有 `draft → done`，称重只是草稿期填数，
 *    出码单是波 3（票面码 `BH2`）的事。
 *
 * 读数流是全局那一条（`store/device.ts`，由 `AppShell` 挂载）：不需要在本页"先连磅"，
 * 磅房工作台上看到的读数，在这里同样看得到——台账里没启用的真磅时两边一起是"离线 + 同一句原因"。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PencilIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { OUTBOUND_STATUS } from "@/lib/constants";
import { grabCaptureFrames } from "@/lib/local-camera";
import { dateTime, fromKg, money, toKg, weight, weightUnit } from "@/lib/format";
import {
  missingOutboundFields,
  outboundDraftOf,
  outboundGoodsFen,
  outboundNumbers,
  outboundSaveInput,
  type OutboundDraft,
} from "@/lib/outbound-form";
import { useDeviceStore } from "@/store/device";
import { actorId, useSession } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { WeightDisplay } from "@/components/business/WeightDisplay";
import { InlineNumField } from "@/components/business/NumField";
import { CapturePhotoThumb } from "@/components/business/CapturePhotoThumb";
import { ToneBadge, WeightSourceBadge } from "@/components/business/badges";
import { ScaleSwitcher } from "@/components/business/ScaleSwitcher";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "cn";
import type { DeviceConfig, OutboundDetail } from "@/mock/types";

type WeighType = "gross" | "tare";

const LABEL: Record<WeighType, string> = { gross: "毛重", tare: "皮重" };

const PIECE_AUTO_SAVE_MS = 800;

/** 工作台共享草稿版：数量只改 `OutboundDraft`，保存仍由「销售单」区统一自动落库。 */
function OutboundPieceDraftPanel({
  draft,
  patch,
  editable,
  order,
}: {
  draft: OutboundDraft;
  patch: (p: Partial<OutboundDraft>) => void;
  editable: boolean;
  order: OutboundDetail | null;
}) {
  const unit = "件/袋";
  const nums = outboundNumbers(draft);
  const goods = outboundGoodsFen(draft);
  const missing = missingOutboundFields(draft);
  return (
    <div className="flex flex-col gap-3">
      <div className="border bg-muted/20 p-3 text-xs">
        <p className="font-medium text-foreground">按件 / 按袋计量</p>
        <p className="mt-1 text-muted-foreground">净重 = {unit}数 × 每{unit}重量，不走地磅；改完由销售单区自动保存。</p>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {unit}数（必填）
          <Input aria-label={`${unit}数`} inputMode="numeric" className="tnum" disabled={!editable} value={draft.piece_count} onChange={(e) => patch({ piece_count: e.target.value })} placeholder="如 120" />
        </Label>
        <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
          每{unit}重量（kg，必填）
          <Input aria-label={`每${unit}重量`} inputMode="decimal" className="tnum" disabled={!editable} value={draft.piece_weight_kg} onChange={(e) => patch({ piece_weight_kg: e.target.value, bag_type_id: "" })} placeholder="如 25" />
        </Label>
        {draft.kind === "sale" ? (
          <>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              计价方式
              <Choose
                aria-label="按件按袋计价方式"
                disabled={!editable}
                value={draft.piece_price_mode}
                onChange={(v) => {
                  const pm = v as "piece" | "weight";
                  patch(pm === "weight" ? { piece_price_mode: pm, price_yuan_piece: "" } : { piece_price_mode: pm, price_yuan_kg: "" });
                }}
                options={[{ value: "piece", label: `按${unit}（元/${unit}）` }, { value: "weight", label: "按公斤" }]}
              />
            </Label>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {draft.piece_price_mode === "weight" ? "单价（元/公斤，必填）" : `单价（元/${unit}，必填）`}
              <Input
                aria-label={draft.piece_price_mode === "weight" ? "单价（元/公斤）" : `单价（元/${unit}）`}
                inputMode="decimal"
                className="tnum"
                disabled={!editable}
                value={draft.piece_price_mode === "weight" ? draft.price_yuan_kg : draft.price_yuan_piece}
                onChange={(e) => patch(draft.piece_price_mode === "weight" ? { price_yuan_kg: e.target.value } : { price_yuan_piece: e.target.value })}
                placeholder="如 30.00"
              />
            </Label>
          </>
        ) : null}
      </div>
      <div className="grid gap-2 border bg-muted/20 p-3 text-xs sm:grid-cols-3">
        <div>
          <span className="block text-muted-foreground">折算净重</span>
          <span className="tnum font-semibold text-foreground">{nums.net01 == null ? "—" : weight(nums.net01)}</span>
        </div>
        {draft.kind === "sale" ? (
          <div>
            <span className="block text-muted-foreground">货款试算</span>
            <span className="tnum font-semibold text-foreground">{money(goods)}</span>
          </div>
        ) : (
          <div>
            <span className="block text-muted-foreground">单据类型</span>
            <span className="font-semibold text-foreground">登记出库</span>
          </div>
        )}
        <div>
          <span className="block text-muted-foreground">还差</span>
          <span className={cn("font-semibold", missing.length || nums.bad ? "text-warning" : "text-primary")}>{missing.length ? missing.join("、") : nums.bad ?? "可保存"}</span>
        </div>
      </div>
      {!order ? <p className="text-[11px] text-muted-foreground">还没取号：数量先填着，销售单区填齐必填项后会自动取号并保存。</p> : null}
    </div>
  );
}

/**
 * 按件/按袋商品的「计量」面板：不显示地磅读数，也不要求选袋型。
 * 这里直接维护数量 × 每件（每袋）重量，净重和货款照出库单同一套折算公式回显。
 */
function OutboundPieceMeasurePanel({ order, editable }: { order: OutboundDetail | null; editable: boolean }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(() => outboundDraftOf(order));
  const [savedFp, setSavedFp] = useState(() => JSON.stringify(outboundDraftOf(order)));
  const [err, setErr] = useState<string | null>(null);
  const submitted = useRef<string | null>(null);
  const failedFp = useRef<string | null>(null);
  const mutateRef = useRef<(v: { fp: string; input: ReturnType<typeof outboundSaveInput> }) => void>(() => undefined);

  const patch = useCallback((p: Partial<typeof draft>) => setDraft((v) => ({ ...v, ...p })), []);
  const fp = JSON.stringify(draft);
  const dirty = fp !== savedFp;
  const nums = outboundNumbers(draft);
  const goods = outboundGoodsFen(draft);
  const missing = missingOutboundFields(draft);
  const savable = editable && order != null && missing.length === 0 && nums.bad == null;

  useEffect(() => {
    const next = outboundDraftOf(order);
    setDraft(next);
    setSavedFp(JSON.stringify(next));
    submitted.current = null;
    failedFp.current = null;
    setErr(null);
  }, [order?.order_no, order?.sale_mode, order?.piece_count, order?.piece_weight_01kg, order?.price_fen_per_piece, order?.price_fen_per_ton]);

  const save = useMutation({
    mutationFn: (arg: { fp: string; input: ReturnType<typeof outboundSaveInput> }) =>
      api.saveOutbound(arg.input).then((row) => ({ row, fp: arg.fp })),
    onSuccess: ({ fp: done }) => {
      setSavedFp(done);
      setErr(null);
      submitted.current = null;
      failedFp.current = null;
      void qc.invalidateQueries({ queryKey: ["outbound"] });
      void qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (e: Error, arg) => {
      failedFp.current = arg.fp;
      submitted.current = null;
      setErr(e.message);
    },
  });
  mutateRef.current = save.mutate;

  useEffect(() => {
    if (!savable || !dirty || failedFp.current === fp) return;
    const t = setTimeout(() => {
      if (submitted.current === fp) return;
      submitted.current = fp;
      mutateRef.current({ fp, input: outboundSaveInput(draft, order?.order_no ?? null, actorId(), {}) });
    }, PIECE_AUTO_SAVE_MS);
    return () => clearTimeout(t);
  }, [savable, dirty, fp, draft, order?.order_no]);

  const unit = "件/袋";
  const statusText = err
    ? `没存上：${err}`
    : save.isPending || submitted.current === fp
      ? "保存中…"
      : dirty
        ? savable ? "待保存…" : `还差：${missing.join("、") || nums.bad}`
        : "已保存";

  return (
    <div className="flex flex-col gap-3">
      <div className="border bg-muted/20 p-3 text-xs">
        <p className="font-medium text-foreground">按件 / 按袋计量</p>
        <p className="mt-1 text-muted-foreground">
          净重 = {unit}数 × 每{unit}重量，不走地磅；库存按折算净重扣账。
        </p>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {unit}数（必填）
          <Input
            aria-label={`${unit}数`}
            inputMode="numeric"
            className="tnum"
            disabled={!editable}
            value={draft.piece_count}
            onChange={(e) => patch({ piece_count: e.target.value })}
            placeholder="如 120"
          />
        </Label>
        <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
          每{unit}重量（kg，必填）
          <Input
            aria-label={`每${unit}重量`}
            inputMode="decimal"
            className="tnum"
            disabled={!editable}
            value={draft.piece_weight_kg}
            onChange={(e) => patch({ piece_weight_kg: e.target.value, bag_type_id: "" })}
            placeholder="如 10"
          />
        </Label>
        {draft.kind === "sale" ? (
          <>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              计价方式
              <Choose
                aria-label="按件按袋计价方式"
                disabled={!editable}
                value={draft.piece_price_mode}
                onChange={(v) => {
                  const pm = v as "piece" | "weight";
                  patch(pm === "weight" ? { piece_price_mode: pm, price_yuan_piece: "" } : { piece_price_mode: pm, price_yuan_kg: "" });
                }}
                options={[{ value: "piece", label: `按${unit}（元/${unit}）` }, { value: "weight", label: "按公斤" }]}
              />
            </Label>
            <Label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {draft.piece_price_mode === "weight" ? "单价（元/公斤，必填）" : `单价（元/${unit}，必填）`}
              <Input
                aria-label={draft.piece_price_mode === "weight" ? "单价（元/公斤）" : `单价（元/${unit}）`}
                inputMode="decimal"
                className="tnum"
                disabled={!editable}
                value={draft.piece_price_mode === "weight" ? draft.price_yuan_kg : draft.price_yuan_piece}
                onChange={(e) => patch(draft.piece_price_mode === "weight" ? { price_yuan_kg: e.target.value } : { price_yuan_piece: e.target.value })}
                placeholder="如 30.00"
              />
            </Label>
          </>
        ) : null}
      </div>

      <div className="grid gap-2 border bg-muted/20 p-3 text-xs sm:grid-cols-3">
        <div>
          <span className="block text-muted-foreground">折算净重</span>
          <span className="tnum font-semibold text-foreground">{nums.net01 == null ? "—" : weight(nums.net01)}</span>
        </div>
        {draft.kind === "sale" ? (
          <div>
            <span className="block text-muted-foreground">货款试算</span>
            <span className="tnum font-semibold text-foreground">{money(goods)}</span>
          </div>
        ) : (
          <div>
            <span className="block text-muted-foreground">单据类型</span>
            <span className="font-semibold text-foreground">登记出库</span>
          </div>
        )}
        <div>
          <span className="block text-muted-foreground">保存状态</span>
          <span className={cn("font-semibold", err ? "text-destructive" : save.isPending ? "text-primary" : "text-foreground")}>{statusText}</span>
        </div>
      </div>

      {!order ? (
        <p className="text-xs text-muted-foreground">还没选单据：左边点一张草稿，或先新建一张销售单。</p>
      ) : !editable ? (
        <p className="text-xs text-muted-foreground">
          {order.status === "draft" ? "当前岗位不能修改数量，需要值仓 / 站长 / 磅员 / 登记员。" : "本单已过账，数量与重量不能再改；要更正只能红冲后另开一张。"}
        </p>
      ) : null}
    </div>
  );
}

export function OutboundWeighPanel({
  order,
  outboundDraft,
  onPatch,
  scales = [],
  onSelectScale,
  switchingScale = false,
  captureCams = [],
  anyCamOnline = false,
}: {
  /** 当前选中的出库单；工作台在**没点中草稿**时也铺这一格，那时传 null：读数与切磅照看，捕获灰着 */
  order: OutboundDetail | null;
  /** 工作台共享的出库草稿；有它时「计量」区直接改这份待保存数据 */
  outboundDraft?: OutboundDraft | null;
  onPatch?: (p: Partial<OutboundDraft>) => void;
  /**
   * 台账里启用的真磅（`kind='scale' && is_enabled=1 && is_mock=0`）。
   * 两台以上时头部给「切换当前磅」下拉，与工作台③称重区同一套：切的是台账里的当前磅，
   * `weigh_record.device_id` 与整量化跟着走。不传时这一格不渲染——详情页保持原样。
   */
  scales?: DeviceConfig[];
  onSelectScale?: (code: string) => void;
  switchingScale?: boolean;
  /**
   * 勾了「过磅抓拍」的相机（与磅单侧同源）。过磅时前端为它们就地取帧
   * （`grabCaptureFrames` 只处理本机 USB 相机，IP 机由服务端抓图）。详情页不传＝不抓拍。
   */
  captureCams?: DeviceConfig[];
  /** 台账在线的 IP 相机声明：服务端值得去抓；本机取到帧也照样想落 */
  anyCamOnline?: boolean;
}) {
  const scale = useDeviceStore((s) => s.scale);
  const can = useSession((s) => s.can);
  const qc = useQueryClient();

  /**
   * 毛重 / 皮重那一格里正在敲的文本（公斤，**不预先换算**）。存字符串而不是 0.1kg 整数：
   * `"42."` 折成 420 再回填就把小数点吞了。换算留到提交那一步（`draftOf`）。
   */
  const [draft, setDraft] = useState<Record<WeighType, string>>({ gross: "", tare: "" });
  /** 已捕获的那一格被人点「修改」开了口（没捕过的格子本来就是框，不需要这个标记） */
  const [editing, setEditing] = useState<Record<WeighType, boolean>>({ gross: false, tare: false });
  const [flash, setFlash] = useState<WeighType | null>(null);
  const grossRef = useRef<HTMLInputElement>(null);
  const tareRef = useRef<HTMLInputElement>(null);

  const editable = order?.status === "draft" && can("outbound.create");
  const scaleDown = !scale.connected;

  /** 这一项此刻库里采用的读数（`null`＝还没捕过） */
  function adopted01(type: WeighType): number | null {
    return (type === "gross" ? order?.gross_weight_01kg : order?.tare_weight_01kg) ?? null;
  }

  /** 这一格该不该是录入框：没捕过天然是框；捕过了要本人点「修改」。过账后整块是死的 */
  function cellIsOpen(type: WeighType): boolean {
    return editable && (adopted01(type) == null || editing[type]);
  }

  /**
   * 主按钮这一捕按什么提交：`true`＝提交这一格里敲的数（手录），`false`＝捕地磅读数。
   * 框里有人敲了数就听人的；仪表离线且这一格还空着时，这一格是唯一的路。
   */
  function submitsManual(type: WeighType): boolean {
    return draft[type].trim() !== "" || (scaleDown && adopted01(type) == null);
  }

  /** 按钮上的动词跟着这一格的实际走法变：捕读数 / 录一个新数 / 改一个已捕获的数 */
  function cellActionLabel(type: WeighType): string {
    if (!submitsManual(type)) return `捕获${LABEL[type]}`;
    return adopted01(type) == null ? `录入${LABEL[type]}` : `保存${LABEL[type]}`;
  }

  /**
   * 待捕项：缺哪项优先提示哪项，两项都有则为复称。
   * 与③称重区同一个判法——出库也没有「必须先称毛重」的强制顺序（03 §9.28）。
   */
  const next: WeighType | null = !order
    ? null
    : order.gross_weight_01kg == null
      ? "gross"
      : order.tare_weight_01kg == null
        ? "tare"
        : null;

  const capture = useMutation({
    mutationFn: async (a: { weigh_type: WeighType; weight_01kg: number; source: "scale" | "manual" }) => {
      // 本机摄像头：先就地取帧再提交（与③称重区同一条 `grabCaptureFrames`）；
      // 取不到就按无抓拍提交，抓拍失败不该拖住这次称重。
      const frames = await grabCaptureFrames(captureCams);
      return api.captureOutbound({
        order_no: order!.order_no,
        weigh_type: a.weigh_type,
        weight_01kg: a.weight_01kg,
        source: a.source,
        // 真机流的原帧是迎检时唯一能对回仪表报文的证据；只有演示流才合成个样子
        raw_frame: a.source === "scale" ? (scale.rawFrame ?? `=W${(a.weight_01kg / 10).toFixed(1)}kg ST`) : null,
        operator_id: actorId(),
        // 台账在线的 IP 机值得服务端去抓（即便本机一台没取到帧）；本机取到帧也照样想落
        has_photo: anyCamOnline,
        frames,
      });
    },
    onSuccess: (o, a) => {
      setFlash(a.weigh_type);
      window.setTimeout(() => setFlash(null), 700);
      const tag = a.source === "manual" ? "（手录）" : "";
      toast.success(`${LABEL[a.weigh_type]} ${weight(a.weight_01kg)} 已捕获${tag}`);
      // 手录落库成功即收掉这一格的录入框：留着残值，下一单点一下就把上一单的数记进来了
      setDraft((v) => ({ ...v, [a.weigh_type]: "" }));
      setEditing((v) => ({ ...v, [a.weigh_type]: false }));
      // 出库单详情与列表是同一条 query 前缀（["outbound", 单号] / ["outbound", filters]）
      qc.invalidateQueries({ queryKey: ["outbound"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      if (o && o.gross_weight_01kg != null && o.tare_weight_01kg != null) {
        toast.info(`净重 ${weight(o.gross_weight_01kg - o.tare_weight_01kg)}，核对无误后点「${o.kind === "sale" ? "完成销售" : "完成出库"}」扣减库存`);
      }
    },
    // Rust 回的是人话（"毛重不高于皮重…"），原样透传，不吞原因
    onError: (e: Error) => toast.error(`捕获失败：${e.message}`),
  });

  function submit(type: WeighType, value01kg: number, source: "scale" | "manual") {
    if (!order) {
      toast.warning("还没选单据：左边点一张草稿，或按「新建销售单」现开一张，取到号才能捕获。");
      return;
    }
    if (!editable) {
      toast.error("只有草稿单能称重；本单已过账或当前岗位无权操作");
      return;
    }
    if (value01kg <= 0) {
      toast.error("读数必须大于 0；空车没上磅就先别记这一笔");
      return;
    }
    capture.mutate({ weigh_type: type, weight_01kg: value01kg, source });
  }

  /** 框里那个文本 → 0.1kg 整数。空串 / 只剩一个负号＝**还没录**（`null`），不当 0 处理 */
  function draftOf(type: WeighType): number | null {
    const t = draft[type].trim();
    if (t === "" || t === "-") return null;
    return fromKg(t);
  }

  /**
   * 提交这一格里敲的数（手录）。格子里按回车、点主按钮「录入… / 保存…」走的都是这里。
   * 框里空着就提示 + 送光标，**绝不退回去捕地磅读数**——人已经在框里按了回车，框就是他的意图。
   */
  function commitCell(type: WeighType) {
    const v = draftOf(type);
    if (v == null) {
      toast.warning(`请先录入${LABEL[type]}读数`);
      (type === "gross" ? grossRef : tareRef).current?.focus();
      return;
    }
    submit(type, v, "manual");
  }

  /** 点「修改」：把已捕获的读数原样填进框里整段选中。光标等框真渲染出来再送，当场 focus 是空操作 */
  function startEditCell(type: WeighType) {
    const v = adopted01(type);
    setEditing((s) => ({ ...s, [type]: true }));
    setDraft((s) => ({ ...s, [type]: v == null ? "" : String(toKg(v)) }));
    const input = type === "gross" ? grossRef : tareRef;
    requestAnimationFrame(() => input.current?.select());
  }

  /** 取消修改 / 按 Esc：退回只读，框里那个数一个字都不落库 */
  function cancelEditCell(type: WeighType) {
    setEditing((s) => ({ ...s, [type]: false }));
    setDraft((s) => ({ ...s, [type]: "" }));
  }

  function captureLive(type: WeighType) {
    if (submitsManual(type)) {
      commitCell(type);
      return;
    }
    if (!scale.connected) {
      toast.error(scale.error ? `仪表离线：${scale.error}` : "仪表离线，请在毛重 / 皮重那一格手工录入");
      return;
    }
    if (!scale.stable) {
      toast.warning("读数未稳定，请等车辆停稳后再捕获");
      return;
    }
    submit(type, scale.weight01kg, "scale");
  }

  // 换单即清空整组录入框与「修改」态：残值留在框里是串单的头号来源
  useEffect(() => {
    setDraft({ gross: "", tare: "" });
    setEditing({ gross: false, tare: false });
  }, [order?.order_no]);

  const records = order?.records ?? [];
  const weighed = order?.gross_weight_01kg != null || order?.tare_weight_01kg != null;
  const pieceMode = outboundDraft?.sale_mode === "piece" || order?.sale_mode === "piece";

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">计量</CardTitle>
        <CardAction className="flex items-center gap-2 text-xs text-muted-foreground">
          {pieceMode ? (
            <span>按件 / 按袋</span>
          ) : (
            <>
              {/* 一站两磅：与③称重区同一处切，切的是台账"当前磅"，落库归属跟着一起挪 */}
              <ScaleSwitcher scales={scales} liveCode={scale.code} onSelect={onSelectScale} switching={switchingScale} />
              {/* 读数归属说清是哪台磅：一站两磅时"这条读数是哪个坑称的"是要问得出来的 */}
              {scale.code ? `${scale.code}${scale.port ? ` · ${scale.port}` : ""}` : "未取到设备读数"}
            </>
          )}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {pieceMode ? (
          outboundDraft && onPatch ? (
            <OutboundPieceDraftPanel draft={outboundDraft} patch={onPatch} editable={editable} order={order} />
          ) : (
            <OutboundPieceMeasurePanel order={order} editable={editable} />
          )
        ) : (
        <div
          className={cn(
            "flex flex-col sm:flex-row items-stretch justify-between gap-3 border bg-muted/20 p-3 transition-colors",
            flash && "border-success bg-success-bg",
            !scale.connected && "bg-muted/50",
          )}
        >
          <div className="flex min-w-0 flex-1 flex-col justify-between gap-1">
            <span className="text-[11px] font-medium text-muted-foreground">地磅实时读数</span>
            <WeightDisplay
              value01kg={scale.connected ? scale.weight01kg : null}
              stable={scale.stable}
              connected={scale.connected}
              size="lg"
              unit={weightUnit(scale.unit)}
            />
            <span className="text-[11px] text-muted-foreground">
              {scale.connected
                ? scale.stable
                  ? "读数稳定，可以捕获"
                  : "读数变动中，等车辆停稳"
                : (scale.error ?? "仪表离线")}
            </span>
          </div>

          <div className="flex shrink-0 min-w-[240px] flex-col justify-between gap-2 border-t sm:border-l sm:border-t-0 pt-2 sm:pt-0 sm:pl-3">
            <div className="flex flex-col gap-1">
              <span className="border-b pb-0.5 text-[11px] font-medium text-muted-foreground">本单实测重量</span>
              {/*
                毛重 / 皮重这两行**本身就是手录的入口**，与③称重区同一副样子（05 §4 ③）：
                没捕过的格子直接是录入框，捕过的退回只读、数值右边一只「修改」。
                过账之后 `editable` 为假，两行一律只读——那时要更正只能红冲另开一张。
              */}
              {(["gross", "tare"] as WeighType[]).map((t) => {
                const v01 = adopted01(t);
                const captured = v01 != null;
                return (
                  <div key={t} className="flex items-center justify-between gap-2 text-xs">
                    <span className="shrink-0 text-muted-foreground">{LABEL[t]}</span>
                    {cellIsOpen(t) ? (
                      <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
                        <InlineNumField
                          id={`ob-cell-${t}`}
                          inputRef={t === "gross" ? grossRef : tareRef}
                          text={draft[t]}
                          onText={(v) => setDraft((s) => ({ ...s, [t]: v }))}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitCell(t);
                            else if (e.key === "Escape" && captured) cancelEditCell(t);
                          }}
                          placeholder={captured ? "" : "待捕获"}
                          unit="kg"
                          size="sm"
                          className="w-[104px] shrink-0"
                        />
                        {captured && (
                          <Button
                            size="xs"
                            variant="ghost"
                            className="h-6 shrink-0 px-1 text-muted-foreground"
                            disabled={capture.isPending}
                            onClick={() => cancelEditCell(t)}
                          >
                            取消
                          </Button>
                        )}
                      </div>
                    ) : (
                      <span className="flex min-w-0 items-center justify-end gap-1">
                        <span className="tnum font-semibold text-foreground">{captured ? weight(v01) : "待捕获"}</span>
                        {captured && editable && (
                          <Button
                            size="xs"
                            variant="ghost"
                            className="h-5 shrink-0 gap-0.5 px-1 text-[11px] text-muted-foreground hover:text-foreground"
                            title={`修改${LABEL[t]}：改完按回车，或点下面的「保存${LABEL[t]}」`}
                            disabled={capture.isPending}
                            onClick={() => startEditCell(t)}
                          >
                            <PencilIcon className="size-3" />
                            修改
                          </Button>
                        )}
                      </span>
                    )}
                  </div>
                );
              })}
              <div className="flex items-center justify-between gap-2 border-t pt-0.5 text-xs">
                <span className="font-semibold text-foreground">净重（毛 − 皮）</span>
                <span className="tnum text-sm font-bold text-primary">
                  {order?.net_weight_01kg != null ? weight(order.net_weight_01kg) : "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">重量来源</span>
                {order ? <WeightSourceBadge source={order.weight_source} /> : <span className="tnum">—</span>}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {(["gross", "tare"] as WeighType[]).map((t) => (
                <Button
                  key={t}
                  size="sm"
                  variant={next === t ? "default" : "outline"}
                  disabled={
                    !editable ||
                    capture.isPending ||
                    (!submitsManual(t) && (!scale.connected || !scale.stable))
                  }
                  onClick={() => captureLive(t)}
                  className="text-xs"
                >
                  {cellActionLabel(t)}
                </Button>
              ))}
            </div>
          </div>
        </div>
        )}

        {!pieceMode && (
          <>
            {!editable ? (
              <p className="text-xs text-muted-foreground">
                {!order
                  ? "还没选单据：左边点一张草稿，或按上方「新建销售单」现开一张。取到号之后这里才落重量，实时读数与切磅现在就能看。"
                  : order.status === "draft"
                    ? "当前岗位不能称重，需要值仓 / 站长 / 磅员 / 登记员。"
                    : `本单${OUTBOUND_STATUS[order.status].label}，重量已进库存账，不能再称重；要更正只能红冲后另开一张。`}
              </p>
            ) : null}

            {editable && scaleDown && (
              <p className="text-xs text-destructive">
                仪表离线{scale.error ? `：${scale.error}` : ""}。照仪表小票上的数敲进「毛重 / 皮重」两格，按回车即可。
              </p>
            )}
            {/*
              手录的后果**只在框里真有数的时候说**：没捕过的那一格本来就是框，空着的时候说这句是噪音。
              出库侧与磅单不同——`outbound.rs` 判 `weight_source` **看证据不粘滞**（当前采用的那一捕
              是不是手录），所以这里可以写明"仪表恢复后重捕一次即改回地磅"；那句话在③称重区是假的。
            */}
            {editable && (draft.gross.trim() !== "" || draft.tare.trim() !== "") && (
              <p className="text-[11px] text-warning">
                框里这个数按「手录」记在本单的「重量来源」上；仪表恢复后重新捕获一次即改回「地磅」，旧记录保留。
              </p>
            )}

            {records.length > 0 ? (
          <div className="flex flex-col gap-1">
            <p className="text-[11px] font-medium text-muted-foreground">
              称重轨迹 {records.length} 次
              {records.some((r) => r.source === "manual") && <span className="text-warning">（含手录）</span>}
              <span className="ml-1 font-normal">复称不删旧记录，只把「采用」标记挪到最新一次</span>
            </p>
            <ul className="flex flex-col gap-0.5 text-[11px]">
              {records.map((r) => (
                <li key={r.id} className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
                  <span className={cn("tnum", r.is_adopted ? "font-semibold text-foreground" : "line-through")}>
                    {LABEL[r.weigh_type]} {weight(r.weight_01kg)}
                  </span>
                  <span className="tnum">{dateTime(r.captured_at).slice(5)}</span>
                  <span>{r.source === "scale" ? r.device_code : "手录"}</span>
                  {!!r.is_adopted && <ToneBadge tone="success">采用</ToneBadge>}
                </li>
              ))}
            </ul>
          </div>
        ) : order ? (
          <p className="text-xs text-muted-foreground">
            {weighed
              ? "本单已记录毛重 / 皮重，但称重轨迹读不出来，请让站长核查数据。"
              : "还没上过磅，当前净重是手填的。上过磅后改重量只走这一块，表单里的净重格会锁定。"}
          </p>
        ) : null}
          </>
        )}

        {(() => {
          const photos = order?.photos ?? [];
          if (photos.length === 0) return null;
          return (
            <div className="flex flex-col gap-1.5 border-t pt-2">
              <p className="text-[11px] font-medium text-muted-foreground">
                过磅抓拍 {photos.length} 张
                <span className="ml-1 font-normal">一次称重最多 3 台相机各一张；离线的那台按「无抓拍」留痕</span>
              </p>
              <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {photos.map((p) => (
                  <li key={p.id} className="min-w-0">
                    <CapturePhotoThumb photo={p} />
                  </li>
                ))}
              </ul>
            </div>
          );
        })()}
      </CardContent>
    </Card>
  );
}
