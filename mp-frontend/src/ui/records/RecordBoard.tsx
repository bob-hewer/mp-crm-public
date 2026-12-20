import { useDroppable } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { useImperativeHandle, useRef, type ReactNode, type Ref } from 'react'
import { SortableRecords } from './SortableRecords'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'

export type BoardColumn<T> = {
  id: string
  label: string
  color?: string
  colorPicker?: ReactNode
  dropRef?: Ref<HTMLElement>
  fixed?: boolean
  collapsed?: ReactNode
  quickEntry?: ReactNode
  heading: ReactNode
  summary?: ReactNode
  total?: number
  footer?: ReactNode
  records: readonly T[]
}

type BoardProps<T> = {
  label: string
  emptyLabel: string
  columns: readonly BoardColumn<T>[]
  columnWidth?: number
  readOnly?: boolean
  canMove?: (record: T) => boolean
  onMoveColumn?: (from: number, to: number) => void
  automaticIndex?: (record: T, column: BoardColumn<T>) => number
  pending?: boolean
  rowId: (record: T) => string
  moveLabel: (record: T) => string
  onMove: (record: T, column: BoardColumn<T>, index: number) => void
  children: (record: T) => ReactNode
}

function SortableCard({ id, label, index, group, children, readOnly, pending }: {
  id: string
  label: string
  index: number
  group: string
  children: ReactNode
  readOnly?: boolean
  pending?: boolean
}) {
  const drag = useSortable({ id, index, group, type: 'record', accept: 'record', transition: { duration: 150 }, disabled: readOnly || pending })
  return (
    <div ref={drag.ref} data-record={id} tabIndex={readOnly ? undefined : 0} role="group" aria-label={readOnly ? undefined : label}
      className={`rounded-lg focus-visible:outline-accent ${drag.isDragSource ? 'opacity-25' : ''}`}>
      {children}
    </div>
  )
}

function Lane<T>({ column, emptyLabel, isDropTarget, children, empty, width, index, move }: {
  index: number
  move?: (from: number, to: number) => void
  width?: number
  empty: boolean
  isDropTarget: boolean
  column: BoardColumn<T>
  emptyLabel: string
  children: ReactNode
}) {
  const drop = useDroppable({ id: column.id, accept: 'record', collisionPriority: 0 })
  const drag = useSortable({ id: 'lane:' + column.id, index, group: 'lanes', type: 'lane', accept: 'lane',
    disabled: !move, transition: { duration: 150 } })
  const surface = useRef<HTMLElement>(null)
  useImperativeHandle(column.dropRef, () => surface.current!, [])
  useImperativeHandle(move ? drag.ref : undefined, () => surface.current!, [])
  if (column.collapsed) return <section ref={surface} aria-label={column.label} className="flex w-10 shrink-0 rounded-lg bg-elevated">
    {column.collapsed}
  </section>
  return (
    <section ref={surface} data-column={column.id} aria-label={column.label}
      style={{ ...width && { width, minWidth: width, flex: 'none' },
        ...column.color && { borderTop: '3px solid ' + column.color } }}
      className={`flex min-h-0 w-72 min-w-72 flex-1 flex-col overflow-y-auto rounded-lg p-2 ${colorTransition}
        data-dnd-dragging:shadow-xl data-dnd-dragging:ring-2 data-dnd-dragging:ring-record-selection ${isDropTarget
        ? 'bg-record-selection/10 inset-ring inset-ring-record-selection/50' : 'bg-elevated'}`}>
      <header role="group" aria-label={column.label}
        className="relative -mx-2 -mt-2 mb-1 flex flex-wrap items-center gap-1.5 rounded-t-lg px-3 pt-3 pb-2">
        {/* During drop animation dnd-kit retains the lane element. Keep its
            activator mounted so aria-disabled never lands on the lane. */}
        <button ref={drag.handleRef} type="button" aria-label={column.label} hidden={!move}
          data-board-handle={move ? '' : undefined} aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"
          className="absolute inset-0 touch-none cursor-grab rounded-t-lg focus-visible:outline-record-selection active:cursor-grabbing"
          onKeyDown={event => {
            if (!move || !event.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
            event.preventDefault()
            move(index, index + (event.key === 'ArrowLeft' ? -1 : 1))
          }} />
        <h2 aria-label={column.label} className={`flex min-w-0 max-w-full items-center gap-2 wrap-anywhere ${textClasses('h6')}`}>
          {column.colorPicker ? <span className="relative flex">{column.colorPicker}</span> : column.color && <span data-lane-color="" aria-hidden className="size-2.5 shrink-0 rounded-full ring ring-outline"
            style={{ backgroundColor: column.color }} />}
          {column.heading}
        </h2>
        <span className={`text-muted ${textClasses('numbers', 'sm')}`}>{column.total ?? column.records.length}</span>
        <span className={`relative ms-auto text-muted ${textClasses('numbers', 'sm')}`}>{column.summary}</span>
      </header>
      {column.quickEntry}
      {/* Keep the drop surface in the scrolling content. Its viewport position
          must move with the cards for pointer insertion after scrolling. */}
      <div className="-mx-2 min-h-12 flex-1 overflow-y-auto px-2">
        <div ref={drop.ref} data-items className="relative grid min-h-full content-start gap-2">
          {children}
          {empty && (
            <div className="rounded-lg border border-dashed border-control-border px-3 py-8 text-center text-sm text-muted">
              {emptyLabel}
            </div>
          )}
        </div>
      </div>
      {column.footer}
    </section>
  )
}

export function RecordBoard<T>({ columns, label, onMove, rowId, moveLabel, emptyLabel, children, columnWidth, readOnly,
  canMove, onMoveColumn, pending, automaticIndex }: BoardProps<T>) {
  const move = !pending && onMoveColumn && columns.filter(column => !column.fixed).length > 1
    ? (from: number, to: number) => {
        if (from !== to && columns[from] && columns[to] && !columns[from].fixed && !columns[to].fixed) onMoveColumn(from, to)
      } : undefined
  return (
    <SortableRecords<T, BoardColumn<T>> label={label} columns={columns} onMove={onMove} onMoveColumn={move} rowId={rowId} automaticIndex={automaticIndex}
      className="record-board flex h-full min-h-0 w-full min-w-0 gap-3 overflow-x-auto"
      preview={record => <div className="rounded-lg shadow-lg ring ring-record-selection">{children(record)}</div>}>
      {(column, records, active) => (
        <Lane key={column.id} column={column} index={columns.indexOf(column)} move={column.fixed ? undefined : move}
          emptyLabel={emptyLabel} empty={!records.length} isDropTarget={active} width={columnWidth}>
          {records.map((record, index) => (
            <SortableCard key={rowId(record)} id={rowId(record)} label={moveLabel(record)} group={column.id} index={index}
              readOnly={readOnly || canMove && !canMove(record)} pending={pending}>
              {children(record)}
            </SortableCard>
          ))}
        </Lane>
      )}
    </SortableRecords>
  )
}
