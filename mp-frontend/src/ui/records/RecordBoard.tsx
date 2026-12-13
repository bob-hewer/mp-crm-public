import { DragDropProvider, DragOverlay, useDroppable } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'

export type BoardColumn<T> = {
  id: string
  label: string
  heading: ReactNode
  summary?: ReactNode
  records: readonly T[]
}

type BoardProps<T> = {
  label: string
  emptyLabel: string
  columns: readonly BoardColumn<T>[]
  rowId: (record: T) => string
  moveLabel: (record: T) => string
  onMove: (record: T, column: BoardColumn<T>, index: number) => void
  children: (record: T) => ReactNode
}

function SortableCard({ id, label, index, group, children }: {
  id: string
  label: string
  index: number
  group: string
  children: ReactNode
}) {
  const drag = useSortable({ id, index, group, type: 'record', accept: 'record', transition: { duration: 150 } })
  return (
    <div ref={drag.ref} data-record={id} tabIndex={0} role="group" aria-label={label}
      className={`cursor-grab rounded-lg focus-visible:outline-accent ${drag.isDragSource ? 'opacity-25' : ''}`}>
      {children}
    </div>
  )
}

function Lane<T>({ column, emptyLabel, isDropTarget, children, empty }: {
  empty: boolean
  isDropTarget: boolean
  column: BoardColumn<T>
  emptyLabel: string
  children: ReactNode
}) {
  const { ref } = useDroppable({ id: column.id, accept: 'record', collisionPriority: 0 })
  return (
    <section ref={ref} data-column={column.id} aria-label={column.label}
      className={`min-h-56 w-72 min-w-72 flex-1 rounded-lg p-2 ${colorTransition} ${isDropTarget
        ? 'bg-accent/10 inset-ring inset-ring-accent/50' : 'bg-elevated'}`}>
      <header className="mb-3 flex flex-wrap items-center gap-1.5 px-1 pt-1">
        <h2>{column.heading}</h2>
        <span className={`text-muted ${textClasses('small')}`}>{column.records.length}</span>
        <span className={`ms-auto text-muted ${textClasses('numbers', 'sm')}`}>{column.summary}</span>
      </header>
      <div data-items className="relative grid gap-2">
        {children}
        {empty && (
          <div className="rounded-lg border border-dashed border-control-border px-3 py-8 text-center text-sm text-muted">
            {emptyLabel}
          </div>
        )}
      </div>
    </section>
  )
}

type Slot = { column: string; index: number }

function insertionSlot(board: HTMLElement, id: string, x: number, y: number): Slot | undefined {
  for (const lane of board.querySelectorAll<HTMLElement>(':scope > [data-column]')) {
    const rect = lane.getBoundingClientRect()
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue
    const list = lane.querySelector<HTMLElement>(':scope > [data-items]')
    const column = lane.dataset.column
    if (!list || !column) continue
    const origin = list.getBoundingClientRect().top
    let index = 0
    // Layout offsets reflect where the neighbours are now, even while the
    // sortable transition is animating them out of their previous positions.
    for (const card of list.querySelectorAll<HTMLElement>(':scope > [data-record]')) {
      if (card.dataset.record === id) continue
      if (y < origin + card.offsetTop + card.offsetHeight / 2) break
      index++
    }
    return { column, index }
  }
}

export function RecordBoard<T>({ columns, label, onMove, rowId, moveLabel, emptyLabel, children }: BoardProps<T>) {
  const board = useRef<HTMLElement>(null)
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const [drag, setDrag] = useState<{ id: string; slot?: Slot }>()
  const activeId = drag?.id
  const recordById = (id: string) => columns.flatMap(column => column.records).find(record => rowId(record) === id)
  const dragged = activeId !== undefined ? recordById(activeId) : undefined
  const update = useCallback((slot?: Slot) => setDrag(previous => {
    if (!previous || previous.slot?.column === slot?.column && previous.slot?.index === slot?.index) return previous
    return { id: previous.id, slot }
  }), [])

  // Auto-scroll can move a neighbour under a stationary pointer.
  useEffect(() => {
    if (activeId === undefined) return
    const refresh = () => {
      if (!board.current || !pointer.current) return
      update(insertionSlot(board.current, activeId, pointer.current.x, pointer.current.y))
    }
    window.addEventListener('scroll', refresh, true)
    return () => window.removeEventListener('scroll', refresh, true)
  }, [activeId, update])

  return (
    <DragDropProvider
      onDragStart={({ operation: { source } }) => {
        if (!isSortable(source)) return
        setDrag({ id: String(source.id), slot: { column: String(source.group), index: source.index } })
      }}
      onDragMove={({ operation, to }) => {
        if (!board.current || !to || operation.activatorEvent instanceof KeyboardEvent) return
        pointer.current = to
        update(insertionSlot(board.current, String(operation.source?.id), to.x, to.y))
      }}
      onDragOver={event => {
        // React owns the preview so moves to empty columns and cancellation
        // use the same path as reordering a non-empty column.
        event.preventDefault()
        const { target, source, activatorEvent } = event.operation
        if (!(activatorEvent instanceof KeyboardEvent) || !target || source?.id === target.id) return
        if (isSortable(target)) update({ column: String(target.group), index: target.index })
        else update({ column: String(target.id), index: 0 })
      }}
      onDragEnd={({ canceled, operation: { source }, nativeEvent }) => {
        pointer.current = null
        setDrag(undefined)
        if (canceled || !source) return
        const id = String(source.id)
        const record = recordById(id)
        // The last pointer move may still be queued when the button is released.
        const slot = board.current && nativeEvent instanceof PointerEvent
          ? insertionSlot(board.current, id, nativeEvent.clientX, nativeEvent.clientY)
          : drag?.slot
        if (!slot || record === undefined) return
        const destination = columns.find(column => column.id === slot.column)
        if (destination && destination.records[slot.index] !== record) onMove(record, destination, slot.index)
      }}>
      <section ref={board} aria-label={label} className="flex w-full min-w-0 gap-3 overflow-x-auto">
        {columns.map(column => {
          const records = drag?.slot ? column.records.filter(record => record !== dragged) : [...column.records]
          const active = drag?.slot?.column === column.id
          if (drag?.slot && active && dragged !== undefined) records.splice(drag.slot.index, 0, dragged)
          return (
            <Lane key={column.id} column={column} emptyLabel={emptyLabel} empty={!records.length} isDropTarget={active}>
              {records.map((record, index) => (
                <SortableCard key={rowId(record)} id={rowId(record)} label={moveLabel(record)} group={column.id} index={index}>
                  {children(record)}
                </SortableCard>
              ))}
            </Lane>
          )
        })}
      </section>
      <DragOverlay dropAnimation={null}>
        {dragged !== undefined && <div inert className="rounded-lg shadow-lg ring ring-accent">{children(dragged)}</div>}
      </DragOverlay>
    </DragDropProvider>
  )
}
