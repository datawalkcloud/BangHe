/**
 * 可搜索的下拉：`Choose` 只能整屏翻找，候选一多（如「开户银行」维护到几十上百家）就选不动。
 * 这一颗走官方 Combobox（Base UI）——带输入过滤，但**只能选已有项、不能现场造值**：
 * 候选来自字典（如「基础档案 › 开户银行」），错别字/行外值要收在字典维护页，不放进业务表单。
 * （与 `CreatableChoose` 的唯一区别就是少了「新建「X」」那一条，其余受控口径一致。）
 *
 * 沿用 `CreatableChoose` 里两处必须显式接管的地方，否则就是现场事故：
 *  - `open`/`inputValue` 受控：展开时清空输入框，免得旧值串进新输入。
 *  - 值以空串表示「未选」：`onChange` 收到 null（清空）时回传 ""，调用方按各自哨兵处理。
 */
import { useState } from "react";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { cn } from "cn";

export function FilterChoose({
  value,
  onChange,
  options,
  placeholder,
  emptyText = "没有匹配项",
  className,
  disabled,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  /** 候选（已去重、已排好序）；输入仅作过滤，命中不到的值不落库 */
  options: readonly string[];
  placeholder?: string;
  emptyText?: string;
  className?: string;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  return (
    <Combobox
      value={value}
      onValueChange={(v) => onChange(v ?? "")}
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        // 展开时清零：不清的话第二次开框留着旧值，接着打字会打成串
        if (o) setQuery("");
      }}
      inputValue={open ? query : value}
      onInputValueChange={setQuery}
      items={options}
      disabled={disabled}
    >
      <ComboboxInput
        className={cn("text-sm", className)}
        placeholder={placeholder}
        showTrigger
        showClear
        disabled={disabled}
        aria-label={ariaLabel}
      />
      <ComboboxContent>
        <ComboboxList>
          {(item: string) => (
            <ComboboxItem key={item} value={item}>
              {item}
            </ComboboxItem>
          )}
        </ComboboxList>
        <ComboboxEmpty>{emptyText}</ComboboxEmpty>
      </ComboboxContent>
    </Combobox>
  );
}
