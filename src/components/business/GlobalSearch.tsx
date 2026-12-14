/**
 * 全局检索 Ctrl+K（05 §5）。
 *
 * 现场真实诉求是"客户报个车牌或姓氏，我要立刻找到那张单"，
 * 所以命中项直接带出可跳转的单据/档案/结算单，而不是只给一个列表页链接。
 *
 * 除了业务数据，还支持"按功能找"：输入功能名直达对应页面（侧栏里所有能点到的地方，
 * 含基础档案 / 台账报表 / 系统设置的每个分区）。业务命中在服务端做、要关掉 cmdk 本地过滤；
 * 功能命中纯前端、来自 `app-features` 的静态索引，与后端通道无关。
 *
 * 列表用 shadcn 的 Command（cmdk）：上下键选择、回车打开、Esc 关闭都由它托管，
 * 不必再自己维护 cursor 状态。
 */
import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { CreditCardIcon, FileTextIcon, UsersIcon } from "lucide-react";
import { api } from "@/lib/api";
import { ORDER_STATUS } from "@/lib/constants";
import { money, ton, varietyLabel } from "@/lib/format";
import { searchKeyword } from "@/lib/ticket-code";
import { matchFeatures, type FeatureEntry } from "@/components/layout/app-features";
import { requestHeadingFocus } from "@/lib/heading-focus";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Kbd } from "@/components/business/layout";

interface Hit {
  key: string;
  group: "磅单" | "售粮人" | "结算单" | "在场";
  icon: typeof FileTextIcon;
  title: string;
  desc: string;
  trailing?: string;
  to: string;
  params?: Record<string, string | number>;
}

/** 结果分组的固定顺序：先单后档再结算，跟现场"手上有单就先找单"的习惯一致 */
const GROUP_ORDER: Hit["group"][] = ["磅单", "售粮人", "结算单"];

