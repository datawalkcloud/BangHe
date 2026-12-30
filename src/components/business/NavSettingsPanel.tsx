/**
 * 导航设置（系统设置 → 导航设置）：用户按自己的喜好定制侧栏菜单——**显示哪些页面、排列顺序**。
 *
 * 个人偏好（§9.25 `user_preference` 的 `nav.custom`），跟账号走：改的是自己登录后的侧栏，
 * 不动别人的、也不动权限与数据。隐藏的页面仍可经地址或全局检索（Ctrl+K）访问；
 * 「卸货管理」另有功能开关门禁，开着或关着都以此处开关为准叠加生效（见 useVisibleNavEntries）。
 *
 * 交互与参考界面一致：左侧手柄拖拽排序（实时落点指示线），右侧开关控制是否在侧栏显示；
 * 另给上下箭头（键盘/触屏也能调）；任何改动**立即保存**并即时反映到侧栏（乐观更新，
 * 失败回滚并提示）。「恢复默认」一键回到出厂顺序、全部显示。
 */
import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  GripVerticalIcon,
  RotateCcwIcon,
} from "lucide-react";
import { toast } from "sonner";
import { groupOfNav, useNavCustomization } from "@/hooks/useNavCustomization";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { CallOut, SectionTitle } from "@/components/business/layout";
import { cn } from "cn";
import type { NavEntry } from "@/components/layout/app-nav";

interface DragRow {
  href: string;
  mid: number;
  top: number;
  bottom: number;
}

