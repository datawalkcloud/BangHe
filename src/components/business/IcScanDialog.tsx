/**
 * 「请放置 IC 卡 → 登记入库」单弹窗（流转卡卡池；卡号登记得在弹窗内一次性闭环）。
 *
 * 业务节奏：操作员点一次按钮开弹窗，把卡贴上感应区，弹窗自动走完「监听→读卡→录入贴签→提交」
 * 四步，中间不让操作员来回切两屏——所以传统"页面放卡号栏 + 读卡按钮 + 登记按钮"那一段
 * 整个儿被这个弹窗接走，留在 CardsPage 顶部 actions 的只是一个"读卡登记"触发按钮。
 *
 * 三态机器：
 *  - `scanning`：起一轮 `ic.watch()`，听着感应区。读到新卡号或用户按"手工录入"进 ready；
 *  - `ready`：卡号就位（读到的或手输的），可加贴签、可"再刷一张"换卡；
 *    传了 `findExisting` 时，若这张卡**已在卡池**，此态自动切成「编辑贴签编号」：带出当前贴签、
 *    提交按钮改成「保存贴签」（走的仍是同一条 `onRegister`→后端在册卡只补写贴签、不动占用态），
 *    卡号本身出厂不可改、只读展示。
 *  - 卡号来源分两种：`ic.watch()` 刷出来的（`scanLocked`）一律锁死输入框、不许手改——UID 是这张
 *    卡的唯一身份，改了就对不上实体卡；只有走「手工录入」放弃监听的入口，卡号框才可自己敲（读卡器坏时的退路）。
 *  - `submitting`：调 `onRegister` 中，成功 toast + 关弹窗 + `onRegistered`；失败 toast.error 留 ready 让用户改。
 *
 * 倒计时只在 scanning 阶段走；ready 与 submitting 阶段不算监听时长，弹窗可以一直挂着。
 *
 * 两条停止口径（都算正常结束、不留后台轮询）：
 *  - 倒计时走完：没人放卡，弹提示后关掉；
 *  - 用户提前关闭（右上角叉 / 取消监听 / Esc）：立刻 `stopWatch`。
 *
 * 监听期间的"没检测到卡/密钥不对"只走 `watchNote` 显示在弹窗里；
 * 设备故障走 `ic.error`，区别于"找不到卡"软失败。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, CreditCardIcon, KeyboardIcon, ScanLineIcon } from "lucide-react";
import { toast } from "sonner";
import { useDeviceStore } from "@/store/device";
import { announce } from "@/lib/voice-prompt";
import { useReaderPromptVoice } from "@/hooks/useVoicePrompt";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { KeypadInput, alnumKeys } from "@/components/ui/keypad";

interface IcScanDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** scanning 阶段到点自动收工；ready 与 submitting 阶段不算时长 */
  timeoutSeconds?: number;
  /** 提交前的字段校验：按字段返回人类可读错误（红框+红字直接标在该输入框上），全部缺省 = 通过 */
  validate?: (input: { card_no: string; label: string }) => Partial<Record<"card_no" | "label", string>>;
  /** 真正登记的实现：弹窗只 await 一次；抛错时弹窗里 toast.error 并留在 ready 阶段 */
  onRegister: (input: { card_no: string; label: string }) => Promise<void>;
  /** 登记成功后才回调（弹窗已关上），通常用来 invalidate 列表 */
  onRegistered?: (card_no: string) => void;
  /**
   * 查这张卡是否已在卡池：读到/手输卡号后调一次。给得出 `{ label }` = 已在册（贴签编号可就地编辑），
   * 给 `null` = 不在册（走原来的「登记入库」）。省略即永远按「登记入库」处理。
   * 已在册时提交走的仍是同一条 `onRegister`（后端 `card_pool_register` 对在册卡只补写贴签/备注、不动占用态）。
   */
  findExisting?: (card_no: string) => { label: string | null } | null;
}

const RING_R = 62;
const RING_C = 2 * Math.PI * RING_R;

