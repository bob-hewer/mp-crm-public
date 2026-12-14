import { useVirtualizer, type Range, type VirtualItem } from '@tanstack/react-virtual'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { splitWheelAxes } from '../wheel-scroll'

export type TableWindow = {
  /** Absolute indexes, end excluded. Includes the prefetch margin. */
  start: number
  end: number
  firstVisible: number
  columnIds: string[]
}

export type VirtualTable = {
  height: number
  rowHeight?: number
  /** Use uniform widths and virtualize flat column sets. */
  columnWidth?: number
  /** A server page starts at offset. The full row count owns the scroll extent. */
  offset?: number
  total?: number
  /** Byte-limited windows that cannot fill the viewport use explicit paging. */
  pageOnly?: boolean
  /** Criteria changes restart the row window without losing the horizontal position. */
  criteria?: string
  onWindowChange?: (range: TableWindow) => void
}

type Direction = 'forward' | 'backward' | null

export function bufferedRange(range: Range, direction: Direction) {
  const { count, overscan } = range
  return {
    start: Math.max(0, range.startIndex - overscan * (direction === 'backward' ? 2 : 1)),
    end: Math.min(count, range.endIndex + 1 + overscan * (direction === 'forward' ? 2 : 1)),
  }
}

function indexes(range: Range, direction: Direction, focused: number) {
  const { start, end } = bufferedRange(range, direction)
  const result = Array.from({ length: end - start }, (_, i) => start + i)
  // Keep the focused editor mounted without rendering every intervening cell.
  if (focused >= 0 && focused < start) result.unshift(focused)
  if (focused >= end && focused < range.count) result.push(focused)
  return result
}

// Real table rows and cells keep native layout and keyboard navigation. Leave
// space for unmounted regions, including the gap to a pinned, focused cell.
function tracks(items: VirtualItem[], size: number, margin = 0) {
  const slots: (number | { gap: number })[] = []
  let edge = margin
  for (const item of items) {
    if (item.start > edge) slots.push({ gap: item.start - edge })
    slots.push(item.index)
    edge = item.end
  }
  if (margin + size > edge) slots.push({ gap: margin + size - edge })
  return slots
}

type Entry = { id: string }

export function useTableWindow(
  options: VirtualTable | undefined, rows: Entry[], columns: Entry[], flat: boolean,
) {
  const viewport = useRef<HTMLDivElement>(null)
  const mount = useCallback((element: HTMLDivElement | null) => {
    viewport.current = element
    const release = splitWheelAxes(element)
    return () => {
      release?.()
      viewport.current = null
    }
  }, [])
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0
  }, [options?.criteria])
  const [focus, setFocus] = useState<{ row?: string; column: string }>()
  const [margin, setMargin] = useState(0)
  const header = useCallback((element: HTMLTableSectionElement | null) => {
    if (!element) return
    const measure = () => setMargin(element.offsetHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const offset = options?.pageOnly ? 0 : options?.offset ?? 0
  const total = options?.pageOnly ? rows.length : options?.total ?? offset + rows.length
  const width = flat ? options?.columnWidth : undefined
  const height = options?.rowHeight ?? 41
  const rowFocus = focus?.row ? rows.findIndex(row => row.id === focus.row) : -1
  const columnFocus = focus ? columns.findIndex(column => column.id === focus.column) : -1
  // Both axes observe the same scroll event. Batch them into a single frame
  // and keep the last direction at rest so stopping never requests a new page.
  const directions = useRef<{ x: Direction; y: Direction }>({ x: null, y: null })
  const vertical = useVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    enabled: !!options, getScrollElement: () => viewport.current, count: total,
    estimateSize: () => height, overscan: 3, scrollMargin: margin,
    useFlushSync: false,
    onChange: axis => { if (axis.scrollDirection) directions.current.y = axis.scrollDirection },
    rangeExtractor: range => indexes(range, directions.current.y, rowFocus < 0 ? -1 : offset + rowFocus),
  })
  const horizontal = useVirtualizer<HTMLDivElement, HTMLTableCellElement>({
    enabled: !!width, getScrollElement: () => viewport.current, count: columns.length,
    horizontal: true, estimateSize: () => width ?? 0, overscan: 1,
    useFlushSync: false,
    onChange: axis => { if (axis.scrollDirection) directions.current.x = axis.scrollDirection },
    rangeExtractor: range => indexes(range, directions.current.x, columnFocus),
  })

  const dimensions = useRef({ width, height })
  useLayoutEffect(() => {
    if (dimensions.current.width !== width) horizontal.measure()
    if (dimensions.current.height !== height) vertical.measure()
    dimensions.current = { width, height }
  }, [width, height, horizontal, vertical])

  const rowItems = vertical.getVirtualItems().filter(item => item.index >= offset && item.index < offset + rows.length)
  const columnItems = horizontal.getVirtualItems()
  const previous = useRef<TableWindow>(undefined)
  useEffect(() => {
    const range = vertical.range
    if (!options?.onWindowChange || (total && !range) || (width && columns.length && !columnItems.length)) return
    const { start, end } = range
      ? bufferedRange({ ...range, count: total, overscan: vertical.options.overscan }, directions.current.y)
      : { start: 0, end: 0 }
    const columnIds = width ? columnItems.map(item => columns[item.index].id) : columns.map(column => column.id)
    const firstVisible = range?.startIndex ?? 0
    const last = previous.current
    if (last && last.firstVisible === firstVisible && last.start === start && last.end === end && last.columnIds.length === columnIds.length &&
      last.columnIds.every((id, i) => id === columnIds[i])) return
    previous.current = { start, end, firstVisible, columnIds }
    options.onWindowChange(previous.current)
  })

  return {
    mount, viewport, header, setFocus, offset, total, height, width,
    measure: vertical.measureElement,
    rows: options ? tracks(rowItems, vertical.getTotalSize(), margin) : undefined,
    columns: width ? tracks(columnItems, horizontal.getTotalSize()) : undefined,
  }
}