export function GlobalSearch({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [kw, setKw] = useState("");
  const navigate = useNavigate();

  /**
   * 随打随查、没有回车那一步可拦，所以归一在查询这一侧：手上的老纸带着比号多两位的载荷
   * （本版码就是单号本体，02 §F1.4），库里那些号都不带前两位。框里照旧显示扫到的原文——
   * 这是"你打什么看什么"的检索面板，不动人家的输入。
   */
  const eff = searchKeyword(kw);

  const { data } = useQuery({
    queryKey: ["global-search", eff],
    queryFn: () => api.search(eff),
    enabled: open && eff.length > 0,
  });
  /** 空输入时改给"在场名单"：不打字的人点开就能挑今天在场的那张单 */
  const { data: openOrders = [] } = useQuery({
    queryKey: ["openOrders"],
    queryFn: () => api.openOrders(),
    enabled: open && eff.length === 0,
  });

  const hits = useMemo<Hit[]>(() => {
    if (!data) return [];
    return [
      ...data.orders.map<Hit>((o) => ({
        key: `o${o.order_no}`,
        group: "磅单",
        icon: FileTextIcon,
        title: o.order_no,
        desc: `${o.party_name} · ${varietyLabel(o.variety_name)} · ${o.business_date}`,
        trailing: o.settlement_weight_01kg != null ? ton(o.settlement_weight_01kg) : undefined,
        to: "/orders/$orderNo",
        params: { orderNo: o.order_no },
      })),
      ...data.parties.map<Hit>((p) => ({
        key: `p${p.id}`,
        group: "售粮人",
        icon: UsersIcon,
        title: p.name,
        desc: `${p.party_type === "farmer" ? "农户" : "单位"} · 证号尾号 ${p.id_card_no.slice(-4)}`,
        to: "/parties/$id",
        params: { id: p.id },
      })),
      ...data.settlements.map<Hit>((s) => ({
        key: `s${s.settle_no}`,
        group: "结算单",
        icon: CreditCardIcon,
        title: s.settle_no,
        desc: `${s.party_name} · ${s.business_date}`,
        trailing: money(s.payable_fen),
        to: "/settlements/$settleNo",
        params: { settleNo: s.settle_no },
      })),
    ];
  }, [data]);

  /** 「按功能找」：输入功能名/分区名直达页面，纯前端静态索引，与后端无关 */
  const featureHits = useMemo(() => (eff ? matchFeatures(kw) : []), [eff, kw]);

  /** 空输入时的那份"在场名单"：形状与命中项一致，点一下同样直达磅单页 */
  const openHits = useMemo<Hit[]>(
    () =>
      openOrders.map<Hit>((o) => ({
        key: `w${o.order_no}`,
        group: "在场",
        icon: FileTextIcon,
        title: o.order_no,
        desc: `${o.party_name} · ${ORDER_STATUS[o.status].label}`,
        trailing: o.settlement_weight_01kg != null ? ton(o.settlement_weight_01kg) : undefined,
        to: "/orders/$orderNo",
        params: { orderNo: o.order_no },
      })),
    [openOrders],
  );

  function go(h: Hit) {
    onOpenChange(false);
    // 命中项的 to/params 是从三个不同路由拼出来的 union，
    // 这里走一次收敛比在三处各写一个 Link 更划算
    void navigate({ to: h.to as never, params: h.params as never });
  }

  function goFeature(f: FeatureEntry) {
    onOpenChange(false);
    // 站点参数带 search.focus 让设置页精确定位；页内区块标题走内存信号唤醒全局高亮
    if (f.anchor) requestHeadingFocus(f.anchor);
    void navigate({ to: f.href as never, ...(f.search ? { search: f.search as never } : {}) });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px] gap-0 p-0">
        <DialogHeader className="border-b px-4 py-3">
          <DialogTitle className="flex items-center gap-2 text-sm font-medium">
            全局检索
            <span className="text-xs font-normal text-muted-foreground">不必打字：直接点下面在场的单</span>
          </DialogTitle>
        </DialogHeader>
        {/* 输入框容器自带 p-1，这里按对话框的 16 px 栅格纠正为 px-3。 */}
        <Command
          shouldFilter={false}
          className="rounded-none bg-transparent p-0 [&_[data-slot=command-input-wrapper]]:px-3 [&_[data-slot=command-input-wrapper]]:pt-3"
        >
          <CommandInput autoFocus value={kw} onValueChange={setKw} placeholder="单号 / 姓名 / 车牌 / 功能名（如：结算、设备、报表）" />
          <CommandList className="max-h-[320px] scroll-py-1">
            <CommandEmpty className="px-4 py-6 text-muted-foreground">
              {eff
                ? "没有匹配结果，换个说法试试，或到磅单中心按日期查"
                : "此刻没有在场单；输单号或姓名可查历史单"}
            </CommandEmpty>
            {/* 功能直达放最前：想「去做某件事」的人，不必先分清是要找单还是要找页面。
                次行显示层级面包屑（如「系统设置 › 站点参数 › 过磅计量」），点参数直达并定位。 */}
            {featureHits.length > 0 && (
              <CommandGroup heading="功能">
                {featureHits.map((f) => (
                  <CommandItem
                    key={f.key}
                    value={f.key}
                    onSelect={() => goFeature(f)}
                    className="gap-2 [&>svg:last-child]:hidden"
                  >
                    <f.icon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{f.label}</span>
                    <span className="min-w-0 shrink basis-3/5 truncate text-xs text-muted-foreground">
                      {f.trail.join(" › ")}
                      {f.hint ? <span className="text-muted-foreground/70"> · {f.hint}</span> : null}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {(eff ? GROUP_ORDER : (["在场"] as Hit["group"][])).map((g) => {
              const rows = (eff ? hits : openHits).filter((h) => h.group === g);
              if (rows.length === 0) return null;
              return (
                <CommandGroup key={g} heading={g}>
                  {rows.map((h) => (
                    <CommandItem
                      key={h.key}
                      value={h.key}
                      onSelect={() => go(h)}
                      // CommandItem 末尾挂了一个恒为 opacity-0 的选中勾（给可勾选命令用），
                      // 这里不做勾选，直接藏掉，免得右端白留 1em
                      className="gap-2 [&>svg:last-child]:hidden"
                    >
                      <h.icon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{h.title}</span>
                      <span className="min-w-0 shrink basis-1/2 truncate text-xs text-muted-foreground">{h.desc}</span>
                      {h.trailing && <span className="tnum shrink-0 text-xs tabular-nums">{h.trailing}</span>}
                    </CommandItem>
                  ))}
                </CommandGroup>
              );
            })}
          </CommandList>
        </Command>
        <div className="flex items-center gap-3 border-t px-4 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>选择
          </span>
          <span className="flex items-center gap-1">
            <Kbd>Enter</Kbd>打开
          </span>
          <span className="flex items-center gap-1">
            <Kbd>Esc</Kbd>关闭
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
