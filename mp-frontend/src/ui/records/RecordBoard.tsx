import { useDroppable } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import type { ReactNode } from 'react'
import { SortableRecords } from './SortableRecords'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'

export type BoardColumn<T> = {
  id: string
  label: string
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
      className={`rounded-lg focus-visible:outline-accent ${drag.isDragSource ? 'opacity-25' : ''}`}>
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
        ? 'bg-record-selection/10 inset-ring inset-ring-record-selection/50' : 'bg-elevated'}`}>
      <header className="mb-3 flex flex-wrap items-center gap-1.5 px-1 pt-1">
        <h2>{column.heading}</h2>
        <span className={`text-muted ${textClasses('small')}`}>{column.total ?? column.records.length}</span>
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
      {column.footer}
    </section>
  )
}

export function RecordBoard<T>({ columns, label, onMove, rowId, moveLabel, emptyLabel, children }: BoardProps<T>) {
  return (
    <SortableRecords<T, BoardColumn<T>> label={label} columns={columns} onMove={onMove} rowId={rowId}
      className="flex w-full min-w-0 gap-3 overflow-x-auto"
      preview={record => <div className="rounded-lg shadow-lg ring ring-record-selection">{children(record)}</div>}>
      {(column, records, active) => (
        <Lane key={column.id} column={column} emptyLabel={emptyLabel} empty={!records.length} isDropTarget={active}>
          {records.map((record, index) => (
            <SortableCard key={rowId(record)} id={rowId(record)} label={moveLabel(record)} group={column.id} index={index}>
              {children(record)}
            </SortableCard>
          ))}
        </Lane>
      )}
    </SortableRecords>
  )
}
