/**
 * 侧栏导航的个人定制（§9.25 `user_preference` 的 `nav.custom`）：显示哪些页面、以什么顺序显示。
 *
 * 归属是「每个账号自己的一份」：和侧栏宽度（`ui.sidebar-width`）、磅房工作模式（`workstation.mode`）
 * 同一口径——跟人走，不跟机器走；全站别人的侧栏不受影响，也不碰权限与数据。
 *
 * 存储形状：`{ "order": [href...], "hidden": [href...] }`。读出来时按「只认已知 href、去重、
 * 宽容回落默认」解析，旧版本多存/少存的菜单项不会把侧栏弄坏；**新增的菜单项**（不在保存的
 * order 里）按默认相对顺序追加在尾部，升级后不会凭空消失。
 *
 * 侧栏渲染时按最终顺序切成「连续同组的段」：默认顺序下与 NAV_GROUPS 一模一样；
 * 用户把某一项拖到别的组中间后，侧栏照实按顺序显示（组名跟随该项原来的分组）。
 */
import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { can, useSession } from "@/store/session";
import { NAV_FLAT, NAV_GROUPS, type NavEntry } from "@/components/layout/app-nav";

/** 偏好键。键名口径要过 `prefs.rs::check_key`：小写字母起始，可含 `.` `_` `-` */
export const NAV_PREF_KEY = "nav.custom";

export interface NavCustomization {
  /** 自定义排列（href 列表）；缺省项按默认顺序补在尾部 */
  order: string[];
  /** 从侧栏隐藏的 href（页面仍可经地址或全局检索到达） */
  hidden: string[];
}

export const DEFAULT_NAV_CUSTOMIZATION: NavCustomization = { order: [], hidden: [] };

const KNOWN_HREFS = new Set(NAV_FLAT.map((e) => e.href));

/** 某条导航的默认分组名（拖拽跨组后，侧栏按连续段显示组名） */
export function groupOfNav(href: string): string {
  for (const g of NAV_GROUPS) {
    if (g.items.some((it) => it.href === href)) return g.label;
  }
  return "";
}

/** 宽容解析：只认已知 href 并去重；不是合法 JSON 或形状不对 → 默认（全部显示、默认顺序）。 */
export function parseNavCustomization(raw: string | null | undefined): NavCustomization {
  if (raw == null || raw === "") return DEFAULT_NAV_CUSTOMIZATION;
  try {
    const v = JSON.parse(raw) as { order?: unknown; hidden?: unknown } | null;
    if (v == null || typeof v !== "object") return DEFAULT_NAV_CUSTOMIZATION;
    const clean = (a: unknown): string[] =>
      Array.isArray(a)
        ? Array.from(new Set(a.filter((x): x is string => typeof x === "string" && KNOWN_HREFS.has(x))))
        : [];
    return { order: clean(v.order), hidden: clean(v.hidden) };
  } catch {
    return DEFAULT_NAV_CUSTOMIZATION;
  }
}

/** 完整有序条目（未滤隐藏）：保存的顺序优先，新出现的菜单按默认顺序追加在尾部。 */
export function orderedNavEntries(c: NavCustomization): NavEntry[] {
  const byHref = new Map(NAV_FLAT.map((e) => [e.href, e]));
  const seen = new Set<string>();
  const out: NavEntry[] = [];
  for (const href of c.order) {
    const e = byHref.get(href);
    if (e && !seen.has(href)) {
      seen.add(href);
      out.push(e);
    }
  }
  for (const e of NAV_FLAT) {
    if (!seen.has(e.href)) out.push(e);
  }
  return out;
}

/** 把有序条目切成「连续同组」的段，侧栏按段渲染分组标题 */
export function groupNavRuns(entries: NavEntry[]): { label: string; items: NavEntry[] }[] {
  const out: { label: string; items: NavEntry[] }[] = [];
  for (const e of entries) {
    const label = groupOfNav(e.href);
    const last = out[out.length - 1];
    if (last && last.label === label) last.items.push(e);
    else out.push({ label, items: [e] });
  }
  return out;
}

export function useNavCustomization(): {
  custom: NavCustomization;
  /** 排序后的完整条目（含被隐藏的；编辑界面用） */
  ordered: NavEntry[];
  /** 本人那份偏好还没读回来 */
  loading: boolean;
  saving: boolean;
  save: (next: NavCustomization) => void;
} {
  const actorId = useSession((s) => s.session?.actor.id ?? null);
  const queryClient = useQueryClient();
  const queryKey = ["pref", NAV_PREF_KEY, actorId];

  const query = useQuery({
    queryKey,
    queryFn: () => api.getPref(NAV_PREF_KEY),
    enabled: actorId != null,
    staleTime: Infinity,
  });

  const custom = useMemo(() => parseNavCustomization(query.data ?? null), [query.data]);
  const ordered = useMemo(() => orderedNavEntries(custom), [custom]);

  const save = useMutation({
    mutationFn: (next: NavCustomization) => api.setPref(NAV_PREF_KEY, JSON.stringify(next)),
    // 乐观回填：拖一下、关一个开关，侧栏立刻跟着变；失败再回滚并提示
    onMutate: async (next) => {
      await queryClient.cancelQueries({ queryKey });
      const prev = queryClient.getQueryData<string | null>(queryKey);
      queryClient.setQueryData(queryKey, JSON.stringify(next));
      return { prev };
    },
    onError: (e: Error, _next, ctx) => {
      if (ctx && ctx.prev !== undefined) queryClient.setQueryData(queryKey, ctx.prev);
      toast.error(`导航设置没能保存：${e.message}`);
    },
  });

  return {
    custom,
    ordered,
    loading: actorId != null && query.isPending,
    saving: save.isPending,
    save: save.mutate,
  };
}

/**
 * 侧栏实际显示的条目（已按个人偏好排序 + 隐藏），并把「卸货管理」的
 * 功能开关/历史记录门禁一并算进去（设计稿 §2.1）——侧栏渲染与 Alt+1..9 跳转
 * 必须用同一份列表，否则快捷键会跳到看不见的页面上。
 */
export function useVisibleNavEntries(): NavEntry[] {
  const { ordered, custom } = useNavCustomization();
  const canViewUnload = can("fee.view");
  const { data: feeItemsNav } = useQuery({
    queryKey: ["fees", "items", "all"],
    queryFn: () => api.feeItemList(),
  });
  const showUnload = canViewUnload && (feeItemsNav?.some((i) => i.enabled === 1) ?? false);
  const hidden = useMemo(() => new Set(custom.hidden), [custom.hidden]);
  return useMemo(
    () => ordered.filter((e) => !hidden.has(e.href) && (e.href !== "/unload" || showUnload)),
    [ordered, hidden, showUnload],
  );
}