/**
 * 扫描态标题与提示语音共用这一句：屏幕上写什么，喇叭里就念什么。
 * 只挂在弹窗开合上——读到卡进「登记入库」阶段、或点「再刷一张」回到寻卡，都不重播也不打断
 * 正在念的半句（那一瞬操作员正看着卡号出来，再念一遍纯属抢话）。
 */
const VOICE_ALOUD = "请将流转卡平放在读卡器感应区";

/** 字段级校验错误的空态（红框+红字按字段挂，不再在表单下方聚合清单） */
const NO_ERRORS: { card_no: string; label: string } = { card_no: "", label: "" };

/**
 * 扫描态的画面：感应区圆环 + 倒计时 progress；中央 IC 卡示意，三层感应弧由内向外依次亮，
 * 表达"把卡贴上"而不是"扫一下"。
 */
function ScanningArt() {
  return (
    <div aria-hidden className="relative size-[84px]">
      <span className="absolute left-[8px] top-[10px] h-[60px] w-[68px] rounded-[6px] bg-border/60" />
      <span className="absolute left-[4px] top-[6px] flex h-[60px] w-[68px] flex-col rounded-[6px] border border-border bg-card">
        <span className="flex h-[26px] items-center justify-center border-b border-border/60 px-1">
          <span className="tnum text-[8px] text-muted-foreground">卡号待读入…</span>
        </span>
        <span className="relative flex-1">
          <span className="absolute left-[6px] top-[7px] h-[10px] w-[12px] rounded-[1.5px] bg-warning/85 ring-1 ring-warning/30" />
          <span className="absolute left-[8px] top-[9px] h-[6px] w-[8px] rounded-[1px] border border-warning/55" />
        </span>
      </span>
      <svg viewBox="0 0 18 14" className="absolute left-[53px] top-[16px] h-[14px] w-[20px]">
        {[
          { d: "M3 11 A5 5 0 0 1 13 11", delay: 0 },
          { d: "M1.5 12.5 A8 8 0 0 1 14.5 12.5", delay: 220 },
          { d: "M0 14 A11 11 0 0 1 16 14", delay: 440 },
        ].map((arc) => (
          <path
            key={arc.delay}
            d={arc.d}
            fill="none"
            strokeWidth="1.6"
            strokeLinecap="round"
            className="motion-safe:animate-pulse stroke-primary/60"
            style={{ animationDelay: `${arc.delay}ms` }}
          />
        ))}
      </svg>
    </div>
  );
}

/** 卡号太长（14 hex）全压上去会糊掉，存根取头 6 + 尾 4，对一张实卡来说足够对上号 */
const maskSn = (sn: string) => `${sn.slice(0, 6)} · ${sn.slice(-4)}`;

