/**
 * 筛选 / 搜索表单的「标签内联」字段外壳（与建档表单同一视觉：label 在框内左侧、控件铺满右侧）。
 *
 * 外壳统一画边框、圆角、聚焦环；内部控件（Choose / Input / DateRangePicker）以「无边框」形态传入，
 * 用 `bareControl` 去掉自带的 border/bg/rounded，避免和外壳套两层框。`cn` 是 tailwind-merge，后写者胜。
 */
import type { ReactNode } from "react";
import { cn } from "cn";

/** 内联进外壳的控件需要叠加的「去框」样式：填满剩余宽度、无自身边框与聚焦环。 */
export const bareControl =
  "h-8 min-w-0 flex-1 shrink rounded-none border-0 bg-transparent px-0 text-sm shadow-none " +
  "focus-visible:border-0 focus-visible:ring-0 aria-invalid:border-0";

export function InlineField({
  label,
  required,
  className,
  children,
}: {
  label: ReactNode;
  /** 必填标记：在 label 后补一个红色星号（筛选表单一般不用，供其它场景复用） */
  required?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "filter-field inline-flex min-h-8 items-center gap-2 rounded-4xl border border-input bg-background pl-3 pr-2.5",
        "transition-colors focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
        className,
      )}
    >
      <span className="shrink-0 whitespace-nowrap text-sm font-medium text-muted-foreground">
        {label}
        {required && <span className="ml-0.5 text-destructive">*</span>}
      </span>
      {children}
    </div>
  );
}
