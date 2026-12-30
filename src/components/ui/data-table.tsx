/**
 * 列表表格——shadcn DataTable（v9）+ shadcn UI 视觉。
 *
 * 引擎走 @tanstack/react-table v9 的 useTable + tableFeatures，结构与
 * https://ui.shadcn.com/docs/components/base/data-table 文档一致：
 *  - features 在模块作用域里一次装配（rowSortingFeature + sortedRowModel、
 *    rowPaginationFeature + paginatedRowModel、rowSelectionFeature），三者
 *    必须配对出现在同一处；放进组件体会整棵行模型缓存作废；
 *  - 字符串列排序注册 sortFns: { text: sortFn_text, alphanumeric:
 *    sortFn_alphanumeric }，列定义里走 sortFn: "text"/"alphanumeric" 字符串键；
 *    数字列保留 inline numeric comparator（features 内置的 numeric fn 不暴露
 *    sortFn_basic，inline 写法与 05 §6.1「数字比大小」一一对应）；
 *  - 渲染走 <table.FlexRender header={..} /> 与 <table.FlexRender cell={..} />，
 *    这是 v9 把 flexRender 收回到 table 实例后的写法（import 已不再需要
 *    flexRender）；
 *  - 表头排序按钮用原生 <button> + lucide 图标（不用 Button，见表头处注释），
 *    ArrowUpDown/ArrowUp/ArrowDown 与文档示例一致。
 *
 * 项目层保留的不变量（磅房现场真在用，不是审美取舍）：
 *  - 表头 sticky + 不透明底色，半透明底会让正文透上来糊掉列名；
 *  - Column.pinRight 的冻结列（磅单中心末列「操作」）同样必须不透明，且底色要跟着
 *    行走（常态 / hover / 手录淡黄三档），接线在 App.css 的 .dt-pin-right，见那里的注释；
 *  - 排序只在「降序 ↔ 升序」之间翻，不出现「取消排序」，且首点即降序
 *    （useTable 上 sortDescFirst + enableSortingRemoval:false）；
 *  - 空值恒排最后（sortUndefined:"last"）；
 *  - 「全选」是全量筛选结果而不是当前页（toggleAllRowsSelected 走
 *    pre-grouped 行模型）；
 *  - 沿用 Column<T> 契约（key/header/cell/sortValue/align/footer/title/...），
 *    调用方一行 import 不动；为不破坏 Parties 等调用方，列定义中实际行类型
 *    由 Row<typeof features, T> 推断，不暴露给业务。
 */
"use client"

import * as React from "react"
import {
  createPaginatedRowModel,
  createSortedRowModel,
  rowPaginationFeature,
  rowSelectionFeature,
  rowSortingFeature,
  sortFn_alphanumeric,
  sortFn_text,
  tableFeatures,
  useTable,
  type ColumnDef,
  type PaginationState,
  type RowData,
  type RowSelectionState,
  type SortingState,
  type Updater,
} from "@tanstack/react-table"
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from "lucide-react"
import { cn } from "cn"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
} from "@/components/ui/pagination"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"

export interface Column<T> {
  key: string
  header: React.ReactNode
  cell: (row: T, index: number) => React.ReactNode
  align?: "left" | "right" | "center"
  /** 提供排序取值；不给则表头不可排序 */
  sortValue?: (row: T) => number | string | null | undefined
  className?: string
  headClassName?: string
  /** 列口径说明，挂到表头的原生 title（“历史平均皮重”这类跨口径列必须写清分母） */
  title?: string
  /** 合计行内容，跨全表分页数据计算 */
  footer?: (rows: T[]) => React.ReactNode
  /**
   * 横向滚动时钉在右缘不跟着走（磅单中心末列「操作」，05 §3）。
   * 这里只负责"钉住自己"，不负责排序——调用方仍要把它排在 columns 末尾，
   * 否则钉住的会是夹在中间的某一列。
   */
  pinRight?: boolean
}

/**
 * 行模型必须在模块作用域一次性装配好：放进组件体内每次渲染都会重建 features，
 * 连带把整棵行模型的缓存作废。sortedRowModel 一定要跟 rowSortingFeature 一起给。
 * sortFns 注册到 features 是 v9 的官方方式——列定义里写 sortFn: "text" 即可引用。
 */
const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  rowPaginationFeature,
  paginatedRowModel: createPaginatedRowModel(),
  rowSelectionFeature,
  sortFns: {
    text: sortFn_text,
    alphanumeric: sortFn_alphanumeric,
  },
})

