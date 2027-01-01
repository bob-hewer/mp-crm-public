import { DragDropProvider, DragOverlay, KeyboardSensor, PointerSensor, type DragDropEventHandlers, type useDraggable } from '@dnd-kit/react'
import { isSortable } from '@dnd-kit/react/sortable'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { GrabbingPointer } from '../GrabbingPointer'
import { insertAfter, type Direction } from './record-outline'

// A title opens the record on click and moves it on drag. Keep dnd-kit's
// default activation rules for checkboxes, editors and other row actions.
export const recordPointer = PointerSensor.configure({
  preventActivation(event, source) {
    // dnd-kit accepts every descendant of a handle by default. The column
    // header also contains independent actions, including the color picker.
    if (source.type === 'lane' && event.target instanceof Element) {
      const control = event.target.closest('button, a, input, select, textarea, label, [role=button], [role=menu], [contenteditable=true]')
      return !!control && control !== source.handle && !!source.handle?.contains(control)
    }
    if (event.target instanceof Element && event.target.closest('[data-record-title]')) return false
    return PointerSensor.defaults.preventActivation?.(event, source) ?? false
  },
})

export class SurfacePointer extends GrabbingPointer {
  protected override handlePointerDown(
    event: PointerEvent, source: ReturnType<typeof useDraggable>['draggable'], options?: typeof PointerSensor.defaults,
  ) {
    if (!(event.target instanceof Element)) return
    // The padding around an editable CRM input also focuses the editor.
    const control = event.target.closest(`button, input, select, textarea, label, a[href], summary,
      [contenteditable], [tabindex], [role="button"], .control-frame:not(.tag-frame)`)
    if (control && control !== source.element && source.element?.contains(control)) return
    super.handlePointerDown(event, source, options)
  }
}

// Step over logical destinations even when adjacent rows differ in height.
export class SlotKeyboard extends KeyboardSensor {
  protected override handleMove(direction: Direction, event: KeyboardEvent) {
    const source = this.manager.dragOperation.source
    if (source?.type === 'lane') return super.handleMove(direction, event)
    event.preventDefault()
    source?.data.step(direction, event.shiftKey)
  }
}

const boardSensors = [recordPointer, SlotKeyboard]

// Each virtual column maps a viewport coordinate to a slot in its complete
// loaded order, including the unmounted prefix. Lists use layout offsets.
export type BoardSlots = Map<string, (clientY: number) => number>

export type RecordColumn<T> = { id: string; records: readonly T[] }

export type RecordPointerDrag<T> = (record: T, event: PointerEvent, cancelLocal: () => void) => void

type SortableProps<T, Column extends RecordColumn<T>> = {
  label: string
  className: string
  columns: readonly Column[]
  rowId: (record: T) => string
  onMove: (record: T, column: Column, index: number) => void
  onDropCheck?: (record?: T) => void
  // A pending destination can be released for a deferred check but never previewed.
  canDrop?: (record: T, column: Column) => boolean | 'pending'
  onMoveColumn?: (from: number, to: number) => void
  automaticIndex?: (record: T, column: Column) => number | undefined
  onPointerDrag?: RecordPointerDrag<T>
  lockColumn?: boolean
  boardSlots?: BoardSlots
  sensors?: ComponentProps<typeof DragDropProvider>['sensors']
  preview: (record: T, keyboard: boolean) => ReactNode
  children: (column: Column, records: readonly T[], active: boolean, step: (direction: Direction) => void, dragged?: T) => ReactNode
}

// Anchor a move to a visible neighbour. Replacing the complete order with
// the filtered list would discard unrelated records and hidden neighbours.
export function moveVisibleRecord<T>(
  all: readonly T[], id: string, visibleIds: readonly string[], index: number, rowId: (row: T) => string,
): readonly T[] {
  const itemIndex = all.findIndex(row => rowId(row) === id)
  if (itemIndex < 0 || visibleIds[index] === id) return all
  const peers = visibleIds.filter(peer => peer !== id)
  const anchor = peers[index] ?? peers.at(-1)
  if (anchor === undefined) return all
  const next = [...all]
  const [item] = next.splice(itemIndex, 1)
  const position = next.findIndex(row => rowId(row) === anchor)
  if (position < 0) return all
  next.splice(position + (index < peers.length ? 0 : 1), 0, item)
  return next
}

// Keyboard sensors set their target directly. When a list scrolls, hit-testing
// at the original pointer coordinates would undo a keyboard move.
export const pointerCollisions: DragDropEventHandlers['onCollision'] = (event, manager) => {
  if (manager.dragOperation.activatorEvent instanceof KeyboardEvent) event.preventDefault()
}

type Slot = { column: string; index: number }

