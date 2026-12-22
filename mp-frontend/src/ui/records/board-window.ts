import { defaultRangeExtractor, observeElementRect, useVirtualizer } from '@tanstack/react-virtual'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BoardColumn } from './RecordBoard'
import type { BoardSlots } from './SortableRecords'

export function useBoardWindow<T>(
  column: BoardColumn<T>, records: readonly T[], rowId: (record: T) => string, slots: BoardSlots, dragged?: T,
) {
  const viewport = useRef<HTMLDivElement>(null)
  const [focus, setFocus] = useState<string>()
  const source = useMemo(() => dragged === undefined ? -1 : records.indexOf(dragged), [records, dragged])
  const pinned = useMemo(() => source >= 0 || focus === undefined ? source : records.findIndex(row => rowId(row) === focus),
    [source, focus, records, rowId])
  const cards = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    useAnimationFrameWithResizeObserver: true,
    count: records.length, getScrollElement: () => viewport.current,
    getItemKey: useCallback((index: number) => rowId(records[index]), [records, rowId]),
    // Reserve the same whole-pixel height in flow and in the virtual range.
    // Otherwise fractional lines accumulate above the first visible card.
    measureElement: (element, entry) => Math.ceil(entry?.borderBoxSize[0]?.blockSize ?? element.getBoundingClientRect().height),
    // Keep the bottom in view as late cover measurements replace estimates.
    anchorTo: 'end',
    // The first gap scrolls away so cards pass directly under the header.
    estimateSize: () => 100, paddingStart: 8, gap: 8, overscan: 3,
    rangeExtractor: range => {
      const indices = defaultRangeExtractor(range)
      if (pinned >= 0 && !indices.includes(pinned)) return [...indices, pinned].sort((a, b) => a - b)
      return indices
    },
    // Seed the first few cards before layout and retain the last real viewport
    // when a tab or its parent is temporarily hidden.
    initialRect: { width: 0, height: 1 },
    observeElementRect: (instance, notify) => observeElementRect(instance, rect => {
      if (!rect.height) return
      // Keep the final card visible when the header expands at the end of a column.
      const element = instance.scrollElement
      const previous = instance.scrollRect?.height
      if (element && previous && previous > rect.height && element.scrollTop > 0 &&
        element.scrollTop + previous >= element.scrollHeight - 1) element.scrollTop = element.scrollHeight
      notify(rect)
    }),
  })

  const visible = cards.getVirtualItems()
  const nearEnd = (cards.range?.endIndex ?? -1) + 1 + cards.options.overscan >= records.length
  // A wide board can start with very short pages. Track horizontal
  // visibility before reaching the edge so keyboard steps can continue
  // immediately without waiting for another intersection notification.
  const [inView, show] = useState(false)
  const paged = !!column.onEndReached || (column.total ?? 0) > column.records.length
  useEffect(() => {
    if (!paged || !viewport.current) return
    const observer = new IntersectionObserver(([entry]) => show(entry.isIntersecting))
    observer.observe(viewport.current)
    return () => observer.disconnect()
  }, [paged])
  const requested = useRef<number>(undefined)
  useEffect(() => {
    if (!column.onEndReached) {
      requested.current = undefined
      return
    }
    if (!nearEnd || !inView || requested.current === column.records.length) return
    requested.current = column.records.length
    column.onEndReached()
  }, [column.onEndReached, column.records.length, inView, nearEnd])

  // The virtualizer compensates for size changes. A refreshed order also
  // needs a key because moving a record above the fold can leave the count unchanged.
  const anchor = useRef<{ key: string; index: number; offset: number }>(undefined)
  const remember = useCallback(() => {
    const top = viewport.current?.scrollTop ?? 0
    let item = top && dragged === undefined ? cards.getVirtualItemForOffset(top) : undefined
    if (item && item.end <= top) item = cards.measurementsCache[item.index + 1]
    anchor.current = item && { key: String(item.key), index: item.index, offset: top - item.start }
  }, [cards, dragged])
  useLayoutEffect(() => {
    const saved = anchor.current
    if (saved && dragged === undefined && cards.measurementsCache[saved.index]?.key !== saved.key) {
      const index = records.findIndex(row => rowId(row) === saved.key)
      if (index >= 0) cards.scrollToOffset(cards.measurementsCache[index].start + saved.offset)
    }
    remember()
  }, [cards, dragged, records, rowId, remember])

  useLayoutEffect(() => {
    slots.set(column.id, clientY => {
      const element = viewport.current!
      const y = element.scrollTop + Math.max(0, Math.min(element.clientHeight, clientY - element.getBoundingClientRect().top))
      const item = cards.getVirtualItemForOffset(y)
      if (!item) return 0
      const index = item.index + Number(y >= item.start + item.size / 2)
      // The preview contains the dragged card. The move contract excludes it.
      return index - Number(source >= 0 && source < index)
    })
    return () => { slots.delete(column.id) }
  }, [slots, column.id, cards, source])

  return { viewport, visible, height: cards.getTotalSize(), measure: cards.measureElement, setFocus, remember }
}