export function NavSettingsPanel() {
  const { custom, ordered, loading, saving, save } = useNavCustomization();
  const listRef = useRef<HTMLUListElement>(null);
  /**
   * 拖动状态放 ref：pointermove 连续触发，用 state 读会拿到旧闭包。
   * 不用 HTML5 拖拽——Tauri 窗口默认开启原生文件拖入（OrdersPage 靠它导入），
   * WebView2 下 HTML5 dragstart/dragover 根本不会派发给网页。
   */
  const dragRef = useRef<{ href: string; startY: number; rows: DragRow[] } | null>(null);
  const dropRef = useRef<number | null>(null);
  const [dragHref, setDragHref] = useState<string | null>(null);
  const [indicatorTop, setIndicatorTop] = useState<number | null>(null);

  const hidden = useMemo(() => new Set(custom.hidden), [custom.hidden]);
  const visibleCount = ordered.filter((e) => !hidden.has(e.href)).length;
  const isDefault = custom.order.length === 0 && custom.hidden.length === 0;

  /** 把新顺序写回偏好（存全量 href 列表，之后的菜单增删走「尾部追加」兼容） */
  function persistOrder(next: NavEntry[], nextHidden: string[] = custom.hidden) {
    save({ order: next.map((e) => e.href), hidden: nextHidden });
  }

  function move(href: string, delta: number) {
    const idx = ordered.findIndex((e) => e.href === href);
    const j = idx + delta;
    if (idx < 0 || j < 0 || j >= ordered.length) return;
    const next = [...ordered];
    const [it] = next.splice(idx, 1);
    next.splice(j, 0, it);
    persistOrder(next);
  }

  function handlePointerDown(e: ReactPointerEvent<HTMLSpanElement>, href: string) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const ul = listRef.current;
    if (!ul || ordered.length < 2) return;
    // 阻止文本选中 / 原生拖拽启动；指针捕获保证移出句柄后仍能收到 move/up
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const ulTop = ul.getBoundingClientRect().top;
    const rows: DragRow[] = [];
    for (const it of ordered) {
      if (it.href === href) continue;
      const el = ul.querySelector<HTMLLIElement>(`li[data-nav-row="${CSS.escape(it.href)}"]`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      rows.push({ href: it.href, mid: r.top + r.height / 2, top: r.top - ulTop, bottom: r.bottom - ulTop });
    }
    dragRef.current = { href, startY: e.clientY, rows };
    dropRef.current = null;
    setIndicatorTop(null);
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLSpanElement>) {
    const d = dragRef.current;
    if (!d) return;
    // 没按住移动够 4px 就当点击，不进入拖动，避免误触闪烁
    if (dragHref === null && Math.abs(e.clientY - d.startY) < 4) return;
    if (dragHref !== d.href) setDragHref(d.href);

    // 行位置在拖动期间不变（列表不做实时重排），用按下时量好的中线算插入位，不抖动
    let k = d.rows.length;
    for (let i = 0; i < d.rows.length; i++) {
      if (e.clientY < d.rows[i].mid) {
        k = i;
        break;
      }
    }
    dropRef.current = k;
    if (k < d.rows.length) setIndicatorTop(d.rows[k].top - 4);
    else if (d.rows.length > 0) setIndicatorTop(d.rows[d.rows.length - 1].bottom + 3);
  }

  function endDrag(commit: boolean) {
    const d = dragRef.current;
    const k = dropRef.current;
    dragRef.current = null;
    dropRef.current = null;
    setDragHref(null);
    setIndicatorTop(null);
    if (!commit || !d || k == null) return;
    const others = ordered.filter((it) => it.href !== d.href);
    const dragged = ordered.find((it) => it.href === d.href);
    if (!dragged) return;
    const next = [...others];
    next.splice(Math.max(0, Math.min(k, next.length)), 0, dragged);
    if (next.some((it, i) => it.href !== ordered[i]?.href)) persistOrder(next);
  }

  function toggle(href: string, on: boolean) {
    if (on) {
      save({ order: custom.order, hidden: custom.hidden.filter((h) => h !== href) });
    } else {
      if (visibleCount <= 1) {
        toast.error("至少保留一项侧栏菜单");
        return;
      }
      save({ order: custom.order, hidden: [...custom.hidden, href] });
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <SectionTitle>侧栏菜单</SectionTitle>
          <p className="mt-1 text-xs text-muted-foreground">
            拖动左侧手柄调整顺序，关掉开关即从侧栏隐藏。改动立即生效并保存，只跟你这个账号走。
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={isDefault || saving || loading}
          onClick={() => save({ order: [], hidden: [] })}
        >
          <RotateCcwIcon data-slot="icon" />
          恢复默认
        </Button>
      </div>

      {loading ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <ul ref={listRef} className="relative flex select-none flex-col gap-1.5" aria-label="侧栏菜单项">
          {ordered.map((item, i) => {
            const hiddenNow = hidden.has(item.href);
            const isDragged = dragHref === item.href;
            return (
              <li
                key={item.href}
                data-nav-row={item.href}
                className={cn(
                  "flex items-center gap-3 rounded-md border bg-card px-3 py-2 transition-colors",
                  isDragged && "opacity-50",
                  hiddenNow && "bg-muted/40",
                )}
              >
                <span
                  onPointerDown={(e) => handlePointerDown(e, item.href)}
                  onPointerMove={handlePointerMove}
                  onPointerUp={(e) => {
                    // 结束时释放捕获，防止后续 move 事件还打到这里
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
                    endDrag(true);
                  }}
                  onPointerCancel={() => endDrag(false)}
                  onLostPointerCapture={() => {
                    if (dragRef.current) endDrag(false);
                  }}
                  title="按住拖动调整顺序"
                  aria-label={`拖动「${item.label}」调整顺序`}
                  role="button"
                  tabIndex={-1}
                  className={cn(
                    "shrink-0 cursor-grab touch-none text-muted-foreground hover:text-foreground active:cursor-grabbing",
                    isDragged && "cursor-grabbing text-foreground",
                  )}
                >
                  <GripVerticalIcon className="size-4" />
                </span>
                <item.icon className={cn("size-4 shrink-0", hiddenNow ? "text-muted-foreground/60" : "text-muted-foreground")} />
                <div className={cn("min-w-0 flex-1", hiddenNow && "opacity-60")}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-sm font-medium">{item.label}</span>
                    <span className="text-xs text-muted-foreground">{groupOfNav(item.href)}</span>
                  </div>
                  {item.hint ? <p className="truncate text-xs text-muted-foreground">{item.hint}</p> : null}
                </div>
                <span className="flex shrink-0 items-center gap-0.5">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={i === 0}
                    title={`上移 ${item.label}`}
                    aria-label={`上移 ${item.label}`}
                    onClick={() => move(item.href, -1)}
                  >
                    <ChevronUpIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={i === ordered.length - 1}
                    title={`下移 ${item.label}`}
                    aria-label={`下移 ${item.label}`}
                    onClick={() => move(item.href, 1)}
                  >
                    <ChevronDownIcon />
                  </Button>
                </span>
                <Switch
                  checked={!hiddenNow}
                  onCheckedChange={(v) => toggle(item.href, v === true)}
                  aria-label={`在侧栏显示 ${item.label}`}
                  title={hiddenNow ? "点击显示到侧栏" : "点击从侧栏隐藏"}
                />
              </li>
            );
          })}
          {indicatorTop != null ? (
            <span
              aria-hidden
              className="pointer-events-none absolute inset-x-0 h-0.5 rounded-full bg-primary"
              style={{ top: indicatorTop }}
            />
          ) : null}
        </ul>
      )}

      <CallOut title="说明">
        隐藏只影响侧栏菜单的显示，不改变账号权限与数据；被隐藏的页面仍可通过地址或全局检索（Ctrl+K）打开。
        Alt+1…9 快捷键按此处排序后的可见列表顺序跳转。侧栏的宽度、主题色等其他界面偏好不受影响。
      </CallOut>
    </div>
  );
}
