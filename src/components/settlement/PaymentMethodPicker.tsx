import { CheckIcon, ChevronDownIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { PaymentMethodDef } from "@/lib/constants";
import { cn } from "cn";

/**
 * 付款方式选择——扁平下拉，只给启用中的直付渠道。
 *
 * 「这户的钱交给谁」不在这里回答（那是 `settlement.payee_choice` 与代发签约的事），
 * 这里只回答「这笔钱走哪个渠道」，所以代收方式与历史分组节点都不进候选。
 * exclude 排除指定 code（同一批里已用掉的渠道）。
 */
export function PaymentMethodPicker({
  rows,
  value,
  onChange,
  disabled,
  invalid,
  exclude,
}: {
  rows: readonly PaymentMethodDef[];
  value: string;
  onChange: (code: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  exclude?: readonly string[];
}) {
  const options = rows.filter(
    (m) => m.kind === "direct" && m.is_active === 1 && !exclude?.includes(m.code),
  );
  // 已选值可能落在候选之外（被 exclude 或已停用），仍按注册表显示中文名，别把 code 甩在界面上
  const shown = value ? rows.find((m) => m.code === value)?.name ?? value : "";

  return (
    <DropdownMenu>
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
        {options.length === 0 ? (
          <div className="px-3 py-2 text-sm text-muted-foreground">没有可选方式</div>
        ) : (
          options.map((m) => (
            <DropdownMenuItem key={m.id} onClick={() => onChange(m.code)}>
              <span className="truncate">{m.name}</span>
              {value === m.code && <CheckIcon className="ml-auto" />}
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