export function IcScanDialog({
  open,
  onOpenChange,
  timeoutSeconds = 60,
  validate,
  onRegister,
  onRegistered,
  findExisting,
}: IcScanDialogProps) {
  const watchNote = useDeviceStore((s) => s.reader.ic.watchNote);
  const icError = useDeviceStore((s) => s.reader.ic.error);
  /** store 的 ic.last 给扫描态做"上一次"占位（页面级监听留下的卡号）：命中后立刻被自己覆盖 */
  const lastFromStore = useDeviceStore((s) => s.reader.ic.last);
  // 弹出即念一句"请将流转卡平放在读卡器感应区"：批量登记新卡时手里握着一叠，这句就是动作指令
  useReaderPromptVoice(open, VOICE_ALOUD);

  type Phase = "scanning" | "ready" | "submitting";
  const [phase, setPhase] = useState<Phase>("scanning");
  const [cardNo, setCardNo] = useState("");
  const [label, setLabel] = useState("");
  const [left, setLeft] = useState(timeoutSeconds);
  /** 监听被设备故障打断（不是读到卡、也不是倒计时走完）：弹窗留着说清原因 */
  const [halted, setHalted] = useState(false);
  const [errors, setErrors] = useState(NO_ERRORS);
  /** 用户是否手动动过贴签框：动过就不再被「带出在册编号」覆盖，只在换卡那一刻重置 */
  const [touchedLabel, setTouchedLabel] = useState(false);
  /** 卡号是不是读卡器**刷出来的**：是 → 锁死不许手改（UID 是这张卡的唯一身份，改了就对不上实体卡）；
   *  手工录入那条路（读卡器坏了 / 绕过读卡）仍可编辑，否则绕过读卡的入口就废了。 */
  const [scanLocked, setScanLocked] = useState(false);
  // findExisting 走 ref：卡号是异步 watch 回调里 set 进来的，避免读到旧闭包里的卡池快照
  const findExistingRef = useRef(findExisting);
  findExistingRef.current = findExisting;

  /** 读到/手输的卡号若已在册 → 进「编辑贴签编号」语义；否则维持「登记入库」 */
  const existing = useMemo(
    () => (cardNo && findExistingRef.current ? findExistingRef.current(cardNo) ?? null : null),
    [cardNo],
  );
  const editing = existing != null;

  /** 卡号落在已在册的卡上、且用户没自己改过贴签 → 把当前贴签编号带出来让他就地编辑 */
  useEffect(() => {
    if (open && editing && !touchedLabel) setLabel(existing?.label ?? "");
  }, [open, editing, existing, touchedLabel]);

  // 关弹窗的动作来自定时器、watch 回调、提交成功，不该因为这些回调重跑监听 effect
  const closeRef = useRef(onOpenChange);
  closeRef.current = onOpenChange;
  /** 成功 toast + onRegistered 回调都走 ref，避开父组件重渲染闭包漂移 */
  const onRegisteredRef = useRef(onRegistered);
  onRegisteredRef.current = onRegistered;
  const onRegisterRef = useRef(onRegister);
  onRegisterRef.current = onRegister;
  const validateRef = useRef(validate);
  validateRef.current = validate;

  /**
   * 每次弹窗打开都重置到 scanning：新拿一张卡入库、还是给同一张补个贴签，应该都从干净的
   * 「请贴卡」开始。上次如果有未提交的 label，也清空，避免误用。
   */
  useEffect(() => {
    if (!open) return;
    setPhase("scanning");
    setCardNo("");
    setLabel("");
    setTouchedLabel(false);
    setScanLocked(false);
    setHalted(false);
    setErrors(NO_ERRORS);
    setLeft(timeoutSeconds);
    let mounted = true;
    void useDeviceStore
      .getState()
      .reader.ic.watch()
      .then((card) => {
        if (!mounted) return;
        if (card) {
          // 边沿触发：读到的就是新一刷卡号（一刷=换卡或天线空过一次再放上）。
          // 不在这里关弹窗——统一让 ready 阶段让用户确认 + 入库。
          setCardNo(card.sn.trim().toUpperCase());
          setTouchedLabel(false); // 新读到的卡：允许按在册与否重贴签
          setScanLocked(true); // 刷出来的卡号锁死，不许手改
          setPhase("ready");
        } else {
          setHalted(true); // 设备故障，循环自己停了：弹窗留着说清原因
        }
      });
    return () => {
      mounted = false;
      useDeviceStore.getState().reader.ic.stopWatch();
    };
    // timeoutSeconds 改值不重起一轮新监听；保持开启节奏只取第一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /** 倒计时只管关窗，不参与监听；监听被故障打断或已经读到卡后就不再走表 */
  useEffect(() => {
    if (!open || halted || phase !== "scanning") return;
    setLeft(timeoutSeconds);
    const startedAt = Date.now();
    const ticker = setInterval(() => {
      const rest = Math.max(0, timeoutSeconds - Math.floor((Date.now() - startedAt) / 1000));
      setLeft(rest);
      if (rest > 0) return;
      clearInterval(ticker);
      toast.info(`监听了 ${timeoutSeconds} 秒，还没读到 IC 卡`, {
        description: "重新点一次「读卡登记」再来一轮；也可用「手工录入」直接输卡号。",
      });
      closeRef.current(false);
    }, 200);
    return () => clearInterval(ticker);
  }, [open, halted, phase, timeoutSeconds]);

  /** ready 阶段「再刷一张」回 scanning：清空卡号重新起 watch */
  function scanAgain() {
    setErrors(NO_ERRORS);
    setCardNo("");
    setLabel("");
    setTouchedLabel(false);
    setScanLocked(false);
    setHalted(false);
    setLeft(timeoutSeconds);
    setPhase("scanning");
    let mounted = true;
    void useDeviceStore
      .getState()
      .reader.ic.watch()
      .then((card) => {
        if (!mounted) return;
        if (card) {
          setCardNo(card.sn.trim().toUpperCase());
          setTouchedLabel(false);
          setScanLocked(true);
          setPhase("ready");
        } else {
          setHalted(true);
        }
      });
    /** 这一轮自己起的 watch 要自己摘；闭包里的 mounted 由下面 cleanup 负责 */
    return () => {
      mounted = false;
      useDeviceStore.getState().reader.ic.stopWatch();
    };
  }

  /** scanning 阶段手动放弃监听、进 ready 自己手输卡号 */
  function enterManual() {
    useDeviceStore.getState().reader.ic.stopWatch();
    setPhase("ready");
    setCardNo("");
    setLabel("");
    setTouchedLabel(false);
    setScanLocked(false); // 手工录入：卡号要能自己敲
    setHalted(false);
    setErrors(NO_ERRORS);
  }

  async function submit() {
    const card_no = cardNo.trim().toUpperCase();
    if (validateRef.current) {
      const errs = validateRef.current({ card_no, label });
      if (errs.card_no || errs.label) {
        setErrors({ card_no: errs.card_no ?? "", label: errs.label ?? "" });
        announce("这张卡的登记信息还没填完整");
        return;
      }
    }
    setErrors(NO_ERRORS);
    setPhase("submitting");
    try {
      await onRegisterRef.current({ card_no, label: label.trim() });
      if (editing) {
        toast.success(`卡 ${card_no} 贴签编号已更新`);
        announce("这张卡的贴签编号已更新，可以登记下一张", `reg:${card_no}`);
      } else {
        toast.success(`卡 ${card_no} 已登记`);
        // 批量登记时手里握着一叠卡，这一声就是"这张可以放下了、拿下一张"的信号；卡号不念（念了也对不上）
        announce("这张卡已登记入库，可以登记下一张", `reg:${card_no}`);
      }
      onRegisteredRef.current?.(card_no);
      closeRef.current(false);
    } catch (e) {
      toast.error(`登记失败：${e instanceof Error ? e.message : String(e)}`);
      // 服务端原因带卡号与约束名，只念结论：这张没进去，还得再点一次登记
      announce("这张卡没有登记进去，请看屏幕上的原因再登记一次", `reg-fail:${card_no}`);
      setPhase("ready");
    }
  }

  const scanning = phase === "scanning";
  const ready = phase === "ready";
  const submitting = phase === "submitting";

  /** 扫描态把"还有一个 N 秒"放在右栏；就绪后让位给卡号 + 贴签表单 */
  return (
    <Dialog open={open} onOpenChange={(next) => closeRef.current(next)}>
      <DialogContent className="max-w-[460px]">
        <DialogHeader>
          <DialogTitle className="text-sm">
            {scanning ? VOICE_ALOUD : editing ? "编辑贴签编号" : "登记入库"}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {scanning
              ? "贴稳后不用点任何东西，读到卡会自动带回卡号。"
              : editing
                ? "这张卡已在卡池，改贴签编号后点「保存贴签」；卡号本身不可改。换卡点「再刷一张」。"
                : "卡号已就位，点「登记入库」完成；换卡点「再刷一张」。"}
          </DialogDescription>
        </DialogHeader>

        {scanning ? (
          <div className="flex items-center gap-5">
            <div className="relative size-[136px] shrink-0">
              <svg viewBox="0 0 136 136" className="absolute inset-0 -rotate-90" aria-hidden>
                <circle cx="68" cy="68" r={RING_R} fill="none" strokeWidth="5" className="stroke-border" />
                <circle
                  cx="68"
                  cy="68"
                  r={RING_R}
                  fill="none"
                  strokeWidth="5"
                  strokeLinecap="round"
                  strokeDasharray={RING_C}
                  strokeDashoffset={RING_C * (1 - left / timeoutSeconds)}
                  className="stroke-primary transition-[stroke-dashoffset] duration-200 ease-linear"
                />
              </svg>
              <div className="absolute inset-0 grid place-items-center">
                <ScanningArt />
              </div>
            </div>

            <div className="flex min-w-0 flex-col gap-1.5" aria-live="polite">
              <p className="text-xs text-muted-foreground">
                {halted ? "IC 卡读卡器不可用" : "正在监听感应区，请贴卡…"}
              </p>
              {!halted && (
                <p className="flex items-baseline gap-1">
                  <span className="tnum text-2xl font-semibold leading-none">{left}</span>
                  <span className="text-xs text-muted-foreground">秒后自动停止</span>
                </p>
              )}
              <p className={halted || icError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                {halted
                  ? (icError ?? "请检查读卡器连接；读不出可用「手工录入」直接输卡号。")
                  : watchNote
                    ? `${watchNote}（继续等待中）`
                    : "读不出可点「手工录入」，照样能登记。"}
              </p>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>卡号（{scanLocked ? "刷卡读入 · 不可改" : "手工录入"}{submitting ? " · 提交中" : ""}）</span>
              <div className="flex items-center gap-2">
                <ScanLineIcon className="size-3.5 shrink-0 text-primary" />
                <KeypadInput
                  aria-label="卡号"
                  aria-invalid={errors.card_no ? true : undefined}
                  value={cardNo}
                  onChangeValue={(v) => setCardNo(v.toUpperCase())}
                  keys={alnumKeys({ extra: ["-"] })}
                  columns={9}
                  maxLength={20}
                  toggleLabel="键盘"
                  disabled={scanLocked || submitting}
                  placeholder={scanLocked ? "读卡器读入，不可修改" : "贴卡自动填入；也可自己输入"}
                  className="min-w-0 flex-1"
                  inputClassName="h-8 text-sm tnum"
                />
                {cardNo && (
                  <span className="shrink-0 text-[11px] text-muted-foreground">（已读到 {maskSn(cardNo)}）</span>
                )}
              </div>
              {errors.card_no && <span className="text-xs text-destructive">{errors.card_no}</span>}
            </div>
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>贴签编号（选填，现场辨认用）</span>
              <KeypadInput
                aria-label="贴签编号"
                aria-invalid={errors.label ? true : undefined}
                value={label}
                onChangeValue={(v) => {
                  setLabel(v.toUpperCase());
                  setTouchedLabel(true);
                }}
                keys={alnumKeys({ extra: ["-"] })}
                columns={9}
                maxLength={16}
                toggleLabel="键盘"
                disabled={submitting}
                placeholder="如 CARD-013"
                inputClassName="h-8 text-xs tnum"
              />
              {errors.label && <span className="text-xs text-destructive">{errors.label}</span>}
            </div>
            {/* hint 上一次 store.last 只是兜底：弹窗自己命中后 cardNo 就盖过它了 */}
            {lastFromStore && !cardNo && (
              <p className="text-xs text-muted-foreground">
                上一次读到：<span className="tnum">{maskSn(lastFromStore.sn.trim().toUpperCase())}</span>
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          {scanning && (
            <>
              <Button size="sm" variant="ghost" onClick={enterManual}>
                <KeyboardIcon />
                手工录入
              </Button>
              <DialogClose render={<Button size="sm" variant="outline" />}>
                取消监听
              </DialogClose>
            </>
          )}
          {ready && (
            <>
              <Button size="sm" variant="ghost" onClick={scanAgain}>
                <ScanLineIcon />
                再刷一张
              </Button>
              <Button size="sm" onClick={submit} disabled={!cardNo}>
                {editing ? <CheckIcon /> : <CreditCardIcon />}
                {editing ? "保存贴签" : "登记入库"}
              </Button>
            </>
          )}
          {submitting && (
            <Button size="sm" disabled>
              <CreditCardIcon />
              {editing ? "保存中…" : "登记中…"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
