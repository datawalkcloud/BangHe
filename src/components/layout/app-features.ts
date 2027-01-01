/**
 * 功能目录（全局检索「按功能找」的单一来源，05 §5）。
 *
 * 这个文件是**纯数据 + 侧栏导航**，不 import 任何页面组件——
 * 页面（Masters/Reports/System）反过来从这里取各自的分区清单与 key 类型，
 * 于是「页面上的 tab」和「检索里能搜到的功能」永远是同一批，改一处两处同步。
 *
 * 之所以不把页面值 import 进来：路由表把 21 个页面都做了代码分割（router.tsx 首包注释），
 * 检索面板在 AppShell 里、属于首包，拽页面会把整块页面代码拖回启动时执行。
 * 所以数据只能放在这种轻量模块里，让两边共用。
 */
import type { ComponentType } from "react";
import { BarChart3Icon, BookOpenIcon, LayoutDashboardIcon, LifeBuoyIcon, PlugZapIcon, ScaleIcon, Settings2Icon, SlidersHorizontalIcon } from "lucide-react";
import { NAV_GROUPS } from "@/components/layout/app-nav";
import { SETTINGS_CATALOG, SETTINGS_GROUP } from "@/lib/settings-catalog";

/* ──────────────────────────────  基础档案 /masters  ────────────────────────────── */

export type MastersSection =
  | "varieties"
  | "categories"
  | "grades"
  | "bagTypes"
  | "banks"
  | "warehouses"
  | "prices"
  | "unloadRates";
/** 这些分区已迁走（05 §3）：options/settings 并入系统设置；unloadWorkers 并入「卸货管理」页。
 *  名字留着只为把旧链接——收藏夹、聊天里贴过的地址、文档里的 `/masters/unloadWorkers`——跳到新位置，
 *  而不是落回商品页让人以为点错了。 */
export type MastersLegacySection = "options" | "settings" | "unloadWorkers";
export type MastersSectionInput = MastersSection | MastersLegacySection;

/** 真正成 tab、可被检索的功能分区（不含上面两个旧链接兼容段） */
export const MASTERS_TABS: { key: MastersSection; label: string; desc?: string }[] = [
  { key: "varieties", label: "商品与指标", desc: "按商品挂水分、杂质等指标" },
  { key: "categories", label: "商品分类" },
  { key: "grades", label: "商品等级" },
  { key: "bagTypes", label: "袋型", desc: "出库按袋计量的固定重量包装袋（吨袋、25kg小袋…）" },
  { key: "banks", label: "开户银行", desc: "结算付款的银行名单" },
  { key: "warehouses", label: "仓房与货位", desc: "仓房、货位与核定容量" },
  { key: "prices", label: "收购价目表", desc: "分商品分等级的挂牌收购价" },
  { key: "unloadRates", label: "卸货单价", desc: "按商品、工人维护卸货吨价" },
];

/* ──────────────────────────────  台账报表 /reports  ────────────────────────────── */

export type ReportKind = "ledger" | "daily" | "quality" | "parties" | "staff";

export const REPORT_TABS: { key: ReportKind; label: string; desc: string }[] = [
  { key: "ledger", label: "收购明细台账", desc: "逐单全字段，报送与稽查用" },
  { key: "daily", label: "日报", desc: "按商品汇总，同比环比" },
  { key: "quality", label: "质量分析", desc: "水分杂质分布、等级占比" },
  { key: "parties", label: "农户排行", desc: "售粮排行与未付对账" },
  { key: "staff", label: "作业量与异常", desc: "手录占比、作废补打" },
];

/* ──────────────────────────────  系统设置 /system  ────────────────────────────── */

export type SystemSection =
  | "users"
  | "staff"
  | "audit"
  | "backup"
  | "shift"
  | "window"
  | "appearance"
  | "nav"
  | "basics"
  | "payment-methods"
  | "fund-accounts"
  | "options"
  | "settings"
  | "templates";

export const SYSTEM_TABS: { key: SystemSection; label: string; desc?: string }[] = [
  { key: "users", label: "登录与权限", desc: "当前操作员与岗位可见范围" },
  { key: "staff", label: "员工与岗位", desc: "人员档案、岗位权限矩阵（仅站长可改）" },
  { key: "audit", label: "操作审计", desc: "关键动作留痕，迎检必查" },
  { key: "backup", label: "备份与恢复", desc: "留存参数自查与体检" },
  { key: "shift", label: "日结交班", desc: "封账前的挂起清单" },
  { key: "window", label: "窗口", desc: "关闭主窗口是退出还是藏进托盘，只影响本机" },
  { key: "appearance", label: "外观与主题", desc: "显示模式与色板，只影响本机" },
  { key: "nav", label: "导航设置", desc: "定制侧栏菜单显示哪些页面、排列顺序，只跟本账号走" },
  // 这一节不给 desc：页头那句「基础设置 · …」之前重复了节内已经在说的东西，去掉后只剩标题本身
  { key: "basics", label: "基础设置" },
  { key: "payment-methods", label: "支付方式", desc: "内置渠道与自定义代收方式" },
  { key: "fund-accounts", label: "资金账户", desc: "企业银行/现金/微信/支付宝账户与默认账户" },
  { key: "options", label: "常用语/快捷选项", desc: "作废事由、拒收原因等六类下拉话术，全站共用一份字典" },
  { key: "settings", label: "站点参数", desc: "影响正在进行的过磅作业，仅站长可改，改动进审计" },
  { key: "templates", label: "打印模板", desc: "按纸张分存的票据版式与可打印字段" },
];

