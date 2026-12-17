import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangleIcon, CheckIcon, ChevronDownIcon, SearchIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import type { OrgOption } from "@/mock/types";
import { cn } from "cn";

/**
 * 代发组织选择器——沿用付款方式级联的交互，专治「几十个组织平铺难找」：
 * · 不输入时：按**乡镇**分组成子菜单，悬停在右侧飞出该乡镇下的组织（组织名 · 村）；未填乡镇的组织平铺在根层。
 * · 输入时：切成扁平命中列表，按「乡镇 · 村 · 名称」子串匹配（与 PaymentMethodCascader 同口径，无拼音依赖）。
 * · 档案缺银行账号的组织带一枚警示角标——能签，但银行转账付款前要先补账号。
 */
export function OrgPicker({
  options,
  value,
  onChange,
  disabled,
  invalid,
  placeholder = "请选择代发组织",
}: {
  options: readonly OrgOption[];
  value: number | null;
  onChange: (id: number | null) => void;
  disabled?: boolean;
  invalid?: boolean;
  placeholder?: string;
}) {
  const chosen = options.find((o) => o.party_id === value) ?? null;
  const shown = chosen ? [chosen.township, chosen.village, chosen.name].filter(Boolean).join(" · ") : "";

  // 乡镇 → 该乡镇下的组织（村名优先排序，其次名称）
  const byTownship = useMemo(() => {
    const map = new Map<string, OrgOption[]>();
    for (const o of options) {
      const key = o.township?.trim() || "";
      const arr = map.get(key);
      if (arr) arr.push(o);
      else map.set(key, [o]);
    }
    for (const arr of map.values())
      arr.sort((a, b) => (a.village || a.name).localeCompare(b.village || b.name, "zh") || a.name.localeCompare(b.name, "zh"));
    return map;
  }, [options]);

  const namedTownships = useMemo(
    () => [...byTownship.keys()].filter((k) => k).sort((a, b) => a.localeCompare(b, "zh")),
    [byTownship],
  );
  const untownshipped = byTownship.get("") ?? [];

  const fullLabel = (o: OrgOption) => [o.township, o.village, o.name].filter(Boolean).join(" · ");

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) {
      setQuery("");
      const t = setTimeout(() => inputRef.current?.focus(), 0);
      return () => clearTimeout(t);
    }
  }, [open]);

  const q = query.trim().toLowerCase();
  const matched = q ? options.filter((o) => fullLabel(o).toLowerCase().includes(q)) : [];

  function pick(id: number) {
    onChange(id);
    setOpen(false);
  }

  const leaf = (o: OrgOption) => (
    <DropdownMenuItem key={o.party_id} onClick={() => pick(o.party_id)}>
      <span className="truncate">{o.village && !o.township ? `${o.name} · ${o.village}` : o.name}</span>
      {!o.account_tail && <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" aria-label="缺收款账号" />}
      {value === o.party_id && <CheckIcon className="ml-auto size-4" />}
    </DropdownMenuItem>
  );

  const hasAny = options.length > 0;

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
          {shown || placeholder}
        </span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[min(24rem,60vh)] min-w-[15rem] overflow-y-auto">
        <div className="p-1 pb-0.5">
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Home", "End"].includes(e.key))
                  e.stopPropagation();
              }}
              placeholder="搜索组织 / 乡镇 / 村…"
              className="h-8 pl-8 text-sm"
            />
          </div>
        </div>
        {!hasAny ? (
          <div className="px-3 py-2 text-sm text-muted-foreground">还没有可用的代发组织</div>
        ) : q ? (
          matched.length === 0 ? (
            <div className="px-3 py-2 text-sm text-muted-foreground">没有匹配项</div>
          ) : (
            matched.map(leaf)
          )
        ) : (
          <>
            {untownshipped.map(leaf)}
            {untownshipped.length > 0 && namedTownships.length > 0 && <DropdownMenuSeparator />}
            {namedTownships.map((t) => (
              <DropdownMenuSub key={t}>
                <DropdownMenuSubTrigger>{t}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-[min(24rem,60vh)] overflow-y-auto">
                  {(byTownship.get(t) ?? []).map(leaf)}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ))}
            <DropdownMenuLabel className="pt-1 text-[11px] font-normal text-muted-foreground">
              <span className="inline-flex items-center gap-1"><AlertTriangleIcon className="size-3" /> 档案缺收款账号</span>
            </DropdownMenuLabel>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
