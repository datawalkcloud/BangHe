/**
 * 侧栏导航配置（05 §2 应用骨架）。
 *
 * Alt+1..9 按 items 的**展开顺序**跳转，所以这里的顺序就是快捷键顺序，
 * 调整顺序等于改快捷键，必须同步改 §5 的表格与顶栏的「快捷键一览」。
 *
 * 说明：/masters 与 /reports 在路由表里是动态段，侧栏要"点基础档案永远落在品种页"，
 * 因此这里存的是**已展开的真实 URL**而非路由 pattern。跳转统一走 useGo()，
 * 路径写错由路由的 defaultNotFoundComponent 兜底成中文空态，不会白屏。
 */
import {
  BarChart3Icon,
  BookOpenIcon,
  BoxesIcon,
  Building2Icon,
  ClipboardListIcon,
  CogIcon,
  CreditCardIcon,
  FlaskConicalIcon,
  LayoutDashboardIcon,
  LifeBuoyIcon,
  PackageOpenIcon,
  PlugZapIcon,
  ScaleIcon,
  Settings2Icon,
  UsersIcon,
  WalletIcon,
} from "lucide-react";
import type { ComponentType } from "react";

export interface NavEntry {
  label: string;
  /** 已展开的真实 URL */
  href: string;
  /** 高亮前缀，/masters/prices 也要点亮"基础档案" */
  match: string;
  icon: ComponentType<{ className?: string }>;
  hint?: string;
}

function item(
  label: string,
  href: string,
  icon: ComponentType<{ className?: string }>,
  hint: string,
): NavEntry {
  const seg = href.split("/").filter(Boolean);
  // /masters/prices 这类多段路径，高亮只看第一段
  return { label, href, icon, hint, match: seg.length ? `/${seg[0]}` : "/" };
}

export const NAV_GROUPS: { label: string; items: NavEntry[] }[] = [
  {
    label: "概览",
    items: [
      item("首页看板", "/", LayoutDashboardIcon, "今日收购概览与告警"),
    ],
  },
  {
    label: "作业",
    items: [
      item("磅房作业", "/workstation", ScaleIcon, "读卡 · 过磅 · 化验 · 打印 · 结算"),
      item("化验作业", "/qc", FlaskConicalIcon, "待检队列与质检单"),
      item("流转卡片", "/cards", CreditCardIcon, "卡池登记、注销、删除、空闲预警"),
      item("生产加工", "/processing", CogIcon, "领料加工、一料多产，成品/副产品入仓"),
    ],
  },
  {
    label: "往来结算",
    items: [
      item("农户单位", "/parties", UsersIcon, "售粮人档案与履历"),
      item("代发组织", "/disbursement", Building2Icon, "启用代发资格、签约与分户清单"),
      item("结算中心", "/settlements", WalletIcon, "合并结算与结算单"),
      item("付款挂账", "/payments", CreditCardIcon, "付款登记、挂账超期"),
      item("人工费用", "/unload", ClipboardListIcon, "卸货费、拉货司机费等人工费用台账、汇总与付款"),
      item("支付方式", "/payment-methods", CreditCardIcon, "内置渠道与自定义代收方式"),
      item("资金账户", "/fund-accounts", WalletIcon, "企业银行/现金/微信/支付宝账户与默认账户"),
    ],
  },
  {
    label: "台账",
    items: [
      item("磅单中心", "/orders", ClipboardListIcon, "全部过磅单查询与打印"),
      item("销售单", "/outbound", PackageOpenIcon, "销售计价、应收货款与登记出库"),
      item("库存台账", "/stock", BoxesIcon, "仓房 × 品种结存与出入库流水"),
      item("台账报表", "/reports/ledger", BarChart3Icon, "监管台账与统计分析"),
    ],
  },
  {
    label: "系统",
    items: [
      item("基础档案", "/masters/varieties", BookOpenIcon, "品种、仓房、价目"),
      item("设备中心", "/devices", PlugZapIcon, "地磅、读卡、抓拍、打印"),
      item("系统设置", "/system/audit", Settings2Icon, "权限、留痕、备份、参数、常用语、打印模板"),
      // 二次开发提示：AGPL 允许移除本入口，但分发须遵守协议；若要保留，请把联系方式
      // （src/lib/support.ts）换成你自己的。完整前提见 SupportPage 文件头说明。
      item("技术支持", "/support", LifeBuoyIcon, "微信 · QQ 联系方式与远程协助"),
    ],
  },
];

/** 展开后的平铺列表，Alt+N 用 */
export const NAV_FLAT: NavEntry[] = NAV_GROUPS.flatMap((g) => g.items);

export function isNavActive(entry: NavEntry, pathname: string): boolean {
  if (entry.match === "/") return pathname === "/";
  // 首页看板只在根路径高亮；其余按一级前缀高亮，
  // 但 /orders/$no 这类详情仍归属其前缀，符合"我在哪个模块"的直觉
  return pathname === entry.href || pathname.startsWith(`${entry.match}/`) || pathname === entry.match;
}