/* ──────────────────────────────  可检索功能索引  ────────────────────────────── */

/**
 * 侧栏把「基础档案 / 台账报表 / 系统设置」这三个多 tab 模块收成了一条入口（落在各自的默认分区），
 * 检索里却要把每个分区都摊开成一条，才谈得上「尽可能全」。这里声明哪条导航按哪个模块展开、
 * 展开后各分区挂哪个图标（沿用模块入口本身的图标，认得出是从哪进来的）。
 */
const EXPANDABLE: Record<string, { module: string; icon: ComponentType<{ className?: string }>; tabs: { key: string; label: string; desc?: string }[] }> = {
  "/masters": { module: "基础档案", icon: BookOpenIcon, tabs: MASTERS_TABS },
  "/reports": { module: "台账报表", icon: BarChart3Icon, tabs: REPORT_TABS },
  "/system": { module: "系统设置", icon: Settings2Icon, tabs: SYSTEM_TABS },
};

/**
 * 一条可检索的功能。`trail` 是它在应用里的层级路径（不含自身名字），检索结果里以
 * 「系统设置 › 站点参数 › 过磅计量」这样的面包屑显示——搜得到只是第一步，
 * 现场得看清「这条藏在哪儿」才敢点。
 */
export interface FeatureEntry {
  key: string;
  label: string;
  /** 从模块到直接父级的路径，如 ["系统设置","站点参数","过磅计量"]；顶层入口是其所在导航分组 */
  trail: string[];
  /** 一行补充说明（参数含义、分区用途…），有则接在面包屑后 */
  hint?: string;
  /** 已展开的真实 URL，与侧栏同一口径；直达具体参数时带 `search.focus` 让设置页定位并高亮 */
  href: string;
  search?: Record<string, string>;
  /** 页内区块标题：选中后除跳到 href，还唤醒 lib/heading-focus 把该标题滚动并高亮 */
  anchor?: string;
  icon: ComponentType<{ className?: string }>;
  /** 参与匹配的文本（比可见文案更宽：含面包屑、英文键名、说明），已小写 */
  haystack: string;
}

/**
 * 「站点参数」这一 tab 再往下摊一层：把 `settings-catalog.ts` 里的每一颗参数都做成可直达项。
 * 参数清单以目录为唯一来源，页面上出现的和这里能搜到的永远同一批；键与单位也进命中词，
 * 老纸单上抄来的 `tare_tolerance_pct` 之类直接贴进检索框就能找到。
 */
const SETTINGS_TAB = { module: "系统设置", section: "站点参数", base: "/system/settings", icon: SlidersHorizontalIcon };

function featureTrail(...parts: (string | undefined)[]): string[] {
  return parts.filter((p): p is string => Boolean(p));
}

/**
 * 页面内部的区块标题（卡片 / 小节名），也做成可直达项——现场常记得"那块开关在哪"而不是它属于哪个页面。
 * 每项 = 一个页面里稳定具名的块：`page` 是跳转路由、`heading` 必须与页面上标题文本一致（定位靠它比对
 * `data-heading`，见 lib/heading-focus.ts），`group` 是页内的中间层级（如系统设置下的某个分区）。
 * 加一块：页面用共享排版件（PageHeader/SectionTitle/CardTitle）渲染即自带 data-heading，这里补一行即可。
 */