function insertionSlot(viewport: HTMLElement, id: string, x: number, y: number, boardSlots?: BoardSlots): Slot | undefined {
  for (const lane of viewport.querySelectorAll<HTMLElement>(':scope > [data-column]')) {
    const rect = lane.getBoundingClientRect()
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue
    const list = lane.querySelector<HTMLElement>('[data-items]')
    const column = lane.dataset.column
    if (!list || !column) continue
    const locate = boardSlots?.get(column)
    if (locate) return { column, index: locate(y) }
    const origin = list.getBoundingClientRect().top
    // Lists reserve an empty row.
    const slotTop = list.querySelector<HTMLElement>(':scope > [data-drop-slot]')?.offsetTop
    let index = 0
    // Layout offsets reflect where the neighbours are now, even while the
    // sortable transition is animating them out of their previous positions.
    for (const item of list.querySelectorAll<HTMLElement>(':scope > [data-record]')) {
      if (item.dataset.record === id) continue
      if (!insertAfter(y - origin, item.offsetTop, item.offsetHeight, slotTop)) break
      index++
    }
    return { column, index }
  }
}

// Each group is a column. Boards and lists share pointer tracking,
// keyboard previews and cancellation.
export function SortableRecords<T, Column extends RecordColumn<T>>({
  columns, label, className, boardSlots, onMove, onMoveColumn, onDropCheck, canDrop, rowId, sensors, preview, children, automaticIndex, lockColumn, onPointerDrag,
}: SortableProps<T, Column>) {
  const viewport = useRef<HTMLElement>(null)
  const pointer = useRef<{ x: number; y: number; slot?: Slot } | null>(null)
  const [drag, setDrag] = useState<{ id: string; slot?: Slot }>()
  const keyboardId = useRef<string | undefined>(undefined)
  const activeId = drag?.id
  function recordById(id: string) {
    for (const column of columns) {
      const record = column.records.find(item => rowId(item) === id)
      if (record !== undefined) return record
    }
  }
  const dragged = activeId !== undefined ? recordById(activeId) : undefined
  const slot = drag?.slot
  function accepts(column: Column, row: T) {
    if (lockColumn) return column.records.includes(row)
    if (column.records.includes(row) && automaticIndex?.(row, column) !== undefined) return false
    return canDrop?.(row, column) ?? true
  }
  const destination = slot && columns.find(column => column.id === slot.column)
  const permission = dragged !== undefined && destination && accepts(destination, dragged)
  const previewSlot = permission === true ? slot : undefined
  // Manual sorting in the source column never needs a transition lookup.
  const check = useEffectEvent(() => onDropCheck?.(dragged))
  useEffect(() => {
    if (permission === 'pending') check()
  }, [activeId, permission])
  const update = useCallback((slot?: Slot) => setDrag(previous => {
    if (!previous || previous.slot?.column === slot?.column && previous.slot?.index === slot?.index) return previous
    return { id: previous.id, slot }
  }), [])

  function step(direction: Direction) {
    if (!boardSlots) return
    if (direction === 'up' || direction === 'down') {
      if (dragged === undefined) return
      setDrag(current => {
        if (!current?.slot) return current
        const column = columns.find(item => item.id === current.slot?.column)
        if (!column || automaticIndex?.(dragged, column) !== undefined) return current
        const index = current.slot.index + (direction === 'up' ? -1 : 1)
        const length = column.records.length - Number(column.records.includes(dragged))
        if (index < 0 || index > length) return current
        return { ...current, slot: { column: column.id, index } }
      })
      return
    }
    // A horizontal step lands level with the source in the next expanded
    // column, even when the two scroll offsets are completely different.
    const rect = document.activeElement?.getBoundingClientRect()
    if (!rect) return
    const increment = direction === 'left' ? -1 : 1
    const from = columns.findIndex(column => column.id === slot?.column)
    for (let i = from + increment; columns[i]; i += increment) {
      if (dragged !== undefined && canDrop?.(dragged, columns[i]) === false) continue
      const column = columns[i].id
      const locate = boardSlots.get(column)
      if (locate) {
        update({ column, index: locate(rect.top + rect.height / 2) })
        return
      }
    }
  }

  // Crossing a group boundary, including Escape back to the original group,
  // remounts the row. Restore focus after React has attached the new element.
  useLayoutEffect(() => {
    const id = keyboardId.current
    if (!viewport.current || id === undefined) return
    const row = viewport.current.querySelector<HTMLElement>(`[data-record="${CSS.escape(id)}"]`)
    row?.focus({ preventScroll: true })
    if (boardSlots) row?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    if (!drag) keyboardId.current = undefined
  }, [drag, boardSlots, previewSlot])

  // A release may arrive before React renders the last move. Keep its coordinates
  // together with the insertion point computed for that preview.
  const trackPointer = useCallback((id: string, x: number, y: number) => {
    if (!viewport.current) return
    const slot = insertionSlot(viewport.current, id, x, y, boardSlots)
    pointer.current = { x, y, slot }
    update(slot)
  }, [boardSlots, update])

  // Auto-scroll can move a neighbour under a stationary pointer.
  useEffect(() => {
    if (activeId === undefined) return
    const refresh = () => {
      if (pointer.current) trackPointer(activeId, pointer.current.x, pointer.current.y)
    }
    window.addEventListener('scroll', refresh, true)
    return () => window.removeEventListener('scroll', refresh, true)
  }, [activeId, trackPointer])

  return (
    <DragDropProvider sensors={sensors ?? boardSensors} onCollision={pointerCollisions}
      onDragStart={({ operation: { source, activatorEvent } }, manager) => {
        if (!isSortable(source) || source.type === 'lane') return
        if (activatorEvent instanceof KeyboardEvent) {
          keyboardId.current = String(source.id)
          if (!boardSlots) source.element?.scrollIntoView({ block: 'nearest', inline: 'start' })
          void manager.actions.setDropTarget(source.id)
        }
        if (onPointerDrag && activatorEvent instanceof PointerEvent) {
          const row = recordById(String(source.id))
          if (row !== undefined) onPointerDrag(row, activatorEvent, () => manager.actions.stop({ canceled: true }))
        }
        setDrag({ id: String(source.id), slot: { column: String(source.group), index: source.index } })
      }}
      onDragMove={({ operation, to }) => {
        if (!operation.source || operation.source.type === 'lane' || !to || operation.activatorEvent instanceof KeyboardEvent) return
        trackPointer(String(operation.source.id), to.x, to.y)
      }}
      onDragOver={event => {
        // Column handles use dnd-kit's sortable group and its optimistic order.
        if (event.operation.source?.type === 'lane') return
        // React owns the preview so moves to empty columns and cancellation
        // use the same path as reordering a non-empty column.
        event.preventDefault()
        const { target, source, activatorEvent } = event.operation
        if (!(activatorEvent instanceof KeyboardEvent) || !target || source?.id === target.id) return
        if (isSortable(target)) update({ column: String(target.group), index: target.index })
        else update({ column: String(target.id), index: 0 })
      }}
      onDragEnd={({ canceled, operation: { source, target, activatorEvent }, nativeEvent }) => {
        const lastPointer = pointer.current
        pointer.current = null
        setDrag(undefined)
        if (source?.type !== 'lane') onDropCheck?.()
        if (canceled || !source) return
        if (isSortable(source) && source.type === 'lane') {
          onMoveColumn?.(source.initialIndex, source.index)
          return
        }
        const id = String(source.id)
        const record = recordById(id)
        let slot = drag?.slot
        if (viewport.current && nativeEvent instanceof PointerEvent) {
          const { clientX, clientY } = nativeEvent
          // Late card measurements can shift the virtual rows under a stationary
          // pointer. Keep the displayed slot unless the final move is still queued.
          slot = boardSlots && lastPointer?.x === clientX && lastPointer.y === clientY
            ? lastPointer.slot
            : insertionSlot(viewport.current, id, clientX, clientY, boardSlots)
        }
        if (!slot || record === undefined) return
        const destination = columns.find(column => column.id === slot.column)
        if (!destination || destination.records[slot.index] === record || !accepts(destination, record)) return
        if (activatorEvent instanceof KeyboardEvent && target?.element instanceof HTMLButtonElement && !isSortable(target)) {
          // A collapsed destination hides the row when the drop completes.
          target.element.focus({ preventScroll: true })
        }
        onMove(record, destination, automaticIndex?.(record, destination) ?? slot.index)
      }}>
      <section ref={viewport} aria-label={label} className={className}>
        {columns.map(column => {
          const active = previewSlot?.column === column.id
          if (!previewSlot || dragged === undefined || !active && !column.records.includes(dragged)) {
            return children(column, column.records, false, step, dragged)
          }
          const records = column.records.filter(record => record !== dragged)
          if (active) records.splice(automaticIndex?.(dragged, column) ?? previewSlot.index, 0, dragged)
          return children(column, records, active, step, dragged)
        })}
      </section>
      {/* Only records have a custom preview. Let dnd-kit lift the whole
          column and move its placeholder instead of dragging an empty overlay. */}
      <DragOverlay disabled={source => source?.type === 'lane'} dropAnimation={null}>
        {source => {
          if (dragged === undefined) return null
          return <div inert>{preview(dragged, source.manager?.dragOperation.activatorEvent instanceof KeyboardEvent)}</div>
        }}
      </DragOverlay>
    </DragDropProvider>
  )
}
