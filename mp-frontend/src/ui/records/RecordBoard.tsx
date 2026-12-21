import { useDroppable } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { useCallback, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import { SortableRecords, type BoardSlots } from './SortableRecords'
import { useBoardWindow } from './board-window'
import type { Direction } from './record-outline'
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
  /** Supply while a continuation is available. Omit during a request or after an error. */
  onEndReached?: () => void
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

function SortableCard({ id, label, index, group, children, readOnly, pending, top, measure, step, active }: {
  active: boolean
  step: (direction: Direction) => void
  top: number
  measure: (element: HTMLDivElement | null) => void
  id: string
  label: string
  index: number
  group: string
  children: ReactNode
  readOnly?: boolean
  pending?: boolean
}) {
  // An animated source still reports its previous screen position to
  // scrollIntoView during fast consecutive keyboard moves.
  const drag = useSortable({ id, index, group, type: 'record', accept: 'record', data: { step },
    transition: active ? null : { duration: 150 }, disabled: readOnly || pending })
  const floating = drag.isDragSource && !(drag.sortable.manager?.dragOperation.activatorEvent instanceof KeyboardEvent)
  const attach = useCallback((element: HTMLDivElement | null) => {
    drag.ref(element)
    measure(element)
  }, [drag.ref, measure])
  return (
    <div ref={attach} style={{ top }} data-index={index} data-record={id} tabIndex={readOnly ? undefined : 0}
      role="group" aria-label={readOnly ? undefined : label}
      className={`absolute inset-x-0 rounded-lg focus-visible:outline-accent ${floating ? 'opacity-25' : ''}`}>
      {children}
    </div>
  )
}

function Cards<T>({ records, column, slots, dragged, step, rowId, moveLabel, children, readOnly, canMove, pending, emptyLabel }:
  Pick<BoardProps<T>, 'rowId' | 'moveLabel' | 'children' | 'readOnly' | 'canMove' | 'pending' | 'emptyLabel'> &
  { records: readonly T[]; column: BoardColumn<T>; slots: BoardSlots; step: (direction: Direction) => void; dragged?: T }) {
  const drop = useDroppable({ id: column.id, accept: 'record', collisionPriority: 0 })
  const { viewport, visible, height, measure, remember, setFocus } = useBoardWindow(column, records, rowId, slots, dragged)
  return <div ref={viewport} onScroll={remember}
    onFocusCapture={event => setFocus(event.target.closest<HTMLElement>('[data-record]')?.dataset.record)}
    onBlurCapture={() => setFocus(undefined)}
    className="-mx-2 min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain px-2 [overflow-anchor:none]">
    <div ref={drop.ref} data-items className="relative min-h-full" style={{ height }}>
      {visible.map(({ index, start }) => {
        const record = records[index]
        const id = rowId(record)
        return <SortableCard key={id} id={id} label={moveLabel(record)} group={column.id} index={index}
          active={record === dragged} top={start} measure={measure} step={step}
          readOnly={readOnly || canMove && !canMove(record)} pending={pending}>
          {children(record)}
        </SortableCard>
      })}
      {!records.length && (
        <div className="rounded-lg border border-dashed border-control-border px-3 py-8 text-center text-sm text-muted">
          {emptyLabel}
        </div>
      )}
    </div>
  </div>
}

function Lane<T>({ column, isDropTarget, children, width, index, move }: {
  index: number
  move?: (from: number, to: number) => void
  width?: number
  isDropTarget: boolean
  column: BoardColumn<T>
  children: ReactNode
}) {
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
      className={`flex min-h-0 w-72 min-w-72 flex-1 flex-col overflow-clip rounded-lg p-2 ${colorTransition}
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
      {children}
      {column.footer}
    </section>
  )
}

export function RecordBoard<T>({ columns, label, onMove, rowId, moveLabel, emptyLabel, children, columnWidth, readOnly,
  canMove, onMoveColumn, pending, automaticIndex }: BoardProps<T>) {
  const [slots] = useState<BoardSlots>(() => new Map())
  const move = !pending && onMoveColumn && columns.filter(column => !column.fixed).length > 1
    ? (from: number, to: number) => {
        if (from !== to && columns[from] && columns[to] && !columns[from].fixed && !columns[to].fixed) onMoveColumn(from, to)
      } : undefined
  return (
    <SortableRecords<T, BoardColumn<T>> label={label} columns={columns} boardSlots={slots} onMove={onMove}
      onMoveColumn={move} rowId={rowId} automaticIndex={automaticIndex}
      className="record-board flex h-full min-h-0 w-full min-w-0 gap-3 overflow-x-auto overflow-y-hidden overscroll-x-contain"
      preview={(record, keyboard) => keyboard ? null : <div className="rounded-lg shadow-lg ring ring-record-selection">{children(record)}</div>}>
      {(column, records, active, step, dragged) => (
        <Lane key={column.id} column={column} index={columns.indexOf(column)} move={column.fixed ? undefined : move}
          isDropTarget={active} width={columnWidth}>
          <Cards column={column} slots={slots} dragged={dragged} step={step} records={records} rowId={rowId}
            moveLabel={moveLabel} readOnly={readOnly} canMove={canMove} pending={pending} emptyLabel={emptyLabel}>
            {children}
          </Cards>
        </Lane>
      )}
    </SortableRecords>
  )
}