const ANCHOR_GROUPS: {
  page: string;
  module: string;
  icon: ComponentType<{ className?: string }>;
  items: { heading: string; group?: string; hint?: string }[];
}[] = [
  {
    page: "/workstation",
    module: "磅房作业",
    icon: ScaleIcon,
    items: [
      { heading: "身份与制单", hint: "读卡、选售粮人、建这一单" },
      { heading: "称重区", hint: "上磅取毛重 / 皮重，判稳与手录" },
      { heading: "皮重参考", hint: "该车该户历史皮重对照" },
      { heading: "化验区", hint: "水分、杂质等质检录入" },
      { heading: "过磅画面", hint: "抓拍摄像头取景" },
      { heading: "在途作业", hint: "已上磅未完成的单" },
      { heading: "单据草稿", hint: "未完成的销售单和登记出库单" },
    ],
  },
  {
    page: "/system/window",
    module: "系统设置",
    icon: Settings2Icon,
    items: [
      { heading: "关闭窗口时", group: "窗口", hint: "退出还是藏进托盘，按账号各存一份" },
      { heading: "屏幕软键盘", group: "窗口", hint: "数字、证号、金额、车牌的点选键盘显隐" },
    ],
  },
  {
    page: "/system/appearance",
    module: "系统设置",
    icon: Settings2Icon,
    items: [
      { heading: "组件风格", group: "外观与主题" },
      { heading: "基础色板", group: "外观与主题", hint: "整站明暗与色相基调" },
      { heading: "主题色", group: "外观与主题", hint: "强调色 / 主按钮" },
      { heading: "图表色", group: "外观与主题" },
      { heading: "圆角", group: "外观与主题" },
      { heading: "菜单", group: "外观与主题", hint: "侧栏布局与密度" },
    ],
  },
  {
    page: "/",
    module: "首页看板",
    icon: LayoutDashboardIcon,
    items: [
      { heading: "设备状态", hint: "地磅、读卡、相机、打印在线情况" },
      { heading: "售粮人构成", hint: "农户 / 单位占比" },
      { heading: "在途状态与作业节奏", hint: "按磅单状态与到磅时段" },
    ],
  },
  {
    page: "/devices",
    module: "设备中心",
    icon: PlugZapIcon,
    items: [
      { heading: "通信参数", hint: "所选地磅的连接方式与串口 / 网络参数" },
    ],
  },
  {
    page: "/support",
    module: "技术支持",
    icon: LifeBuoyIcon,
    items: [
      { heading: "产品与更新", hint: "版本、检查更新" },
      { heading: "服务与合作", hint: "联系方式与远程协助" },
    ],
  },
];

function buildFeatures(): FeatureEntry[] {
  const out: FeatureEntry[] = [];
  for (const group of NAV_GROUPS) {
    for (const entry of group.items) {
      const expand = EXPANDABLE[entry.match];
      if (expand) {
        for (const tab of expand.tabs) {
          const isSettingsTab = entry.match === "/system" && tab.key === "settings";
          out.push({
            key: `${entry.match}/${tab.key}`,
            label: tab.label,
            trail: featureTrail(expand.module),
            hint: tab.desc,
            href: `${entry.match}/${tab.key}`,
            icon: expand.icon,
            haystack: `${tab.label} ${expand.module} ${tab.desc ?? ""} ${group.label} ${tab.key}`.toLowerCase(),
          });
          // 站点参数：摊开成一颗颗参数，层级显示到所属分组
          if (isSettingsTab) {
            for (const c of SETTINGS_CATALOG) {
              const grp = SETTINGS_GROUP[c.group];
              out.push({
                key: `setting:${c.key}`,
                label: c.label,
                trail: featureTrail(SETTINGS_TAB.module, SETTINGS_TAB.section, grp),
                hint: c.hint,
                href: SETTINGS_TAB.base,
                search: { focus: c.key },
                icon: SETTINGS_TAB.icon,
                haystack: `${c.label} ${grp} ${SETTINGS_TAB.section} ${c.key} ${c.hint ?? ""}`.toLowerCase(),
              });
            }
          }
        }
      } else {
        // 单页入口：面包屑 = 所在导航分组；命中词覆盖名称、说明、所属分组
        out.push({
          key: entry.href,
          label: entry.label,
          trail: featureTrail(group.label),
          hint: entry.hint,
          href: entry.href,
          icon: entry.icon,
          haystack: `${entry.label} ${entry.hint ?? ""} ${group.label}`.toLowerCase(),
        });
      }
    }
  }

  // 页面内部的区块标题：跳转带 ?h=<标题>，由 lib/heading-focus.ts 在全局滚动并高亮
  for (const g of ANCHOR_GROUPS) {
    for (const a of g.items) {
      const trail = featureTrail(g.module, a.group);
      out.push({
        key: `${g.page}#${a.heading}`,
        label: a.heading,
        trail,
        hint: a.hint,
        href: g.page,
        anchor: a.heading,
        icon: g.icon,
        haystack: `${a.heading} ${trail.join(" ")} ${a.hint ?? ""}`.toLowerCase(),
      });
    }
  }
  return out;
}

/** 摊平后的全部可直达功能（含站点参数的每颗参数），检索面板据此匹配。顺序即展示顺序，不做二次排序 */
export const FEATURES: FeatureEntry[] = buildFeatures();

/**
 * 按关键词匹配功能。支持空格分词（每段都命中才算），
 * 命中集与页面 tab / 参数目录同源——新增或改名一处即可，这里自动跟上。
 */
export function matchFeatures(kw: string, limit = 8): FeatureEntry[] {
  const q = kw.trim().toLowerCase();
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const hits: FeatureEntry[] = [];
  for (const f of FEATURES) {
    if (tokens.every((t) => f.haystack.includes(t))) {
      hits.push(f);
      if (hits.length >= limit) break;
    }
  }
  return hits;
}
