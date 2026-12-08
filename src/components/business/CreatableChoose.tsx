/**
 * 可新建的下拉：`Choose` 只能选已有项，这一颗允许现场造值。
 *
 * 走官方 Combobox（Base UI）——带输入过滤，候选里没有的那一条自动变成「新建「X」」，
 * 回车或点它即提交。值仍是字符串，落库口径和原来手打的输入框一模一样，不引入字典表。
 * 用途见「基础档案 → 品种与指标 → 类别」：票面「货物类别」那一格直接印这个值，
 * 所以要把错别字的入口收掉，但又不值得为它建一张 `variety_category` 表。
 *
 * 两个必须显式接管的地方（不接管就是现场事故）：
 *  - `open`/`inputValue` 受控：展开时把框清空。不接管的话框里留着旧值「主粮」，
 *    用户接着打「经济作物」会变成「主粮经济作物」这条脏值。
 *  - `autoHighlight`：默认 false，此时回车不提交高亮项、只收起浮层，新建那一条点不进。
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

export function CreatableChoose({
  value,
  onChange,
  options,
  placeholder,
  className,
  disabled,
  "aria-label": ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  /** 候选（已去重、已排好序）；输入进去的新值由本组件临时插到第一条 */
  options: readonly string[];
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const typed = query.trim();
  const isNew = typed !== "" && !options.includes(typed);
  // 新值排在最后：配合 autoHighlight，打「油」回车选中的是已有项「油料」而不是
  // 手造一条「油」；只有没有任何候选匹配时，列表里就剩这一条，回车即新建。
  const items = isNew ? [...options, typed] : options;

  return (
    <Combobox
      value={value}
      onValueChange={(v) => onChange(v ?? "")}
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        // 提交时 Base UI 会把输入串同步成选中值，不清零的话第二次展开框里是旧值，
        // 用户接着打字就打成「油料油」这种串
        if (o) setQuery("");
      }}
      inputValue={open ? query : value}
      onInputValueChange={setQuery}
      items={items}
      autoHighlight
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
              {item === typed && isNew ? <>新建「{item}」</> : item}
            </ComboboxItem>
          )}
        </ComboboxList>
        <ComboboxEmpty>没有匹配的类别，输入即可新建</ComboboxEmpty>
      </ComboboxContent>
    </Combobox>
  );
}
