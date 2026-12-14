/**
 * 全局检索「按区块标题直达」的定位高亮（05 §5）。
 *
 * 检索命中一个页面内的区块/卡片标题时，先跳过去、再带一句「找这个标题」的意图过来。
 * 页面是懒加载、数据异步的，标题节点不会在导航那一帧就存在，所以这里等几帧、找到再滚动并闪一下。
 *
 * 用模块内的一次性信号而不是 URL 查询参数：各页路由的 validateSearch 不一（有的会把未知参数裁掉），
 * 参数会被吞导致定位失灵；信号只在内存里活一次，不进历史、不污染地址栏。
 *
 * 定位靠共享排版件（PageHeader 的 h1、SectionTitle 的 h2、Card 的 CardTitle）统一挂的
 * `data-heading`——一处标记，全站标题自动可寻，不必逐页逐块补锚点。
 */
import { useEffect, useState } from "react";
import { useLocation } from "@tanstack/react-router";

let pending: string | null = null;
const subscribers = new Set<() => void>();
const emit = () => subscribers.forEach((fn) => fn());

/** 检索选中区块标题时调用：记下要找的标题并唤醒监听方 */
export function requestHeadingFocus(heading: string) {
  pending = heading;
  emit();
}

/** 标题文本归一：去掉所有空白，比较时容忍排版里塞进去的空格 / 换行 */
function normalize(s: string): string {
  return s.replace(/\s+/g, "");
}

/** 在已渲染的 DOM 里找 data-heading 文本匹配的节点（精确优先，其次包含——卡片标题常带计数/徽标后缀） */
function findHeading(root: ParentNode, want: string): HTMLElement | null {
  const nodes = Array.from(root.querySelectorAll<HTMLElement>("[data-heading]"));
  return (
    nodes.find((n) => normalize(n.textContent ?? "") === want) ??
    nodes.find((n) => normalize(n.textContent ?? "").includes(want)) ??
    null
  );
}

/** 挂在 AppShell：意图到达或路由变化时轮询找节点，找到就滚动 + 高亮，最多约 2.5s 后放弃 */
export function useHeadingFocus() {
  const location = useLocation();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const fn = () => setTick((x) => x + 1);
    subscribers.add(fn);
    return () => void subscribers.delete(fn);
  }, []);

  useEffect(() => {
    if (!pending) return;
    const want = normalize(pending);
    if (!want) {
      pending = null;
      return;
    }
    let raf = 0;
    let timer = 0;
    let tries = 0;
    const poll = () => {
      const el = findHeading(document, want);
      if (el) {
        pending = null; // 命中即消费，重复渲染不再闪
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.dataset.flash = "1";
        timer = window.setTimeout(() => delete el.dataset.flash, 2200);
        return;
      }
      if (++tries < 160) raf = requestAnimationFrame(poll);
    };
    raf = requestAnimationFrame(poll);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
    // location.href 变化 = 真的换了页面（哪怕同组件），重开一轮；tick 覆盖 requestHeadingFocus 的唤醒
  }, [tick, location.href]);
}
