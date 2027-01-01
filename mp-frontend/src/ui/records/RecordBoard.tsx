import { useDroppable } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { useImperativeHandle, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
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
  actions?: ReactNode
  aggregate?: { label: string; value: string; adjust?: (row: T, delta: -1 | 1, count: number) => string | undefined }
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
  canDrop?: (record: T, column: BoardColumn<T>) => boolean | 'pending'
  onDropCheck?: (record?: T) => void
  onMoveColumn?: (from: number, to: number) => void
  automaticIndex?: (record: T, column: BoardColumn<T>) => number | undefined
  pending?: boolean
  rowId: (record: T) => string
  moveLabel: (record: T) => string
  onMove: (record: T, column: BoardColumn<T>, index: number) => void
  children: (record: T) => ReactNode
}

function SortableCard({ id, label, index, group, children, readOnly, pending, marginTop, size, measure, step, active }: {
  active: boolean
  step: (direction: Direction) => void
  marginTop: number
  size: number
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
  return (
    <div ref={drag.ref} style={{ marginTop, minHeight: size }} data-record={id} tabIndex={readOnly ? undefined : 0}
      role="group" aria-label={readOnly ? undefined : label}
      className={`relative rounded-lg focus-visible:-outline-offset-2 focus-visible:outline-accent ${floating ? 'opacity-25' : ''}`}>
      {/* Measure the content independently so it can also shrink below the previous slot. */}
      <div ref={measure} data-index={index}>{children}</div>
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
    className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain rounded-b-lg [overflow-anchor:none]">
    <div ref={drop.ref} data-items className="relative flow-root" style={{ minHeight: `max(100%, ${height}px)` }}>
      {/* Reserve skipped ranges, including gaps around a pinned card. Mounted
          cards stay in flow so a height change moves neighbours before measurement. */}
      {visible.map(({ index, start, size }, position) => {
        const record = records[index]
        const id = rowId(record)
        return <SortableCard key={id} id={id} label={moveLabel(record)} group={column.id} index={index}
          active={record === dragged} marginTop={start - (visible[position - 1]?.end ?? 0)} size={size} measure={measure} step={step}
          readOnly={readOnly || canMove && !canMove(record)} pending={pending}>
          {children(record)}
        </SortableCard>
      })}
      {!records.length && (
        <div className="mt-2 rounded-lg border border-dashed border-control-border px-3 py-8 text-center text-sm text-muted">
          {emptyLabel}
        </div>
      )}
    </div>
    {column.footer && <div className="sticky bottom-0 z-10 max-h-full overflow-auto rounded-lg bg-surface shadow-md">
      {column.footer}
    </div>}
  </div>
}

const neutral = 'var(--color-slate-500)'

export function BoardColorDot({ color = neutral }: { color?: string }) {
  return <span data-lane-color="" aria-hidden className="size-2.5 shrink-0 rounded-full ring ring-outline"
    style={{ backgroundColor: color }} />
}

const defaultColumnWidth = 300
const boardLayout = 'record-board flex min-h-0 w-full min-w-0 gap-3 overflow-x-auto overflow-y-hidden overscroll-x-contain'

type BoardHeading = Pick<BoardColumn<unknown>, 'id' | 'label' | 'color'>

function LaneHeader({ label, color = neutral, heading = label, total, actions, aggregate, colorPicker, quickEntry, children }:
  Pick<BoardColumn<unknown>, 'label' | 'color' | 'total' | 'actions' | 'colorPicker' | 'quickEntry'> &
  { heading?: ReactNode; aggregate?: { label: string; value: string }; children?: ReactNode }) {
  return <header role="group" aria-label={label} className="relative isolate z-10 -mx-2 -mt-2 shrink-0 rounded-lg
    shadow-[0_4px_8px_-4px_light-dark(rgb(0_0_0/15%),rgb(0_0_0/25%))]
    after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:border after:border-divider/65">
    <div className="relative isolate overflow-clip rounded-t-lg last:rounded-b-lg">
      {children}
      <div className="relative flex min-h-9.5 items-center gap-1.5 px-3 py-1.25">
        <span data-heading-fill="" aria-hidden className="pointer-events-none absolute inset-0 -z-10 opacity-13"
          style={{ backgroundColor: color }} />
        <h2 aria-label={label} className={`flex min-w-0 items-center gap-2 ${textClasses('h6')}`}>
          {colorPicker ? <span className="relative z-20 flex shrink-0">{colorPicker}</span> :
            <BoardColorDot color={color} />}
          <span className="truncate">{heading}</span>
        </h2>
        {total !== undefined && <span className={`shrink-0 text-muted ${textClasses('numbers', 'sm')}`}>{total}</span>}
        {actions && <span className="relative z-20 ms-auto flex min-h-control-sm shrink-0 items-center gap-1 text-muted"
          style={{ '--section-ink': `color-mix(in srgb, ${color} 40%, var(--color-content))` } as CSSProperties}>{actions}</span>}
      </div>
      {aggregate && <div className={`flex min-h-7.5 items-center justify-between gap-2 bg-surface px-3 ${textClasses('numbers', 'sm')}`}>
        <span className="truncate text-muted">{aggregate.label}</span>
        <span className="max-w-[70%] shrink-0 text-end font-medium wrap-anywhere">{aggregate.value}</span>
      </div>}
    </div>
    {quickEntry}
  </header>
}

export function BoardHeaders({ columns, label, columnWidth = defaultColumnWidth }: {
  columns: readonly BoardHeading[]
  label: string
  columnWidth?: number
}) {
  return <div role="region" aria-label={label} className={`${boardLayout} shrink-0`}>
    {columns.map(({ id, label, color }) => (
      <div key={id} data-column={id} style={{ width: columnWidth }} className="shrink-0 rounded-lg bg-elevated px-2 pt-2">
        <LaneHeader label={label} color={color} />
      </div>
    ))}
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
  if (column.collapsed) return <section ref={surface} aria-label={column.label}
    className="flex w-10 shrink-0 rounded-lg bg-elevated inset-ring inset-ring-divider/45">
    {column.collapsed}
  </section>
  return (
    <section ref={surface} data-column={column.id} aria-label={column.label}
      style={{ width: width ?? defaultColumnWidth }}
      className={`relative flex min-h-0 shrink-0 flex-col overflow-clip rounded-lg p-2 inset-ring inset-ring-divider/45 ${colorTransition}
        data-dnd-dragging:shadow-xl data-dnd-dragging:ring-2 data-dnd-dragging:ring-record-selection ${isDropTarget
        ? 'bg-record-selection/10 inset-ring-record-selection/50' : 'bg-elevated'}`}>
      <LaneHeader {...column} total={column.total ?? column.records.length}>
        {/* During drop animation dnd-kit retains the lane element. Keep its
            activator mounted so aria-disabled never lands on the lane. */}
        <button ref={drag.handleRef} type="button" aria-label={column.label} hidden={!move}
          data-board-handle={move ? '' : undefined} aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"
          className="absolute inset-0 z-10 touch-none cursor-grab rounded-lg focus-visible:-outline-offset-2 focus-visible:outline-record-selection"
          onKeyDown={event => {
            if (!move || !event.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
            event.preventDefault()
            move(index, index + (event.key === 'ArrowLeft' ? -1 : 1))
          }} />
      </LaneHeader>
      {children}
    </section>
  )
}

export function RecordBoard<T>({ columns, label, onMove, rowId, moveLabel, emptyLabel, children, columnWidth, readOnly,
  canMove, canDrop, onDropCheck, onMoveColumn, pending, automaticIndex }: BoardProps<T>) {
  const [slots] = useState<BoardSlots>(() => new Map())
  const move = !pending && onMoveColumn && columns.filter(column => !column.fixed).length > 1
    ? (from: number, to: number) => {
        if (from !== to && columns[from] && columns[to] && !columns[from].fixed && !columns[to].fixed) onMoveColumn(from, to)
      } : undefined
  return (
    <SortableRecords<T, BoardColumn<T>> label={label} columns={columns} boardSlots={slots} onMove={onMove}
      canDrop={canDrop} onDropCheck={onDropCheck} onMoveColumn={move} rowId={rowId} automaticIndex={automaticIndex}
      className={`${boardLayout} h-full`}
      preview={(record, keyboard) => keyboard ? null : <div data-board-preview="" className="rounded-lg shadow-lg ring ring-record-selection">{children(record)}</div>}>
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
