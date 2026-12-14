import { useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon, SearchIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import type { PaymentMethodDef } from "@/lib/constants";
import { cn } from "cn";

/**
 * 付款方式选择——级联飞出子菜单 + 顶部搜索：
 * · 不输入时：每个分组是子菜单项，悬停在其右侧弹出下一级面板（Base UI 子菜单，自动对齐）。
 * · 输入时：切换成扁平命中列表（按「分组 › 名称」匹配），点选即回填 code。
 * · allowAgency=false 只放行直付并剪掉不含直付叶子的分组；exclude 排除指定 code。
 */
export function PaymentMethodCascader({
  rows,
  allowAgency,
  value,
  onChange,
  disabled,
  invalid,
  exclude,
}: {
  rows: readonly PaymentMethodDef[];
  allowAgency: boolean;
  value: string;
  onChange: (code: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  exclude?: readonly string[];
}) {
  const banKey = exclude?.join(",") ?? "";
  const nodes = useMemo(() => {
    const banned = new Set(banKey ? banKey.split(",") : []);
    return rows.filter(
      (m) => m.is_active === 1 && !banned.has(m.code) && (allowAgency || m.kind === "direct"),
    );
  }, [rows, allowAgency, banKey]);

  const byId = useMemo(() => new Map(nodes.map((m) => [m.id, m])), [nodes]);
  const childrenOf = useMemo(() => {
    const map = new Map<number | null, PaymentMethodDef[]>();
    for (const m of nodes) {
      const k = m.parent_id ?? null;
      const arr = map.get(k);
      if (arr) arr.push(m);
      else map.set(k, [m]);
    }
    for (const a of map.values())
      a.sort((x, y) => (x.kind === "group" ? 0 : 1) - (y.kind === "group" ? 0 : 1) || x.sort - y.sort || x.id - y.id);
    return map;
  }, [nodes]);

  const hasLeaf = (n: PaymentMethodDef): boolean =>
    n.kind === "direct" || (n.kind === "agency" && allowAgency)
      ? true
      : n.kind === "group" && (childrenOf.get(n.id) ?? []).some(hasLeaf);
  const visible = (pid: number | null) => (childrenOf.get(pid) ?? []).filter(hasLeaf);

  const pathOf = (m: PaymentMethodDef): string[] => {
    const p: string[] = [];
    let cur = m.parent_id ?? null;
    while (cur != null) {
      const g = byId.get(cur);
      if (!g) break;
      p.unshift(g.name);
      cur = g.parent_id ?? null;
    }
    return p;
  };
  const labelOf = (m: PaymentMethodDef): string => {
    const p = pathOf(m);
    return p.length ? `${p.join(" › ")} › ${m.name}` : m.name;
  };
  const leaves = useMemo(() => nodes.filter((m) => m.kind !== "group"), [nodes]);
  const codeToLabel = useMemo(() => new Map(leaves.map((m) => [m.code, labelOf(m)])), [leaves, byId]);
  const shown = value ? codeToLabel.get(value) ?? value : "";

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  // 开框即聚焦搜索框；关框清空查询
  useEffect(() => {
    if (open) {
      setQuery("");
      const t = setTimeout(() => inputRef.current?.focus(), 0);
      return () => clearTimeout(t);
    }
  }, [open]);

  const q = query.trim().toLowerCase();
  const matched = q ? leaves.filter((m) => labelOf(m).toLowerCase().includes(q)) : [];

  function pick(code: string) {
    onChange(code);
    setOpen(false);
  }

  function renderItems(list: PaymentMethodDef[]) {
    return list.map((m) =>
      m.kind === "group" ? (
        <DropdownMenuSub key={m.id}>
          <DropdownMenuSubTrigger>{m.name}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>{renderItems(visible(m.id))}</DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : (
        <DropdownMenuItem key={m.id} onClick={() => pick(m.code)}>
          <span className="truncate">{m.name}</span>
          {m.kind === "agency" && <span className="text-[11px] text-muted-foreground">代收</span>}
          {value === m.code && <CheckIcon className="ml-auto" />}
        </DropdownMenuItem>
      ),
    );
  }

  const rootItems = visible(null);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        type="button"
        disabled={disabled}
        className={cn(
          "flex h-9 w-full items-center justify-between gap-2 rounded-4xl border border-input bg-input/30 px-3 text-sm",
          "hover:bg-input/50 data-open:border-ring",
          invalid && "border-destructive ring-1 ring-destructive",
          disabled && "pointer-events-none opacity-50",
        )}
      >
        <span className={cn("truncate text-left", shown ? "text-foreground" : "text-muted-foreground")}>
          {shown || "选择付款方式"}
        </span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[13rem]">
        <div className="p-1 pb-0.5">
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              // 拦住方向/回车，别让菜单的键盘导航抢走输入框焦点
              onKeyDown={(e) => {
                if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Home", "End"].includes(e.key))
                  e.stopPropagation();
              }}
              placeholder="搜索分组或付款方式…"
              className="h-8 pl-8 text-sm"
            />
          </div>
        </div>
        {q ? (
          matched.length === 0 ? (
            <div className="px-3 py-2 text-sm text-muted-foreground">没有匹配项</div>
          ) : (
            matched.map((m) => (
              <DropdownMenuItem key={m.id} onClick={() => pick(m.code)}>
                <span className="truncate">{labelOf(m)}</span>
                {m.kind === "agency" && <span className="text-[11px] text-muted-foreground">代收</span>}
                {value === m.code && <CheckIcon className="ml-auto" />}
              </DropdownMenuItem>
            ))
          )
        ) : rootItems.length ? (
          renderItems(rootItems)
        ) : (
          <div className="px-3 py-2 text-sm text-muted-foreground">没有可选方式</div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
