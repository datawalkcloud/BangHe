/**
 * 摄像机「一键添加」向导（04 §4.2.2；界面位置见 05 §设备中心）。
 *
 * 存在的理由只有一句：**装机的人不懂协议**。原先即便有「自动检测参数」，现场仍然要先明白
 * 「这台机该选海康 ISAPI 还是 ONVIF」「端口去哪儿看」——这两问就足以让一次装机变成远程支援。
 * 这里把决策全部收回软件：
 *  1. 一次扫描同时问**内网 ONVIF**（WS-Discovery，不要口令）与**本机 USB**，列成一屏；
 *  2. 点一行认出的机器，只让填**登录密码**一项（用户名默认 admin，可改）；
 *  3. 「加好这台」= `camera_detect_auto` 先按 ONVIF 问、问不通自动退海康 ISAPI，
 *     拿到参数后**真抓一张图验证**，验过才写台账并自动勾上「过磅抓拍」（未满 3 台时）；
 *  4. 失败时回的不是错误码，而是「先做这个」的动作清单 + 该品牌 ONVIF 开关在哪。
 *
 * 判定与文案不在本文件里写死，一律走 `@/lib/camera-setup`（那边能被 `scripts/camera-setup/check.ts`
 * 离线钉住）；本文件只管渲染与调用顺序。
 *
 * 手填那条路**保留不动**：`onManual` 把已扫到的地址带回原表单，高级参数照旧能改。
 *
 * 状态只有两个维度：`stage` 是**扫描到哪一步**，`adding` 是**这台正在加**。分开是有原因的——
 * 合成一个 stage 的话，点「加好这台」会让整个列表从条件里掉出去，界面当场变空白。
 */
import { useState } from "react";
import { CameraIcon, RefreshCwIcon, ScanSearchIcon, UsbIcon } from "lucide-react";
import { api } from "@/lib/api";
import { actorId } from "@/store/session";
import { nativeCamera, runningInTauri, type NativeLocalCamera, type NativeOnvifDevice } from "@/lib/native";
import {
  NO_NEED_TO_KNOW,
  ONVIF_SETUP_STEPS,
  PASSWORD_HINT,
  cameraDeviceName,
  cameraFailTitle,
  cameraModelLabel,
  cameraNextSteps,
  classifyCameraFailure,
  meaningfulScopeValue,
  suggestCameraName,
} from "@/lib/camera-setup";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CallOut } from "@/components/business/layout";

type Stage = "idle" | "scanning" | "list";

type Picked = { kind: "net"; device: NativeOnvifDevice } | { kind: "usb"; device: NativeLocalCamera };

interface Outcome {
  ok: boolean;
  title: string;
  text: string;
  /** 失败时的动作清单（来自 camera-setup 的分类，界面上逐条列出来） */
  steps: string[];
  /** 是否顺带展开「ONVIF 开关在哪」那份品牌指引 */
  showGuide: boolean;
}

/** 每次过磅最多 3 台相机各拍一张（与 `camera::MAX_CAPTURE_CAMERAS` 同数） */
const CAPTURE_QUOTA = 3;

