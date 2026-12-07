import type { GridCell, GridRow, ReceiptSection } from "./types";

export type GridPosition = { r: number; c: number };

type PlacedCell = {
  cell: GridCell;
  row: number;
  col: number;
  width: number;
  height: number;
};

/** 用实际表格坐标定位单元格，跳过上方跨行格已经占用的列。 */
export function placeGridCells(rows: GridRow[]) {
  const occupied: Array<Array<PlacedCell | undefined>> = rows.map(() => []);
  let width = 0;
  const placedRows = rows.map((row, r) => {
    let col = 0;
    return row.cells.map((cell) => {
      const span = Math.max(1, cell.colspan ?? 1);
      const height = Math.min(rows.length - r, Math.max(1, cell.rowspan ?? 1));
      while (occupied[r][col]) col++;
      const placed = { cell, row: r, col, width: span, height };
      for (let y = r; y < r + height; y++) {
        for (let x = col; x < col + span; x++) occupied[y][x] = placed;
      }
      col += span;
      width = Math.max(width, col);
      return placed;
    });
  });
  return { rows: placedRows, cells: placedRows.flat(), width: width || 1 };
}

export function gridCellNeighbors(layout: ReturnType<typeof placeGridCells>, current?: PlacedCell) {
  if (!current) return {};
  const end = current.col + current.width;
  const row = layout.rows[current.row];
  return {
    left: row.find((cell) => cell.col + cell.width === current.col && cell.height === current.height),
    right: row.find((cell) => cell.col === end && cell.height === current.height),
    below: layout.rows[current.row + current.height]?.find((cell) =>
      cell.col === current.col && cell.width === current.width,
    ),
  };
}

export function canMoveGridRow(layout: ReturnType<typeof placeGridCells>, row: number, to: number) {
  return to >= 0 && to < layout.rows.length && !layout.cells.some((cell) =>
    cell.height > 1 && cell.row <= Math.max(row, to) && cell.row + cell.height > Math.min(row, to),
  );
}

/** 一列最窄留多少份：再窄就拖到看不见了，但也不许拖成 0（0 会让那列在别行的格线上凭空消失） */
const MIN_COL_WEIGHT = 0.2;

/**
 * 格子**右边缘那条格线**对应的 `dragColWidths` 入参，即这条线左边那一列的下标；
 * 右边已经没有列（那条线是纸边）时返回 undefined = 不给拖拽柄。
 *
 * 单独成一个函数只为一件事：这条线在 `col + width - 1` 与 `col + width` 之间，而 `dragColWidths`
 * 认的是**左边那列**。写成 `col + width` 就是"拖这条线、动的是后面那一列"，合并格（width>1）
 * 还会错得更明显。渲染侧只有这一处入口，自检直接按格子打这条线。
 */
export function colEdgeAtRight(col: number, width: number, cols: number): number | undefined {
  return col + width < cols ? col + width - 1 : undefined;
}

/**
 * 拖动第 `edge` 条格线（第 edge 列与 edge+1 列之间）后的列宽表。
 *
 * `fraction` 是位移占整张表宽的比例，只在**这一对相邻列**之间搬份数、两者之和不变：
 * 表格是 `w-full`，总宽由纸宽定死，动别的列会让上下行的格线跟着歪——那正是用 colgroup 的意义。
 * 两列都封在 `MIN_COL_WEIGHT` 以上，所以怎么拖都不会把一列拖没。
 */
export function dragColWidths(base: number[], edge: number, fraction: number, min = MIN_COL_WEIGHT): number[] {
  const total = base.reduce((a, b) => a + b, 0);
  const pair = (base[edge] ?? 0) + (base[edge + 1] ?? 0);
  if (!(edge >= 0) || edge + 1 >= base.length || !(pair > min * 2)) return base.slice();
  const left = Math.min(Math.max((base[edge] ?? 1) + fraction * total, min), pair - min);
  const next = base.slice();
  next[edge] = Math.round(left * 1000) / 1000;
  next[edge + 1] = Math.round((pair - left) * 1000) / 1000;
  return next;
}

export type GridOperation =
  | "addRow" | "deleteRow" | "moveUp" | "moveDown"
  | "addCell" | "deleteCell" | "mergeRight" | "mergeDown" | "splitAcross" | "splitDown" | "resizeAcross";

function blank(row: number, col: number, width = 1, height = 1): PlacedCell {
  return { cell: { label: "", kind: "text" }, row, col, width, height };
}

