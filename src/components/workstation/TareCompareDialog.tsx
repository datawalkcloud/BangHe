/**
 * 回皮人工核对框（issue #5 加强：把回皮比对从「一块提示」升级为「出单前的硬闸」）。
 *
 * 只在**捕皮重（回皮）**这一捕前由工作台点亮，覆盖手点 / 手录 / 刷卡三条入口。它把两样东西并排给磅员看：
 *  - 左：**首次称毛重时的抓拍**（本单 `photos` 里 `weigh_type === "gross"` 那几张）；
 *  - 右：**此刻地磅的实时画面**（参与过磅抓拍的相机，逐路开流）。
 * 磅员比对车牌 / 车型是否一致，勾「已核对」才能落库出票——不勾，这一捕什么都不写（票、状态、轨迹一概不动）。
 *
 * 为什么要有这道框而不是只在画面下方摆一块提示：提示要等重渲染才出现，而刷卡回皮在**同一次调用栈内**
 * 就捕获皮重、算净重、出码单（`useIcWorkflow.advance`），磅员来不及看、更没确认。核对框把「确认」插进
 * 落库之前，才是真闸。判定与硬拦在服务端 `orders.rs::capture` 与 mock，这里只是让人当场知道该干什么、
 * 并把确认结果作为 `tare_confirmed` 入参送上去。
 *
 * 无历史抓拍时的处置（已拍板）：不阻断出单，改让磅员勾「现场已核对车牌一致（无历史照片）」手动确认放行，
 * 留痕注明无图可比——相机全故障那天，防止换车退化成靠人的自觉，但一定留下「谁签了字」。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CctvIcon, ShieldAlertIcon } from "lucide-react";
import type { DeviceConfig, WeighOrder } from "@/mock/types";
import { api } from "@/lib/api";
import { useSession } from "@/store/session";
import { localCameraSpec } from "@/lib/local-camera";
import { LocalCameraLive } from "@/components/business/LocalCameraLive";
import { IpCameraLive, ipCameraSpec } from "@/components/business/IpCameraLive";
import { CapturePhotoThumb } from "@/components/business/CapturePhotoThumb";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { announce } from "@/lib/voice-prompt";
import { cn } from "cn";

export type TareDecision = "photo_matched" | "scene_checked" | null;

export function TareCompareDialog({
  open,
  order,
  cameras,
  onDecision,
}: {
  open: boolean;
  order: WeighOrder | null;
  /** 参与过磅抓拍的相机（一次最多 3 台）：右栏逐路开实时画面供比对 */
  cameras: DeviceConfig[];
  /** 磅员的选择：`photo_matched` / `scene_checked` = 已核对放行；`null` = 取消（这一捕不写库） */
  onDecision: (decision: TareDecision) => void;
}) {
  const [checked, setChecked] = useState(false);
  const [photoCols, setPhotoCols] = useColsPref("workstation.tare.photo-cols");
  const [liveCols, setLiveCols] = useColsPref("workstation.tare.live-cols");
  const [zoomCam, setZoomCam] = useState<DeviceConfig | null>(null);
  const grossPhotos = useMemo(() => (order?.photos ?? []).filter((p) => p.weigh_type === "gross"), [order]);
  const hasPhotos = grossPhotos.length > 0;
  const source: TareDecision = hasPhotos ? "photo_matched" : "scene_checked";
  // 弹窗宽度跟着内容走：多相机（现场常见 3 台）还锁在 900px，一格只剩巴掌大，车牌根本看不清。
  // 取左右两栏里最多那一路的格数定档：2 档 1280，3 档起近全屏（留 2rem 边），封顶 1900 防超宽屏拉瘪。
  const views = Math.max(cameras.length, grossPhotos.length);

  // 每次打开（或换单）都从「未勾」起——上一车的确认状态绝不能顺着这一车带过去；放大层同样收起
  useEffect(() => {
    if (open) {
      setChecked(false);
      setZoomCam(null);
    }
  }, [open, order?.order_no]);

  const decide = (d: TareDecision) => {
    onDecision(d);
    setChecked(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) {
          announce("已取消回皮核对，这一刷没有记上", `tare-cancel:${order?.order_no ?? "-"}`);
          decide(null);
        }
      }}
    >
        <DialogContent className={cn("max-h-[92vh] overflow-y-auto", views >= 3 ? "max-w-[min(1900px,calc(100vw-2rem))]" : views === 2 ? "max-w-[1280px]" : "max-w-[900px]")}>
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2 text-sm">
            <ShieldAlertIcon className="size-4 shrink-0 text-warning" />
            回皮人工核对
            {order && <span className="tnum text-xs text-muted-foreground">{order.order_no}</span>}
            {order?.vehicle_no && <span className="tnum text-xs text-muted-foreground">· {order.vehicle_no}</span>}
          </DialogTitle>
          <DialogDescription className="text-xs">
            卸货回皮前，请比对首次称重的画面与此刻地磅实况，确认是同一辆车、中途没有换车，再捕获皮重出票。
          </DialogDescription>
        </DialogHeader>

        {/* 左右按各自列数分宽（fr 与栏内网格同数）：照片 2 列、画面 3 列时每格一样大，
            不再一边挤瘪一边留白 */}
        <div className="grid gap-3" style={{ gridTemplateColumns: `${photoCols}fr ${liveCols}fr` }}>
          {/* 左：历史——首次毛重抓拍 */}
          <div className="min-w-0">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground">首次称重（毛重）抓拍</p>
              {hasPhotos && <ColsPicker value={photoCols} onChange={setPhotoCols} max={Math.min(4, grossPhotos.length)} />}
            </div>
            {hasPhotos ? (
              <div className={cn("grid gap-2", colsClass(photoCols, grossPhotos.length))}>
                {grossPhotos.map((p) => (
                  <CapturePhotoThumb key={p.id} photo={p} />
                ))}
              </div>
            ) : (
              <div className="flex aspect-[4/3] items-center justify-center border bg-muted/40 px-3 text-center">
                <p className="flex flex-col items-center gap-1 text-[11px] leading-tight text-muted-foreground">
                  <CctvIcon className="size-4" />
                  本单没有首次称重的抓拍可比对
                  <span className="opacity-80">（相机离线 / 未勾「过磅抓拍」/ 抓拍失败）</span>
                </p>
              </div>
            )}
          </div>

          {/* 右：现在——地磅实时画面 */}
          <div className="min-w-0">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground">此刻地磅实时画面</p>
              {cameras.length > 1 && <ColsPicker value={liveCols} onChange={setLiveCols} max={Math.min(4, cameras.length)} />}
            </div>
            {cameras.length === 0 ? (
              <div className="flex aspect-[4/3] items-center justify-center border bg-muted/40 px-3 text-center text-[11px] text-muted-foreground">
                台账里没有启用的摄像头，无法看实时画面
              </div>
            ) : (
              <div className={cn("grid gap-2", colsClass(liveCols, cameras.length))}>
                {cameras.map((c) => (
                  <LiveTile key={c.id} cam={c} onZoom={() => setZoomCam(c)} />
                ))}
              </div>
            )}
          </div>
        </div>

        <Label
          className={cn(
            "mt-1 flex cursor-pointer items-start gap-2 rounded-md border p-2 text-xs font-normal",
            hasPhotos ? "border-warning/50 bg-warning/10" : "border-border bg-muted/40",
          )}
        >
          <Checkbox
            checked={checked}
            onCheckedChange={(v) => setChecked(v === true)}
            className="mt-0.5"
          />
          <span>
            {hasPhotos
              ? "我已比对首次称重画面与此刻实况，确认车牌 / 车型一致，中途未换车"
              : "本单无历史照片可比对：我已现场目视核对回皮车辆车牌一致，中途未换车"}
          </span>
        </Label>

        <DialogFooter className="gap-2">
          <Button size="sm" variant="ghost" onClick={() => decide(null)}>
            取消（暂不捕获）
          </Button>
          <Button
            size="sm"
            disabled={!checked}
            onClick={() => {
              if (!checked) return;
              announce("回皮核对通过，正在捕获皮重", `tare-ok:${order?.order_no ?? "-"}`);
              decide(source);
            }}
          >
            核对通过，捕获皮重
          </Button>
        </DialogFooter>

        {/* 点格放大这一路实时画面：与抓拍缩略图同一交互（点击开一层查看框）。
            放大格是同一路流的第二个订阅方，后端共用解码帧，不另开相机连接。 */}
        <Dialog open={zoomCam != null} onOpenChange={(v) => !v && setZoomCam(null)}>
          <DialogContent className="max-h-[92vh] max-w-[min(1000px,calc(100vw-3rem))] overflow-y-auto sm:max-w-[min(1000px,calc(100vw-3rem))]">
            {zoomCam && (
              <div className="flex flex-col gap-2">
                <span className="text-sm font-semibold">{zoomCam.name}</span>
                <LiveTile cam={zoomCam} />
              </div>
            )}
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  );
}

