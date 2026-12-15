import { DragDropProvider, DragOverlay, useDraggable } from '@dnd-kit/react'
import { createContext, useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from 'react'
import { moveVisibleRecord, recordPointer } from '../records/SortableRecords'
import { recordOutline, watchRowDwell, type Branch, type Placement, type RowHover } from '../records/record-outline'

type Row = { id: string; title: string; parentId?: string }
type Hierarchy = {
  maxDepth: number
  canNest: (id: string, parent: string) => boolean
  reparent: (id: string, parent?: string) => boolean
}

export function useTimelineOrder() {
  return useState<readonly string[]>([])
}

type Props<T extends Row> = {
  rows: readonly T[]
  order?: ReturnType<typeof useTimelineOrder>
  hierarchy?: Hierarchy
  groupBy?: (row: T) => string
  children: (rows: T[]) => ReactNode
}

const sensors = [recordPointer]
const rowId = (row: { id: string }) => row.id
const MovingRow = createContext<{ source: string; parent?: string } | undefined>(undefined)

// FullCalendar virtualizes its labels independently of the event canvas.
// Register the entire frozen row once, from its first cell.
export function TimelineHandle({ id }: { id: string }) {
  const { ref } = useDraggable({ id })
  const bind = useCallback((el: HTMLSpanElement | null) => {
    ref(el?.closest('.calendar-timeline-cell')?.parentElement ?? null)
  }, [ref])
  const active = useContext(MovingRow)
  return <span hidden ref={bind} data-drop-slot={active?.source === id || undefined}
    data-drop-placement={active?.parent === id ? 'inside' : undefined} />
}

type Gesture<T> = RowHover<T> & {
  body: Element
  source: Branch<T>
  cells: { width: number; label: string }[]
  pointer?: { x: number; y: number }
  slotTop?: number
  cancelDwell?: () => void
}

export function TimelineRows<T extends Row>({ rows, order, hierarchy, groupBy, children }: Props<T>) {
  const local = useTimelineOrder()
  const [ids, save] = order ?? local
  const sorted = useMemo(() => {
    const positions = new Map(ids.map((id, index) => [id, index]))
    return rows.slice().sort((a, b) => (positions.get(a.id) ?? ids.length) - (positions.get(b.id) ?? ids.length))
  }, [ids, rows])
  const tree = useMemo(() => recordOutline(sorted, rowId, {
    parentId: row => row.parentId, maxDepth: hierarchy?.maxDepth ?? 0,
  }, groupBy), [sorted, hierarchy?.maxDepth, groupBy])
  const drag = useRef<Gesture<T> | undefined>(undefined)
  const [preview, show] = useState<{ source: string; parent?: string; rows: readonly T[]; cells: Gesture<T>['cells'] }>()
  const visible = preview?.rows ?? sorted
  const displayed = useMemo(() => visible.map((row, order) => ({ ...row, order })), [visible])

  function place(gesture: Gesture<T>, slot?: Placement<T>) {
    const { source, slot: last } = gesture
    if (slot?.parent === last?.parent && slot?.index === last?.index && slot?.inside === last?.inside) return
    gesture.slot = slot
    const peers = slot && tree.siblings(slot.parent, source.group)
    const next = slot && peers ? moveVisibleRecord(sorted, source.id, peers.map(rowId), slot.index, rowId) : sorted
    const parentId = slot?.parent?.id
    const changed = slot && parentId !== source.parent?.id
    show({
      source: source.id, cells: gesture.cells, parent: slot?.inside ? parentId : undefined,
      rows: changed ? next.map(row => row.id === source.id ? { ...row, parentId: parentId ?? '' } : row) : next,
    })
  }

  function locate(gesture: Gesture<T>, x: number, y: number) {
    const { body, source } = gesture
    const box = body.getBoundingClientRect()
    const within = x >= box.left && x < box.right && y >= box.top && y < box.bottom
    let next: RowHover<T> = {}
    if (within) {
      // The parent includes Scheduler's one-pixel row divider. Use the same
      // bounds for hit testing, insertion and dwell, including on release.
      const cells = body.querySelectorAll<HTMLElement>('[role=rowheader][data-resource-id]')
      const origin = box.top - body.scrollTop
      const offset = y - origin
      let anchor: Branch<T> | undefined
      let bounds: DOMRect | undefined
      let lastBottom = Infinity
      for (const cell of cells) {
        const rect = cell.parentElement!.getBoundingClientRect()
        lastBottom = rect.bottom
        if (cell.dataset.resourceId === source.id) gesture.slotTop = rect.top - origin
        if (y < rect.top || y >= rect.bottom) continue
        anchor = tree.nodes.get(cell.dataset.resourceId!)
        bounds = rect
      }
      if (anchor && bounds && anchor.group === source.group) {
        next = tree.hoverRow(source, anchor, { top: bounds.top - origin, height: bounds.height }, offset, gesture.slotTop, gesture)
      } else if (!groupBy) {
        // Only the space past the last task accepts a drop at the root.
        next.slot = y >= lastBottom && body.scrollTop + body.clientHeight >= body.scrollHeight - 1
          ? { index: tree.siblings().length - Number(!source.parent) } : gesture.slot
      }
    }
    return next
  }

  function track(gesture: Gesture<T>, x: number, y: number) {
    const { source, slot: previous } = gesture
    const { slot, candidate } = locate(gesture, x, y)
    const target = candidate?.node
    if (previous?.inside && previous.parent === target) return
    place(gesture, !slot?.parent || hierarchy?.canNest(source.id, slot.parent.id) ? slot : undefined)
    if (gesture.candidate === candidate && gesture.slot === previous) return
    gesture.cancelDwell?.()
    gesture.candidate = candidate
    if (!hierarchy || !target) return
    gesture.cancelDwell = watchRowDwell(elapsed => {
      const point = gesture.pointer
      if (drag.current !== gesture || !point || gesture.candidate !== candidate) return
      if (locate(gesture, point.x, point.y).candidate !== candidate) {
        track(gesture, point.x, point.y)
      } else if (elapsed && hierarchy.canNest(source.id, target.id)) {
        place(gesture, tree.inside(source, target))
      }
    })
  }

  // Edge scrolling can move a different row under a stationary pointer.
  // Wait for Scheduler to refresh the virtual window before measuring it.
  const refresh = useEffectEvent(() => {
    const current = drag.current
    if (current?.pointer) track(current, current.pointer.x, current.pointer.y)
  })
  useEffect(() => {
    const gesture = drag.current
    if (!gesture) return
    let frame = 0
    const scroll = () => {
      gesture.cancelDwell?.()
      gesture.candidate = undefined
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(refresh)
    }
    gesture.body.addEventListener('scroll', scroll)
    return () => {
      gesture.cancelDwell?.()
      cancelAnimationFrame(frame)
      gesture.body.removeEventListener('scroll', scroll)
    }
  }, [preview?.source])
  return (
    <DragDropProvider sensors={sensors}
      onBeforeDragStart={event => {
        if (event.operation.activatorEvent?.target instanceof Element &&
          event.operation.activatorEvent.target.closest('.calendar-stage-expander')) event.preventDefault()
      }}
      onDragStart={({ operation }) => {
        const element = operation.source?.element
        const body = element?.closest('.calendar-timeline-body')
        const source = tree.nodes.get(String(operation.source?.id))
        if (!element || !body || !source) return
        const cells = Array.from(element.children, (cell, index) => ({
          width: cell.getBoundingClientRect().width, label: index ? cell.textContent : source.record.title,
        }))
        drag.current = { body, source, cells }
        show({ source: source.id, rows: sorted, cells })
      }}
      onDragMove={({ to }) => {
        if (!drag.current || !to) return
        drag.current.pointer = to
        track(drag.current, to.x, to.y)
      }}
      onDragEnd={({ canceled, nativeEvent }) => {
        const gesture = drag.current
        if (!gesture) return
        if (!canceled && nativeEvent instanceof PointerEvent) track(gesture, nativeEvent.clientX, nativeEvent.clientY)
        gesture.cancelDwell?.()
        drag.current = undefined
        show(undefined)
        const { slot, source, body } = gesture
        if (canceled || !slot || slot.group !== source.group) return
        if (slot.parent !== source.parent && !hierarchy?.reparent(source.id, slot.parent?.id)) return
        save(moveVisibleRecord(sorted, source.id, tree.siblings(slot.parent, source.group).map(rowId), slot.index, rowId).map(rowId))
        if (slot.parent) {
          const id = CSS.escape(slot.parent.id)
          body.querySelector<HTMLElement>(`[data-resource-id="${id}"] .calendar-stage-expander:has([data-expanded=false])`)?.click()
        }
      }}>
      <MovingRow.Provider value={preview}>{children(displayed)}</MovingRow.Provider>
      <DragOverlay dropAnimation={null}>
        {preview && <div inert className="flex h-full items-center rounded-md border border-record-divider bg-record-row text-sm text-record-ink shadow-lg">
          {preview.cells.map(({ width, label }, index) => <span key={index} className="truncate px-2" style={{ width }}>{label}</span>)}
        </div>}
      </DragOverlay>
    </DragDropProvider>
  )
}