export function editGrid(section: ReceiptSection, at: GridPosition, operation: GridOperation, span?: number) {
  const layout = placeGridCells(section.rows ?? []);
  const current = layout.rows[at.r]?.[at.c];
  const { left, right, below } = gridCellNeighbors(layout, current);
  let cells = layout.cells;
  let rowCount = layout.rows.length;
  let heights = section.rowHeights;
  let weights = section.colWidths;
  let selectRow = at.r;
  let selectCol = current?.col ?? 0;

  function replace(remove: PlacedCell[], ...added: PlacedCell[]) {
    cells = [...cells.filter((cell) => !remove.includes(cell)), ...added];
  }

  switch (operation) {
    case "addRow": {
      const insert = Math.min(at.r + (current?.height ?? 1), rowCount);
      cells = cells.map((cell) => {
        if (cell.row >= insert) return { ...cell, row: cell.row + 1 };
        if (cell.row + cell.height > insert) return { ...cell, height: cell.height + 1 };
        return cell;
      });
      const covered = new Set<number>();
      for (const cell of cells.filter((cell) => cell.row < insert && cell.row + cell.height > insert)) {
        for (let col = cell.col; col < cell.col + cell.width; col++) covered.add(col);
      }
      for (let col = 0; col < layout.width;) {
        if (covered.has(col)) {
          col++;
          continue;
        }
        const start = col++;
        while (col < layout.width && !covered.has(col)) col++;
        cells.push(blank(insert, start, col - start));
      }
      if (heights) {
        heights = Array.from({ length: rowCount }, (_, r) => heights?.[r] ?? 0);
        heights.splice(insert, 0, 0);
      }
      rowCount++;
      selectRow = insert;
      selectCol = 0;
      break;
    }
    case "deleteRow": {
      if (rowCount <= 1) return;
      cells = cells.flatMap((cell) => {
        if (cell.row > at.r) return [{ ...cell, row: cell.row - 1 }];
        if (cell.row + cell.height <= at.r) return [cell];
        return cell.height > 1 ? [{ ...cell, height: cell.height - 1 }] : [];
      });
      heights = heights?.filter((_, r) => r !== at.r);
      rowCount--;
      selectRow = Math.min(at.r, rowCount - 1);
      break;
    }
    case "moveUp":
    case "moveDown": {
      const to = at.r + (operation === "moveUp" ? -1 : 1);
      if (!canMoveGridRow(layout, at.r, to)) return;
      cells = cells.map((cell) => {
        if (cell.row === at.r) return { ...cell, row: to };
        return cell.row === to ? { ...cell, row: at.r } : cell;
      });
      if (heights) {
        heights = Array.from({ length: rowCount }, (_, r) => heights?.[r] ?? 0);
        [heights[at.r], heights[to]] = [heights[to], heights[at.r]];
      }
      selectRow = to;
      break;
    }
    case "addCell": {
      if (!current) return;
      const insert = current.col + current.width;
      cells = cells.map((cell) => {
        if (cell === current) return cell;
        if (cell.col >= insert) return { ...cell, col: cell.col + 1 };
        return cell.col + cell.width >= insert ? { ...cell, width: cell.width + 1 } : cell;
      });
      cells.push(blank(current.row, insert, 1, current.height));
      if (weights) {
        weights = Array.from({ length: layout.width }, (_, col) => weights?.[col] ?? 1);
        weights.splice(insert, 0, weights[insert - 1]);
      }
      selectCol = insert;
      break;
    }
    case "deleteCell": {
      const neighbor = right ?? left;
      if (!current || !neighbor) return;
      selectCol = Math.min(current.col, neighbor.col);
      replace([current, neighbor], { ...neighbor, col: selectCol, width: current.width + neighbor.width });
      break;
    }
    case "mergeRight":
      if (!current || !right) return;
      replace([current, right], { ...current, width: current.width + right.width });
      break;
    case "mergeDown":
      if (!current || !below) return;
      replace([current, below], { ...current, height: current.height + below.height });
      break;
    case "resizeAcross": {
      const neighbor = right ?? left;
      if (!current || !neighbor || !span) return;
      const width = Math.max(1, Math.min(current.width + neighbor.width - 1, Math.round(span)));
      if (width === current.width) return;
      const delta = width - current.width;
      selectCol = right ? current.col : current.col - delta;
      replace([current, neighbor],
        { ...current, col: selectCol, width },
        { ...neighbor, col: right ? neighbor.col + delta : neighbor.col, width: neighbor.width - delta });
      break;
    }
    case "splitAcross": {
      if (!current || current.width <= 1) return;
      const leftWidth = Math.ceil(current.width / 2);
      replace([current], { ...current, width: leftWidth },
        blank(current.row, current.col + leftWidth, current.width - leftWidth, current.height));
      break;
    }
    case "splitDown": {
      if (!current || current.height <= 1) return;
      const topHeight = Math.ceil(current.height / 2);
      replace([current], { ...current, height: topHeight },
        blank(current.row + topHeight, current.col, current.width, current.height - topHeight));
      break;
    }
  }

  const placedRows = Array.from({ length: rowCount }, (): PlacedCell[] => []);
  for (const cell of cells) placedRows[cell.row].push(cell);
  let position: GridPosition | undefined;
  const rows = placedRows.map((row, r) => {
    row.sort((a, b) => a.col - b.col);
    if (r === selectRow && row.length > 0) {
      const index = row.findIndex((cell) => cell.col + cell.width > selectCol);
      position = { r, c: index >= 0 ? index : row.length - 1 };
    }
    return { cells: row.map(({ cell, width, height }) => ({
      ...cell,
      colspan: width > 1 ? width : undefined,
      rowspan: height > 1 ? height : undefined,
    })) };
  });
  if (!position) {
    const coveringCell = cells.find((cell) => cell.row < selectRow && cell.row + cell.height > selectRow
      && cell.col <= selectCol && cell.col + cell.width > selectCol);
    if (coveringCell) {
      position = { r: coveringCell.row, c: placedRows[coveringCell.row].indexOf(coveringCell) };
    }
  }
  return { patch: { rows, rowHeights: heights, colWidths: weights }, position };
}
