import * as React from "react"
import dayjs from "dayjs"
import { CalendarIcon, XIcon } from "lucide-react"
import type { DateRange as RdpRange } from "react-day-picker"
import { zhCN } from "react-day-picker/locale"
import { Button, buttonVariants } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { RANGE_PRESETS, resolveRange } from "@/lib/date-range"
import { cn } from "cn"

const FMT = "YYYY-MM-DD"

/** ISO → Date，空串/非法值一律按「未选」处理（本地时区解析，不用 UTC） */
function toDate(iso?: string): Date | undefined {
  const d = iso ? dayjs(iso) : null
  return d?.isValid() ? d.toDate() : undefined
}

export interface DateRangeValue {
  from: string
  to: string
}

export interface DateRangePickerProps {
  /** 闭区间起止，ISO `YYYY-MM-DD`；空串表示该端未选 */
  value: DateRangeValue
  onChange: (from: string, to: string) => void
  placeholder?: string
  className?: string
  disabled?: boolean
  "aria-label"?: string
  /** 面板底部展示常用快捷预设（今天 / 近 7 天…），默认展示 */
  presets?: boolean
  /** 允许清空区间（起止都可为空 = 不限），面板底部出现「清除」，供留痕等可留空筛选用 */
  allowClear?: boolean
  /** 校验不通过：触发器红框，错误文案由调用方挂在字段上 */
  invalid?: boolean
}

/**
 * 区间选择：shadcn Popover + Calendar（range 模式），对外仍是两个 `YYYY-MM-DD` 字符串。
 *
 * 半程选择（只点了起始日）只留在组件内部的 `anchor`，不回写外部 value——
 * 否则筛选条件会被一个还没选完的区间触发刷新。选第二个端点前，鼠标悬停会实时
 * 铺一段预览区间（`displayRange`），让范围内的日期即时带上背景色。
 */
export function DateRangePicker({
  value,
  onChange,
  placeholder = "选择区间",
  className,
  disabled,
  presets = true,
  allowClear = false,
  invalid,
  ...rest
}: DateRangePickerProps) {
  const { from, to } = value
  const [open, setOpen] = React.useState(false)
  // 锚点 = 已点下的起始日；悬停端点跟随鼠标，用来实时铺「范围内」背景。
  // v10 的 DayPicker 不再有内置悬停预览（只有 selected 两端齐全时才会给
  // range_start/middle/end 加修饰符），所以预览区间必须由这里自己喂给 Calendar。
  const [anchor, setAnchor] = React.useState<Date | undefined>(undefined)
  const [hover, setHover] = React.useState<Date | undefined>(undefined)

  function openPanel() {
    setAnchor(undefined)
    setHover(undefined)
    setOpen(true)
  }

  function commit(nextFrom: string, nextTo: string) {
    onChange(nextFrom, nextTo)
    setAnchor(undefined)
    setHover(undefined)
    setOpen(false)
  }

  // 喂给 Calendar 的选中区间：有锚点就按「锚点↔悬停」排序成预览区间（至少含锚点当天），
  // 没锚点时回落到外部已提交的区间，保证重新打开也能看到整段高亮。
  const displayRange: RdpRange | undefined = React.useMemo(() => {
    if (anchor) {
      const a = dayjs(anchor)
      const b = dayjs(hover ?? anchor)
      const [lo, hi] = a.isAfter(b) ? [b, a] : [a, b]
      return { from: lo.toDate(), to: hi.toDate() }
    }
    const f = toDate(from)
    const t = toDate(to)
    if (!f && !t) return undefined
    return { from: f ?? t, to: t ?? f }
  }, [anchor, hover, from, to])

  // 点击走原始日期，不依赖 RDP 的 range 计算——它在 resetOnSelect 下会把
  // 悬停预览当成「完整区间」，第二下反而重开成新起点了。
  function handleDayClick(date: Date) {
    if (!anchor) {
      setAnchor(date)
      setHover(date)
      return
    }
    const a = dayjs(anchor)
    const b = dayjs(date)
    const [lo, hi] = a.isAfter(b) ? [b, a] : [a, b]
    commit(lo.format(FMT), hi.format(FMT))
  }

  const filled = !!(from && to)
  const label = !filled ? placeholder : from === to ? from : `${from} ~ ${to}`

  return (
    <Popover open={open} onOpenChange={(next) => (next ? openPanel() : setOpen(false))}>
      <PopoverTrigger
        disabled={disabled}
        aria-label={rest["aria-label"]}
        aria-invalid={invalid || undefined}
        className={cn(
          buttonVariants({ variant: "outline", size: "sm" }),
          // min-w-0 + overflow-hidden：让触发器像 native input 一样能在网格列内收缩，
          // 否则 min-width:auto 会把日期文字撑破列宽、溢出到相邻表单字段上
          "min-w-0 justify-start gap-2 overflow-hidden text-left font-normal tnum",
          // 未选区间时的占位文案跟输入框共用 --input-placeholder，不用 muted-foreground
          !filled && "text-input-placeholder",
          invalid && "border-destructive ring-1 ring-destructive/40",
          className
        )}
      >
        <CalendarIcon className="size-4 shrink-0 opacity-70" />
        <span className="truncate">{label}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-0">
        <div className="flex">
          {presets && (
            <div className="flex w-24 shrink-0 flex-col gap-1 border-r p-3">
              <span className="mb-0.5 text-xs text-muted-foreground">快捷</span>
              {RANGE_PRESETS.map((preset) => {
                const r = resolveRange(preset.key)
                const active = from === r.from && to === r.to
                return (
                  <Button
                    key={preset.key}
                    type="button"
                    size="xs"
                    variant={active ? "secondary" : "ghost"}
                    className="justify-start"
                    onClick={() => commit(r.from, r.to)}
                  >
                    {preset.label}
                  </Button>
                )
              })}
              {allowClear && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="justify-start text-muted-foreground"
                  onClick={() => commit("", "")}
                >
                  <XIcon className="size-3" />
                  清除
                </Button>
              )}
            </div>
          )}
          <Calendar
            mode="range"
            locale={zhCN}
            // 起止大多跨月，并排展示两个月份面板，省掉一次翻页（窄屏下 Calendar 自身会竖排）
            numberOfMonths={2}
            // 上/下月一次翻两个月，不分页的话左右面板会错位成同一个月的相邻两页
            pagedNavigation
            // 沿用仓库一贯的日历口径：周日打头（zhCN 默认是周一起）
            weekStartsOn={0}
            selected={displayRange}
            defaultMonth={toDate(from) ?? toDate(to)}
            autoFocus
            className="shrink-0"
            // 区间起点确定后，鼠标悬停到哪一天就实时把这段铺上背景（v10 已无内置预览）。
            onDayMouseEnter={(date) => {
              if (anchor) setHover(date)
            }}
            // 真正的起止由这里用原始日期自己算，绕开 v10 range 在 resetOnSelect 下的重开陷阱。
            onDayClick={handleDayClick}
            // 必须挂一个 onSelect 让 selected 受控（RDP 无 onSelect 时会回退到内部 state），
            // 提交逻辑在 onDayClick 里，这里留空。
            onSelect={() => {}}
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}