export function CameraQuickAdd({
  nextCode,
  captureQuotaUsed,
  onCreated,
  onManual,
}: {
  /** 台账里同类型下一台的建议编码（与手填表单同一把尺子） */
  nextCode: () => string;
  /** 已勾「过磅抓拍」的相机台数，用来决定这台要不要自动勾上 */
  captureQuotaUsed: number;
  /** 加成功后回调（父层刷新列表、选中这台并关掉弹窗复位）；detail 是实测出图一类的确认文案，带给父层提示 */
  onCreated: (code: string, name: string, detail?: string) => void;
  /** 转手填：把已扫到的寻址信息带过去，不让人重抄 */
  onManual: (prefill?: { host?: string; port?: string; onvifPath?: string }) => void;
}) {
  const [stage, setStage] = useState<Stage>("idle");
  const [net, setNet] = useState<NativeOnvifDevice[]>([]);
  const [usb, setUsb] = useState<NativeLocalCamera[]>([]);
  const [scanHint, setScanHint] = useState<string | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [user, setUser] = useState("admin");
  const [password, setPassword] = useState("");
  const [adding, setAdding] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  /** 把后端那句原始原因归成一类，配一份动作清单给现场（标题与步骤都不带错误码） */
  function fail(raw: string) {
    setAdding(false);
    setOutcome({
      ok: false,
      title: cameraFailTitle(raw),
      text: raw,
      steps: cameraNextSteps(raw),
      // 只有"标准接口没开"这一类才展开品牌指引，其余情况摆一堆菜单名反而干扰
      showGuide: classifyCameraFailure(raw) === "onvif-off",
    });
  }

  /** 一次扫描问两路：内网 ONVIF 与本机 USB。任一路失败不影响另一路的结果展示。 */
  async function runScan() {
    setStage("scanning");
    setOutcome(null);
    setScanHint(null);
    setPicked(null);
    if (!runningInTauri()) {
      setNet([]);
      setUsb([]);
      setStage("idle");
      setScanHint("浏览器预览问不到摄像机。请用桌面端点这个按钮，或改用下面的手填方式登记。");
      return;
    }
    const [onvif, local] = await Promise.all([nativeCamera.discoverOnvif(), nativeCamera.listLocal()]);
    const nets = onvif.available && !onvif.error ? (onvif.data ?? []) : [];
    const locals = local.available && !local.error ? (local.data ?? []) : [];
    setNet(nets);
    setUsb(locals);
    setStage("list");
    if (nets.length === 0 && locals.length === 0) {
      const why = !onvif.available ? (onvif.error ?? "") : !local.available ? (local.error ?? "") : "";
      setScanHint(
        why ||
          "局域网上没有应答的摄像机，本机也没插 USB 摄像头。先确认摄像机的网线口灯在闪、和这台电脑是同一网段（IP 前三段一样），再扫一次；也可以直接手填 IP 试。",
      );
      return;
    }
    if (nets.length === 0) {
      setScanHint("内网没扫到 ONVIF 摄像机（家用机型多半不支持标准接口）。下面这些本机摄像头可以直接加。");
    }
  }

  /** 已勾满 3 台就不再自动勾；没勾满时这台默认参与抓拍（现场装相机的目的就是拍） */
  const autoCapture = captureQuotaUsed < CAPTURE_QUOTA;

  /** 一键登记一台本机 USB 摄像头：画面由工作台直接开流，不需要端口与路径 */
  async function addLocal(dev: NativeLocalCamera) {
    setAdding(true);
    setOutcome(null);
    const code = nextCode();
    const name = `摄像头 ${dev.name || dev.deviceId}`;
    try {
      await api.createDevice({
        code,
        name,
        kind: "camera",
        driver: "local_uvc",
        config: { transport: "local", deviceName: dev.name, deviceId: dev.deviceId, ...(autoCapture ? { captureOnWeigh: true } : {}) },
        is_default: false,
        is_mock: false,
        // 操作人以服务端会话为准，这里照 `devices-native` 的入参形状原样带上（Rust 收下再忽略）
        operator_id: actorId(),
      });
      // 成功不在此弹「已加好」面板：父层收到 onCreated 会关窗复位（一次弹窗登记一台），
      // 确认文案交给父层 toast，避免弹窗留着、右下角「登记设备」再拿同一编码提交一次。
      setAdding(false);
      onCreated(code, name, autoCapture ? "已登记，并勾上「过磅抓拍」" : "已登记（过磅抓拍已勾满 3 台，这台没自动勾）");
    } catch (e) {
      fail(`登记失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
  }

  /** 一键加内网机：探测（自动挑协议）→ 实测出图 → 写台账，三步一次做完 */
  async function addNetwork(d: NativeOnvifDevice) {
    setAdding(true);
    setOutcome(null);
    const r = await nativeCamera.detectAuto({
      host: d.ip,
      port: String(d.port),
      user: user.trim() || undefined,
      password: password || undefined,
      onvifPath: d.path,
    });
    if (!r.available) {
      fail(r.error ?? "没有原生设备通道，无法探测");
      return;
    }
    if (r.error) {
      fail(r.error);
      return;
    }
    const got = r.data;
    if (!got) {
      fail("检测没有返回结果");
      return;
    }
    const code = nextCode();
    const name = suggestCameraName({ ip: d.ip, port: d.port, name: d.name, hardware: d.hardware, vendor: d.vendor }) || `摄像机 ${d.ip}`;
    try {
      await api.createDevice({
        code,
        name,
        kind: "camera",
        driver: got.driver,
        config: { ...got.config, ...(autoCapture ? { captureOnWeigh: true } : {}) },
        is_default: false,
        is_mock: false,
        operator_id: actorId(),
      });
    } catch (e) {
      fail(`参数已探到但写台账失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    // 成功交给父层关窗复位 + toast（带实测出图的确认文案），不在此留面板，避免重复提交撞编码
    setAdding(false);
    onCreated(code, name, `${got.message}${autoCapture ? " · 已勾上「过磅抓拍」" : " · 过磅抓拍已勾满 3 台，这台没自动勾"}`);
  }

  /** 把扫描到的地址带进手填表单：端口与服务路径都顺手填好，现场不用重抄 */
  function toManual(d?: NativeOnvifDevice) {
    onManual(d ? { host: d.ip, port: String(d.port), onvifPath: d.path } : undefined);
  }

  return (
    <div className="flex flex-col gap-2 rounded border bg-muted/30 p-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-sm font-medium">
            <ScanSearchIcon className="size-4 shrink-0 text-muted-foreground" />
            一键添加摄像机
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">{NO_NEED_TO_KNOW}</p>
        </div>
        <Button size="xs" variant="outline" onClick={() => void runScan()} disabled={stage === "scanning" || adding}>
          {stage === "scanning" ? "扫描中…" : stage === "idle" ? "找摄像头" : "重新扫描"}
        </Button>
      </div>

      {stage === "scanning" && <p className="text-xs text-muted-foreground">正在问局域网上的摄像机、并扫本机 USB 摄像头（最多约 6 秒）…</p>}

      {scanHint && (
        <CallOut tone="warning" title="这一次没扫到东西">
          <span className="text-xs">{scanHint}</span>
        </CallOut>
      )}

      {/* 成功已交父层关窗，这里只剩失败态：给现场一份「先做这个」的动作清单，弹窗留着不写台账 */}
      {outcome && (
        <CallOut tone="danger" title={outcome.title}>
          <div className="flex flex-col gap-1.5">
            <p className="text-xs">{outcome.text}</p>
            {outcome.steps.length > 0 && (
              <ol className="flex list-decimal flex-col gap-0.5 pl-4 text-xs">
                {outcome.steps.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            )}
            {outcome.showGuide && (
              <details className="text-xs">
                <summary className="cursor-pointer text-muted-foreground">各品牌的 ONVIF 开关在哪里</summary>
                <div className="mt-1 flex flex-col gap-1.5">
                  {ONVIF_SETUP_STEPS.map((g) => (
                    <div key={g.brand}>
                      <p className="font-medium">{g.brand}</p>
                      <ul className="pl-4">
                        {g.steps.map((s) => (
                          <li key={s} className="list-disc text-muted-foreground">
                            {s}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </details>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button size="xs" variant="outline" onClick={() => void runScan()} disabled={adding}>
                <RefreshCwIcon className="size-3" />
                再扫一次
              </Button>
              <Button size="xs" variant="ghost" onClick={() => toManual(picked?.kind === "net" ? picked.device : undefined)}>
                改用手填参数
              </Button>
              <span className="text-[11px] text-destructive">没写进台账，现有配置不受影响</span>
            </div>
          </div>
        </CallOut>
      )}

      {stage === "list" && (
        <div className="flex flex-col gap-1.5">
          {picked?.kind === "net" ? (
            /* 选中内网机：只问密码这一件事。用户名给默认值但可改（现场常自建专用账号） */
            <div className="flex flex-col gap-2 rounded border bg-background p-2.5">
              <p className="text-xs font-medium">
                设备名称：{cameraDeviceName(picked.device) || "未上报"}
                {cameraModelLabel(picked.device) ? ` · 型号 ${cameraModelLabel(picked.device)}` : ""} ·{" "}
                <span className="tnum">{picked.device.ip}</span>
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs">
                  登录用户
                  <Input value={user} onChange={(e) => setUser(e.target.value)} placeholder="admin" />
                </label>
                <label className="flex flex-col gap-1 text-xs">
                  登录密码
                  <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="摄像机自己的登录密码" />
                </label>
              </div>
              <p className="text-[11px] text-muted-foreground">{PASSWORD_HINT}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="xs" onClick={() => void addNetwork(picked.device)} disabled={adding}>
                  {adding ? "正在探测并试拍…" : "添加"}
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setPicked(null)} disabled={adding}>
                  换一台
                </Button>
                <Button size="xs" variant="ghost" onClick={() => toManual(picked.device)} disabled={adding}>
                  手动填写
                </Button>
              </div>
            </div>
          ) : (
            <>
              {(net.length > 0 || usb.length > 0) && (
                <CallOut tone="success" title={`扫到了 ${net.length + usb.length} 台设备，点一台就能添加`}>
                  <span className="text-xs">下方的设备卡片就是扫描结果，直接点它。</span>
                </CallOut>
              )}
              {net.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-semibold">
                    局域网上的摄像机 · {net.length} 台（名称是摄像机自己报的设备名称，带着右边 IP 一起认）
                  </span>
                  {net.map((d) => {
                    // 主标题走设备名称；右侧固定给 IP，底下补一行厂商 / 真实型号（占位词已滤掉）
                    const title = suggestCameraName(d);
                    const vendor = meaningfulScopeValue(d.vendor);
                    const model = cameraModelLabel(d);
                    const sub = [
                      vendor && !title.includes(vendor) ? vendor : "",
                      model && !title.includes(model) ? model : "",
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <button
                        key={`${d.ip}:${d.port}`}
                        type="button"
                        className="flex items-center justify-between gap-2 rounded-md border border-input bg-background px-3 py-2.5 text-left text-sm shadow-xs transition-colors hover:border-primary hover:bg-primary/5"
                        onClick={() => {
                          setPicked({ kind: "net", device: d });
                          setOutcome(null);
                        }}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <CameraIcon className="size-4 shrink-0 text-primary" />
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate font-medium">{title}</span>
                            {sub && <span className="truncate text-[11px] text-muted-foreground">{sub}</span>}
                          </span>
                        </span>
                        <span className="tnum shrink-0 text-foreground/70">{d.ip}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {usb.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-semibold">本机摄像头 · {usb.length} 台（插上就能用，不需要密码）</span>
                  {usb.map((d) => (
                    <button
                      key={d.deviceId}
                      type="button"
                      className="flex items-center justify-between gap-2 rounded-md border border-input bg-background px-3 py-2.5 text-left text-sm shadow-xs transition-colors hover:border-primary hover:bg-primary/5 disabled:opacity-60"
                      onClick={() => void addLocal(d)}
                      disabled={adding}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <UsbIcon className="size-4 shrink-0 text-primary" />
                        <span className="truncate font-medium">{d.name || d.deviceId}</span>
                      </span>
                      <span className="shrink-0 font-medium text-primary">{adding ? "加中…" : "直接加"}</span>
                    </button>
                  ))}
                </div>
              )}
              {net.length === 0 && usb.length === 0 && <p className="text-xs text-muted-foreground">没有可添加的设备。</p>}
              <p className="text-[11px] text-muted-foreground">
                {autoCapture
                  ? "新加的这台会自动勾上「过磅抓拍」（一次过磅最多 3 台相机各拍一张）。"
                  : `「过磅抓拍」已勾满 ${CAPTURE_QUOTA} 台，这台先登记、之后要拍再换一台取消。`}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
