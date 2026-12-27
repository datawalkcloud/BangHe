/**
 * 摄像机云台（PTZ）方向键盘：8 向转动 + 变焦 + 停止，走 ONVIF ContinuousMove/Stop。
 *
 * 只在**网络摄像机**（ONVIF 驱动）且服务端探测到 PTZ 能力时出现；本机 USB 摄像头、Mock 档、
 * 不支持云台的机型一律不渲染（`camera_ptz_probe` 回 supported=false）。
 *
 * 交互是"按住转、松手停"：
 *  - 按下 → `camera_ptz_move` 起一路连续速度，并每 1.2 秒续发一次（设备侧 ContinuousMove 带
 *    2 秒 Timeout，续发等效"一直动到松手"，也兜住"前端崩了没发 Stop 相机却永动"）；
 *  - 松手 / 指针移出 / 卸载 / 切页 → `camera_ptz_stop` 当场停。
 * 命令层永不 reject（见 `native.ts` 的 `call`），失败静默——调不动云台不该打断看画面。
 */
import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  ArrowUpIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpLeftIcon,
  ArrowUpRightIcon,
  ArrowDownLeftIcon,
  ArrowDownRightIcon,
  PlusIcon,
  MinusIcon,
  SquareIcon,
} from "lucide-react";
import { nativeCamera, type NativePtzStatus } from "@/lib/native";
import { cn } from "cn";

/** 一个方向键按下的连续速度 (pan, tilt)，归一化 [-1,1]，正 = 右 / 上。 */
type Vec = readonly [number, number];

const BTN =
  "flex size-7 touch-none items-center justify-center border bg-background/85 text-foreground hover:bg-accent active:bg-accent select-none";
/** 续发间隔：贴着设备侧 2 秒 Timeout 取一半多一点，掉一次也不会停。 */
const KEEPALIVE_MS = 1200;

export function PtzPad({ code, className }: { code: string; className?: string }) {
  const [status, setStatus] = useState<NativePtzStatus | null>(null);
  const [probing, setProbing] = useState(true);
  const hold = useRef<number | null>(null);

  useEffect(() => {
    let live = true;
    setProbing(true);
    setStatus(null);
    void nativeCamera.ptzProbe(code).then((r) => {
      if (!live) return;
      setStatus(
        r.available && r.data
          ? r.data
          : { supported: false, reason: r.error ?? "无法探测云台能力" }
      );
      setProbing(false);
    });
    return () => {
      live = false;
    };
  }, [code]);

  const clearHold = () => {
    if (hold.current != null) {
      window.clearInterval(hold.current);
      hold.current = null;
    }
  };

  // 卸载 / 切页：只要这一路支持云台，收尾必发一次停，免得相机顶着画面一直转
  useEffect(() => {
    return () => {
      clearHold();
      if (status?.supported) void nativeCamera.ptzStop(code);
    };
  }, [code, status?.supported]);

  const begin = (pan: number, tilt: number, zoom?: number) => {
    clearHold();
    void nativeCamera.ptzMove(code, pan, tilt, zoom);
    hold.current = window.setInterval(() => void nativeCamera.ptzMove(code, pan, tilt, zoom), KEEPALIVE_MS);
  };
  const stop = () => {
    clearHold();
    void nativeCamera.ptzStop(code);
  };
  const press = (v: Vec, zoom?: number) => ({
    onPointerDown: (e: PointerEvent) => {
      e.preventDefault();
      begin(v[0], v[1], zoom);
    },
    onPointerUp: stop,
    onPointerLeave: stop,
    onPointerCancel: stop,
  });

  // 探测中、或这台机不支持云台：整块不占地方（画面格不该被一个用不了的键盘挤）
  if (probing || !status?.supported) return null;

  return (
    <div
      className={cn("absolute bottom-1 right-1 z-10 flex flex-col items-center gap-1 rounded-md bg-background/60 p-1", className)}
      // 阻止在画面格里长按拖动 / 滚动时误触发云台
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="grid grid-cols-3 gap-0.5">
        <button type="button" aria-label="左上" title="左上" className={BTN} {...press([-1, 1])}>
          <ArrowUpLeftIcon className="size-3.5" />
        </button>
        <button type="button" aria-label="上" title="上" className={BTN} {...press([0, 1])}>
          <ArrowUpIcon className="size-3.5" />
        </button>
        <button type="button" aria-label="右上" title="右上" className={BTN} {...press([1, 1])}>
          <ArrowUpRightIcon className="size-3.5" />
        </button>
        <button type="button" aria-label="左" title="左" className={BTN} {...press([-1, 0])}>
          <ArrowLeftIcon className="size-3.5" />
        </button>
        <button type="button" aria-label="停止" title="停止" className={cn(BTN, "bg-background/90")} onPointerDown={(e) => { e.preventDefault(); stop(); }}>
          <SquareIcon className="size-3" />
        </button>
        <button type="button" aria-label="右" title="右" className={BTN} {...press([1, 0])}>
          <ArrowRightIcon className="size-3.5" />
        </button>
        <button type="button" aria-label="左下" title="左下" className={BTN} {...press([-1, -1])}>
          <ArrowDownLeftIcon className="size-3.5" />
        </button>
        <button type="button" aria-label="下" title="下" className={BTN} {...press([0, -1])}>
          <ArrowDownIcon className="size-3.5" />
        </button>
        <button type="button" aria-label="右下" title="右下" className={BTN} {...press([1, -1])}>
          <ArrowDownRightIcon className="size-3.5" />
        </button>
      </div>
      <div className="flex gap-0.5">
        <button type="button" aria-label="放大" title="放大" className={BTN} {...press([0, 0], 1)}>
          <PlusIcon className="size-3.5" />
        </button>
        <button type="button" aria-label="缩小" title="缩小" className={BTN} {...press([0, 0], -1)}>
          <MinusIcon className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