type ColDef<T extends RowData> = ColumnDef<typeof features, T>

const SELECT_KEY = "__select"
const PAGE_SIZES = [50, 100, 200] as const
/** data 为空时别每次都现造一个 []：TanStack 把引用变化当数据变更，会整棵行模型重算 */
const EMPTY_ROWS: never[] = []

/**
 * 决定某列走 sortFn_text 还是 inline numeric：从第一行非空值看 sortValue 的返回类型。
 * 全空时落到 text（拼音/中文 locale 排序是无害的默认值）。结果会进
 * columnDefs 的依赖，所以 rows 一变会重新判定——只是 O(n) 扫一次，开销可忽略。
 */
function sortKind<T extends RowData>(
  rows: T[],
  get: (row: T) => number | string | null | undefined,
): "numeric" | "text" {
  for (const r of rows) {
    const v = get(r)
    if (v == null) continue
    return typeof v === "number" ? "numeric" : "text"
  }
  return "text"
}

/**
 * 页码窗口：页数不多就全画，多了只画首尾与当前页附近，缺口用省略号。
 * 不能用 -1 当页号，所以这里约定 -1 只表示省略号。
 */
function pageWindow(current: number, count: number): number[] {
  if (count <= 7) return Array.from({ length: count }, (_, i) => i)
  const wanted = [0, count - 1, current - 1, current, current + 1].filter(
    (p) => p >= 0 && p < count,
  )
  const sorted = Array.from(new Set(wanted)).sort((a, b) => a - b)
  const out: number[] = []
  let prev = -1
  for (const p of sorted) {
    if (prev !== -1 && p - prev > 1) out.push(-1)
    out.push(p)
    prev = p
  }
  return out
}