/** 列数换算成网格类：需求超过现有格数时按格数封顶，别出现空列 */
function colsClass(cols: number, count: number): string {
  const n = Math.min(Math.max(cols, 1), Math.max(count, 1));
  return n === 1 ? "grid-cols-1" : n === 2 ? "grid-cols-2" : n === 3 ? "grid-cols-3" : "grid-cols-4";
}

/** 列数切换（1–4 列）：与设备中心「主/子码流」那组同款小按钮，一眼就按得动 */
function ColsPicker({ value, onChange, max }: { value: number; onChange: (n: number) => void; max: number }) {
  return (
    <div className="flex items-center gap-1">
      {[1, 2, 3, 4].filter((n) => n <= max).map((n) => (
        <Button key={n} size="xs" variant={value === n ? "default" : "outline"} onClick={() => onChange(n)}>
          {n} 列
        </Button>
      ))}
    </div>
  );
}

/**
 * 一栏的列数偏好：存 §9.25 `user_preference`（按账号一份，与工作台排布同口径——磅房机轮班
 * 共用，存本机 localStorage 等于第二天换个磅员把他调好的列数覆盖了）。
 * 写失败不打断核对：列数只是观看排布，本次会话里已经生效，回退默认比弹错话合适。
 */
function useColsPref(key: string): [number, (n: number) => void] {
  const actorId = useSession((s) => s.session?.actor.id ?? null);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["pref", key, actorId],
    queryFn: () => api.getPref(key),
    enabled: actorId != null,
    staleTime: Infinity,
  });
  const [cols, setCols] = useState(2);
  const loadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (actorId == null || !query.isFetched) return;
    const stamp = `${actorId}:${query.data ?? ""}`;
    if (loadedFor.current === stamp) return;
    loadedFor.current = stamp;
    const n = Number.parseInt(query.data ?? "", 10);
    setCols(Number.isFinite(n) ? Math.min(4, Math.max(1, n)) : 2);
  }, [actorId, query.isFetched, query.data]);
  const commit = (n: number) => {
    loadedFor.current = null; // 自己刚选的，别让库里旧值回灌盖掉
    setCols(n);
    queryClient.setQueryData(["pref", key, actorId], String(n));
    loadedFor.current = actorId == null ? null : `${actorId}:${String(n)}`;
    void api.setPref(key, String(n)).catch(() => {});
  };
  return [cols, commit];
}

