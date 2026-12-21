import { observeElementRect, useVirtualizer, type Range, type Rect, type VirtualItem } from '@tanstack/react-virtual'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { splitWheelAxes } from '../wheel-scroll'

export type TableWindow = {
  /** Absolute indexes, end excluded. Includes the prefetch margin. */
  start: number
  end: number
  firstVisible: number
  columnIds: string[]
}

export type ColumnStyle = { width?: number; pinned?: 'left' | 'right' }
export type ColumnLayout = Record<string, ColumnStyle>

export type TableScroll = { position?: { criteria?: string; page?: number; top: number; left: number } }

export type VirtualTable = {
  scroll?: TableScroll
  height: number
  rowHeight?: number
  /** Minimum automatic width for a virtualized flat column set. */
  columnWidth?: number
  columnLayout?: ColumnLayout
  /** Size columns as if this pane occupied its parent's full width. */
  columnPane?: RefObject<HTMLElement | null>
  /** A server page starts at offset. The full row count owns the scroll extent. */
  offset?: number
  total?: number
  /** Virtualize only the current page, keeping absolute row coordinates for accessibility. */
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

// Distribute whole pixels in visual order. A fully sized layout puts all
// spare space in its last field without changing the saved width.
function columnGeometry(columns: Entry[], layout: ColumnLayout, width: number | undefined,
  viewportWidth: number, layoutWidth: number, startInset: number) {
  if (!width) return
  const styles: (CSSProperties & { width: number })[] = []
  const pinned: number[] = []
  let left = startInset
  let right = 0
  const available = layoutWidth - startInset
  let free = available
  let automatic = 0
  for (const column of columns) {
    const manual = layout[column.id]?.width
    if (manual === undefined) automatic++
    else free -= manual
  }
  const share = automatic ? Math.max(width, Math.floor(free / automatic)) : 0
  let remainder = Math.max(0, free - share * automatic)
  let total = 0
  for (const [index, column] of columns.entries()) {
    const item = layout[column.id]
    let size = item?.width ?? share
    if (item?.width === undefined && remainder > 0) {
      const extra = Math.min(1, remainder)
      size += extra
      remainder -= extra
    } else if (!automatic && index === columns.length - 1) size += remainder
    total += size
    styles.push({ width: size })
    if (item?.pinned) {
      pinned.push(index)
      if (item.pinned === 'left') left += size
      else right += size
    }
  }
  // Keep the middle columns reachable on narrow screens. Release both
  // edges temporarily instead of covering the entire scrollable area.
  if (left + right + 40 > viewportWidth) pinned.length = 0
  left = startInset
  for (const index of pinned) {
    const side = layout[columns[index].id].pinned!
    const size = styles[index].width
    if (side === 'right') right -= size
    styles[index] = { width: size, position: 'sticky', zIndex: 1, [side]: side === 'left' ? left : right }
    if (side === 'left') left += size
  }
  return { styles, pinned, total, overflow: total - available, signature: styles.map(item => item.width).join(',') }
}

export function useTableScroll(viewport: RefObject<HTMLDivElement | null>, populated: boolean, memory?: TableScroll, criteria?: string, pageOffset?: number) {
  // The subscription starts with no rows. Restore only after it has enough
  // geometry to scroll, and only for the same query and page.
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element || !memory || !populated) return
    const saved = memory.position
    if (saved && saved.criteria === criteria && saved.page === pageOffset) {
      element.scrollTop = saved.top
      element.scrollLeft = saved.left
    }
    const remember = () => {
      memory.position = { criteria, page: pageOffset, top: element.scrollTop, left: element.scrollLeft }
    }
    remember()
    element.addEventListener('scroll', remember)
    return () => element.removeEventListener('scroll', remember)
  }, [viewport, memory, populated, criteria, pageOffset])
}