export function DataTable<T extends RowData>({
  columns,
  rows,
  rowKey,
  loading = false,
  rowHref,
  toolbar,
  defaultPageSize = 50,
  empty,
  dense = false,
  rowClassName,
  selected,
  onSelectedChange,
  isRowSelectable,
  hidePager = false,
  selectAllLabel = "全选筛选结果",
}: {
  columns: Column<T>[]
  rows: T[]
  rowKey: (row: T, index: number) => string | number
  loading?: boolean
  /** 给出后 Ctrl+点击 可在新窗口打开同一张单（对账时并排看两张单是真实需求） */
  rowHref?: (row: T) => string
  toolbar?: React.ReactNode
  defaultPageSize?: number
  empty?: React.ReactNode
  dense?: boolean
  rowClassName?: (row: T) => string | undefined
  /** 勾选列：两者一起给才启用（05 §3 磅单列表「批量打印」需要）；rowKey 必须是稳定单号 */
  selected?: Set<string>
  onSelectedChange?: (next: Set<string>) => void
  /** 可选：逐行决定可不可勾（不可勾的行复选框置灰，表头全选也会跳过它们） */
  isRowSelectable?: (row: T) => boolean
  /** 服务端分页时隐藏内置分页条（调用方自管页码），表内只展示传入的这一页 */
  hidePager?: boolean
  /** 表头全选复选框的无障碍名称；服务端分页时改「全选本页」 */
  selectAllLabel?: string
}) {
  const selectable = selected != null && onSelectedChange != null

  const [sorting, setSorting] = React.useState<SortingState>([])
  const [pagination, setPagination] = React.useState<PaginationState>({
    pageIndex: 0,
    pageSize: defaultPageSize,
  })

  /**
   * 勾选状态的真值留在调用方（批量打印要跨页攒着），这里只做 Set ⇄ 表格 state 的翻译。
   * 反过来如果不给 state.rowSelection，表格就变成自持状态，外部清空勾选会失效。
   */
  const rowSelection = React.useMemo<RowSelectionState>(() => {
    const next: RowSelectionState = {}
    selected?.forEach((k) => {
      next[k] = true
    })
    return next
  }, [selected])

  const handleSortingChange = React.useCallback((updater: Updater<SortingState>) => {
    setSorting((prev) => (typeof updater === "function" ? updater(prev) : updater))
    // 换了排序口径就回第一页：停在旧页码上，降序第一名不在视野里
    setPagination((p) => (p.pageIndex === 0 ? p : { ...p, pageIndex: 0 }))
  }, [])

  const handlePaginationChange = React.useCallback((updater: Updater<PaginationState>) => {
    setPagination((prev) => {
      const next = typeof updater === "function" ? updater(prev) : updater
      // 改每页条数必须回第一页，否则会停在一个新页数下并不存在的页码上
      return next.pageSize === prev.pageSize ? next : { ...next, pageIndex: 0 }
    })
  }, [])

  const handleRowSelectionChange = React.useCallback(
    (updater: Updater<RowSelectionState>) => {
      if (!onSelectedChange) return
      const next = typeof updater === "function" ? updater(rowSelection) : updater
      onSelectedChange(new Set(Object.keys(next).filter((k) => next[k])))
    },
    [onSelectedChange, rowSelection],
  )

  const columnDefs = React.useMemo<ColDef<T>[]>(() => {
    const defs: ColDef<T>[] = []

    if (selectable) {
      defs.push({
        id: SELECT_KEY,
        enableSorting: false,
        header: ({ table }) => (
          <Checkbox
            aria-label={selectAllLabel}
            checked={table.getIsAllRowsSelected()}
            onCheckedChange={(v) => table.toggleAllRowsSelected(v === true)}
          />
        ),
        cell: ({ row }) => {
          // 禁用判定直接问调用方，不绕表格内部的 getCanSelect——语义一致且不依赖 table-core 的行勾选特性
          const rowDisabled = isRowSelectable ? !isRowSelectable(row.original) : false
          return (
            <Checkbox
              aria-label={`选择 ${row.id}`}
              aria-disabled={rowDisabled || undefined}
              disabled={rowDisabled}
              checked={row.getIsSelected()}
              onCheckedChange={(v) => row.toggleSelected(v === true)}
              className={cn(rowDisabled && "opacity-30")}
            />
          )
        },
      })
    }

    for (const c of columns) {
      const get = c.sortValue
      if (!get) {
        defs.push({
          id: c.key,
          header: () => c.header,
          cell: (ctx) => c.cell(ctx.row.original, ctx.row.index),
          enableSorting: false,
        })
        continue
      }
      const accessorFn = (row: T) => get(row)
      const kind = sortKind(rows, get)
      /**
       * 文本列走 features 注册的 sortFn_text（v9 内置、locale-aware，
       * 对中文 CJK 友好）；数字列保留 inline 数比较，与 05 §6.1「数字比大小」
       * 一致。sortUndefined:"last" 让 null/undefined 始终排最后，
       * 与列是否提供 sortValue 无关。
       */
      defs.push({
        id: c.key,
        header: () => c.header,
        cell: (ctx) => c.cell(ctx.row.original, ctx.row.index),
        accessorFn,
        sortUndefined: "last",
        ...(kind === "numeric"
          ? { sortFn: (a, b) => Number(get(a.original)) - Number(get(b.original)) }
          : { sortFn: "text" }),
      })
    }
    return defs
  }, [columns, selectable, rows])

  /**
   * 列号 → 原始列配置：表头/单元格的类名、title、合计都从这里取，避免再给 meta 定一套类型。
   * 勾选列没有对应的调用方列，这里补一条同名登记，宽度和「合计」占位才不用另开分支。
   */
  const byKey = React.useMemo(() => {
    const m = new Map<string, Column<T>>()
    if (selectable) {
      m.set(SELECT_KEY, {
        key: SELECT_KEY,
        header: null,
        cell: () => null,
        className: "w-9",
        headClassName: "w-9",
      })
    }
    for (const c of columns) m.set(c.key, c)
    return m
  }, [columns, selectable])

  /** 列清单只用来画骨架行与合计行，顺序必须和 columnDefs 一致 */
  const allKeys = React.useMemo(
    () => (selectable ? [SELECT_KEY, ...columns.map((c) => c.key)] : columns.map((c) => c.key)),
    [columns, selectable],
  )

  const data: T[] = rows.length > 0 ? rows : EMPTY_ROWS

  const table = useTable({
    features,
    columns: columnDefs,
    data,
    getRowId: (row, index) => String(rowKey(row, index)),
    state: { sorting, pagination, rowSelection },
    onSortingChange: handleSortingChange,
    onPaginationChange: handlePaginationChange,
    onRowSelectionChange: handleRowSelectionChange,
    // 首点即降序，且不会翻回「未排序」——保持旧表的排序节奏
    sortDescFirst: true,
    enableSortingRemoval: false,
    // 逐行勾选闸门：不给就是全表可勾（旧调用方行为不变）
    // 逐行勾选闸门：不给就是全表可勾（旧调用方行为不变）。
    // table-core v9 的 Row 泛型带 features 头类型，这里只需要 .original，窄签名 + 断言避开噪声
    ...(isRowSelectable
      ? ({ enableRowSelection: (row: { original: T }) => isRowSelectable(row.original) } as never)
      : {}),
  })

  const total = table.getRowCount()
  const pageCount = Math.max(1, table.getPageCount())
  const pageIndex = Math.min(pagination.pageIndex, pageCount - 1)
  /** 合计行取全量（排序后、分页前）的行；只按当前页算合计是最常见的那种错 */
  const allRows = table.getPrePaginatedRowModel().rows.map((r) => r.original)
  const showFooter =
    !loading && total > 0 && (selectable || columns.some((c) => c.footer))

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">{toolbar}</div>

      {/* 滚动口必须是 Table 自带的那一层 container（见 ui/table.tsx 的 containerClassName）：
          在它外层限高会让表头跟着整块滚走，几十列的台账滚下去就找不到列名了 */}
      {/* overflow-hidden 不能省：表头/合计行的不透明底色会涂到方角外面，靠外层裁切才贴住圆角 */}
      {/* 去线留白：外框的线由 --hairline 说话，白底由这一层自己扛（台账不包页面级 Card，壳就是卡）。 */}
      <div className="min-w-0 overflow-hidden rounded-2xl border bg-card">
        <Table
          containerClassName="max-h-[70vh] overflow-auto"
          className={cn(dense && "text-[13px]")}
        >
          {/* 表头必须用不透明底色：sticky 时半透明的 bg-muted/60 会让下面两行正文透上来，
              列名与字形压在一起，完全没法读（backdrop-blur 也拦不住）。
              z-10 是这套层级的顶：横向钉住的正文列（z-1）与纵向钉住的合计行（z-[6]）
              同时滚到位时，交叉那一格露出来的必须是列名。 */}
          <TableHeader className="sticky top-0 z-10 bg-muted [&_th]:bg-muted">
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id} className="hover:bg-transparent">
                {group.headers.map((header) => {
                  const col = byKey.get(header.column.id)
                  const sorted = header.column.getIsSorted()
                  const content = header.isPlaceholder ? null : (
                    <table.FlexRender header={header} />
                  )
                  return (
                    <TableHead
                      key={header.id}
                      title={col?.title}
                      className={cn(
                        "h-9 whitespace-nowrap font-medium",
                        col?.align === "right" && "text-right",
                        col?.align === "center" && "text-center",
                        col?.title &&
                          "underline decoration-dotted decoration-muted-foreground/60 underline-offset-4",
                        col?.pinRight && "dt-pin-right",
                        col?.headClassName,
                      )}
                    >
                      {header.column.getCanSort() ? (
                        /* 不用 Button：App.css 层外规则给所有 [data-slot=button] 钉了投影，
                           表头排序列会显示成一颗颗凸起的按钮，且层内 utility 盖不掉 */
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className={cn(
                            "-mx-1.5 inline-flex h-7 cursor-pointer items-center gap-1 rounded-sm px-1.5 font-medium text-inherit hover:text-foreground",
                            col?.align === "right" && "flex-row-reverse",
                            sorted && "text-foreground",
                          )}
                        >
                          {content}
                          {sorted === "asc" ? (
                            <ArrowUpIcon className="size-3.5" />
                          ) : sorted === "desc" ? (
                            <ArrowDownIcon className="size-3.5" />
                          ) : (
                            <ArrowUpDownIcon className="size-3.5 opacity-40" />
                          )}
                        </button>
                      ) : (
                        content
                      )}
                    </TableHead>
                  )
                })}
              </TableRow>
            ))}
          </TableHeader>

          <TableBody>
            {loading
              ? Array.from({ length: 6 }, (_, i) => (
                  <TableRow key={`sk-${i}`}>
                    {allKeys.map((k) => {
                      const col = byKey.get(k)
                      return (
                        <TableCell key={k} className={cn(col?.pinRight && "dt-pin-right")}>
                          <Skeleton className="h-4 w-full" />
                        </TableCell>
                      )
                    })}
                  </TableRow>
                ))
              : table.getRowModel().rows.map((row) => (
                  <TableRow
                    key={row.id}
                    onClick={(e) => {
                      if ((e.ctrlKey || e.metaKey) && rowHref) {
                        window.open(
                          `${window.location.pathname}${window.location.search}#${rowHref(row.original)}`,
                          "_blank",
                        )
                      }
                    }}
                    className={cn(rowClassName?.(row.original))}
                  >
                    {row.getAllCells().map((cell) => {
                      const col = byKey.get(cell.column.id)
                      return (
                        <TableCell
                          key={cell.id}
                          className={cn(
                            dense ? "py-1.5" : "py-2",
                            "whitespace-nowrap",
                            col?.align === "right" && "text-right tnum",
                            col?.align === "center" && "text-center",
                            col?.pinRight && "dt-pin-right",
                            col?.className,
                          )}
                        >
                          <table.FlexRender cell={cell} />
                        </TableCell>
                      )
                    })}
                  </TableRow>
                ))}
          </TableBody>

          {/* 合计行也是 sticky，z-[6] 是刻意卡在表头（z-10）与正文冻结列（z-1）之间的：
              横向滚到冻结列、纵向又滚到合计行时，交叠处该露谁必须有唯一答案——
              合计行盖正文、表头盖一切。不给这个 z-index，正文那一格的 z-1 会反过来糊住合计行。
              dt-footer 把底色换成"不透明基色 + 同一档淡色层"（App.css），vendored TableFooter
              自带的 bg-muted/50 是半透明的，滚到底时上一行的正文会整片从合计行身上透出来。 */}
          {showFooter && (
            <TableFooter className="dt-footer sticky bottom-0 z-[6] border-t-2 border-foreground/15">
              <TableRow className="hover:bg-transparent">
                {allKeys.map((key, ci) => {
                  const col = byKey.get(key)
                  const label = col?.footer
                    ? col.footer(allRows)
                    : ci === (selectable ? 1 : 0)
                      ? "合计"
                      : ""
                  return (
                    <TableCell
                      key={key}
                      className={cn(
                        "h-9 whitespace-nowrap font-semibold",
                        col?.align === "right" && "text-right tnum",
                        col?.align === "center" && "text-center",
                        col?.pinRight && "dt-pin-right",
                      )}
                    >
                      {label}
                    </TableCell>
                  )
                })}
              </TableRow>
            </TableFooter>
          )}

          {!loading && total === 0 && (
            <TableBody>
              <TableRow>
                <TableCell colSpan={allKeys.length} className="h-32 text-center">
                  {empty ?? (
                    <span className="text-sm text-muted-foreground">没有符合条件的记录</span>
                  )}
                </TableCell>
              </TableRow>
            </TableBody>
          )}
        </Table>
      </div>

      {!hidePager && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <div className="flex items-center gap-2">
          <span className="tnum">共 {total} 条</span>
          <Select
            value={String(pagination.pageSize)}
            items={PAGE_SIZES.map((s) => ({ value: String(s), label: `${s} 条/页` }))}
            onValueChange={(v) => {
              if (v != null) table.setPageSize(Number(v))
            }}
          >
            <SelectTrigger size="sm" aria-label="每页条数" className="w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start" alignItemWithTrigger={false}>
              {PAGE_SIZES.map((s) => (
                <SelectItem key={s} value={String(s)}>
                  {s} 条/页
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <Pagination className="mx-0 w-auto justify-end">
          <PaginationContent>
            <PaginationItem>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="上一页"
                disabled={!table.getCanPreviousPage()}
                onClick={() => table.previousPage()}
              >
                <ChevronLeftIcon />
              </Button>
            </PaginationItem>
            {pageWindow(pageIndex, pageCount).map((p, i) =>
              p === -1 ? (
                <PaginationItem key={`gap-${i}`}>
                  <PaginationEllipsis />
                </PaginationItem>
              ) : (
                <PaginationItem key={p}>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className={p === pageIndex ? "tnum bg-muted font-medium text-foreground" : "tnum"}
                    aria-label={`第 ${p + 1} 页`}
                    aria-current={p === pageIndex ? "page" : undefined}
                    onClick={() => table.setPageIndex(p)}
                  >
                    {p + 1}
                  </Button>
                </PaginationItem>
              ),
            )}
            <PaginationItem>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="下一页"
                disabled={!table.getCanNextPage()}
                onClick={() => table.nextPage()}
              >
                <ChevronRightIcon />
              </Button>
            </PaginationItem>
          </PaginationContent>
        </Pagination>
        </div>
      )}
    </div>
  )
}

/** 数值单元格统一样式：右对齐 + 等宽（05 §6.1） */
export function NumCell({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return <span className={cn("tnum block text-right", className)}>{children}</span>
}