/** 一路实时画面：与 CameraPanel 同一套通道判断（本机 USB / 内网 IP / 降级占位），只是这里拿固定 4:3 框 */
function LiveTile({ cam, onZoom }: { cam: DeviceConfig; onZoom?: () => void }) {
  const spec = localCameraSpec(cam);
  const ip = spec == null ? ipCameraSpec(cam) : null;
  const online = spec != null || ip != null || cam.last_status === "online";
  const inner = (
    <>
      {spec ? (
        <LocalCameraLive spec={spec} />
      ) : ip ? (
        <IpCameraLive spec={ip} meta />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center px-2 text-center text-[11px] text-muted-foreground">
          {online ? "正在开启画面…" : (cam.last_error ?? "摄像机离线，无画面")}
        </div>
      )}
      <span className="absolute left-1 top-1 flex max-w-[80%] items-center gap-1 truncate bg-background/85 px-1 py-0.5 text-[10px] leading-none text-foreground">
        <span className="truncate">{cam.name}</span>
      </span>
    </>
  );
  return (
    <div className="relative aspect-[4/3] w-full overflow-hidden border bg-black">
      {onZoom ? (
        <button type="button" onClick={onZoom} className="absolute inset-0 cursor-zoom-in" title="点击放大">
          {inner}
        </button>
      ) : (
        inner
      )}
    </div>
  );
}