export function useTableWindow(
  options: VirtualTable | undefined, rows: Entry[], columns: Entry[], flat: boolean, startInset = 0,
) {
  const viewport = useRef<HTMLDivElement>(null)
  const [{ viewportWidth, layoutWidth }, setWidths] = useState({ viewportWidth: 0, layoutWidth: 0 })
  const mount = useCallback((element: HTMLDivElement | null) => {
    viewport.current = element
    if (!element) return
    const release = splitWheelAxes(element)
    return () => {
      release?.()
      viewport.current = null
    }
  }, [])
  const width = flat ? options?.columnWidth : undefined
  const columnPane = options?.columnPane
  const reportWidth = useRef<((rect: Rect) => void) | undefined>(undefined)
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element || !width) return
    const pane = columnPane?.current
    const host = pane?.parentElement
    function measure(visible: number) {
      // Only the scroll area follows a side panel. Restore the space it
      // occupies for column sizing, preserving the table's own insets.
      const reserved = host && pane ? host.getBoundingClientRect().width - pane.getBoundingClientRect().width : 0
      const layoutWidth = visible + Math.max(0, reserved)
      setWidths(previous => previous.viewportWidth === visible && previous.layoutWidth === layoutWidth
        ? previous : { viewportWidth: visible, layoutWidth })
    }
    measure(element.clientWidth)
    // A percentage-sized dialog can be a fraction of a CSS pixel wider
    // than clientWidth. Give that remainder to an automatic column.
    const observer = new ResizeObserver(entries => {
      const viewport = entries.find(entry => entry.target === element)
      measure(viewport?.contentRect.width ?? element.getBoundingClientRect().width)
    })
    observer.observe(element)
    if (host) observer.observe(host)
    return () => observer.disconnect()
  }, [width, columnPane])
  const pageOffset = options?.pageOnly ? options.offset : undefined
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0
  }, [options?.criteria, pageOffset])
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
  const layout = options?.columnLayout
  const geometry = useMemo(() => columnGeometry(columns, layout ?? {}, width, viewportWidth, layoutWidth, startInset),
    [columns, layout, width, viewportWidth, layoutWidth, startInset])
  const signature = geometry?.signature
  const height = options?.rowHeight ?? 41
  const rowFocus = focus?.row ? rows.findIndex(row => row.id === focus.row) : -1
  const columnFocus = focus ? columns.findIndex(column => column.id === focus.column) : -1
  // Both axes observe the same scroll event. Batch them into a single frame
  // and keep the last direction at rest so stopping never requests a new page.
  const directions = useRef<{ x: Direction; y: Direction }>({ x: null, y: null })
  const vertical = useVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    enabled: !!options, getScrollElement: () => viewport.current, count: total,
    estimateSize: () => height, overscan: options?.pageOnly && columnPane ? 5 : 3, scrollMargin: margin,
    useFlushSync: false,
    onChange: axis => { if (axis.scrollDirection) directions.current.y = axis.scrollDirection },
    rangeExtractor: range => indexes(range, directions.current.y, rowFocus < 0 ? -1 : offset + rowFocus),
  })
  const horizontal = useVirtualizer<HTMLDivElement, HTMLTableCellElement>({
    enabled: !!width, getScrollElement: () => viewport.current, count: columns.length,
    // The card temporarily covers part of the list. Keep that strip in the
    // mounted and subscribed window, including while the dock is animating.
    // Actual scrolling and sticky edges still use the narrower viewport.
    observeElementRect: columnPane ? (_, notify) => {
      reportWidth.current = notify
      notify({ width: layoutWidth, height: 0 })
      return () => { reportWidth.current = undefined }
    } : observeElementRect,
    horizontal: true, scrollMargin: startInset, estimateSize: i => geometry?.styles[i]?.width ?? 0, overscan: columnPane ? 2 : 1,
    useFlushSync: false,
    onChange: axis => { if (axis.scrollDirection) directions.current.x = axis.scrollDirection },
    rangeExtractor: range => {
      const visible = indexes(range, directions.current.x, columnFocus)
      if (!geometry?.pinned.length) return visible
      return [...new Set([...visible, ...geometry.pinned])].sort((a, b) => a - b)
    },
  })
  useLayoutEffect(() => {
    reportWidth.current?.({ width: layoutWidth, height: 0 })
  }, [layoutWidth])

  const dimensions = useRef({ width, height, signature })
  useLayoutEffect(() => {
    if (dimensions.current.width !== width || dimensions.current.signature !== signature) horizontal.measure()
    if (dimensions.current.height !== height) vertical.measure()
    dimensions.current = { width, height, signature }
  }, [width, height, signature, horizontal, vertical])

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
    // Keep the table's scroll extent stable even when the virtualizer is
    // between measurements during a change of search criteria.
    totalWidth: geometry?.total,
    overflow: geometry?.overflow ?? 0,
    styles: geometry?.styles,
    measure: vertical.measureElement,
    rows: options ? tracks(rowItems, vertical.getTotalSize(), margin) : undefined,
    columns: width ? tracks(columnItems, horizontal.getTotalSize(), startInset) : undefined,
  }
}
