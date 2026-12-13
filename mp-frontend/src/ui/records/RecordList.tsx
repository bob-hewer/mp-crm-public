import { Button } from '@base-ui/react/button'
import { KeyboardSensor, PointerSensor, useDroppable } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { IconChevronDown, IconChevronsDown, IconChevronsUp } from '@tabler/icons-react'
import { useId, useState, type CSSProperties, type ReactNode } from 'react'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'
import type { RecordHierarchy } from './record-outline'
import { SortableOutline, type BranchDisplay } from './SortableOutline'
import { SortableRecords } from './SortableRecords'

export type RecordGrouping<T> = {
  key: (record: T) => string
  compare: (a: T, b: T) => number
  heading: (record: T) => ReactNode
  summary: (records: readonly T[]) => ReactNode
  expandAllLabel: string
  collapseAllLabel: string
  onMove: (record: T, destination: T) => void
}

type ListProps<T> = {
  label: string
  emptyLabel: string
  data: readonly T[]
  rowId: (record: T) => string
  moveLabel: (record: T) => string
  onReorder: (record: T, visible: readonly T[], index: number) => void
  children: (record: T, branch?: ReactNode) => ReactNode
} & ({ grouping?: RecordGrouping<T>; hierarchy?: never } | { hierarchy: RecordHierarchy<T>; grouping?: never })

// Up/down keeps the group jump. Shift steps by row inside a group.
// Use the current DOM neighbours after every move, including a reversal.
class ListKeyboard extends KeyboardSensor {
  protected override handleMove(direction: 'up' | 'down' | 'left' | 'right', event: KeyboardEvent) {
    if (direction === 'left' || direction === 'right') return
    event.preventDefault()
    const { source } = this.manager.dragOperation
    const group = !event.shiftKey && source?.element?.closest('[data-group]')
    const current = group || source?.element
    const next = direction === 'up' ? current?.previousElementSibling : current?.nextElementSibling
    if (!(next instanceof HTMLElement)) return
    const destination = group ? next.dataset.group : next.dataset.record
    if (!destination) return
    const scrollTarget = group ? next.querySelector('button') : next
    scrollTarget?.scrollIntoView({ block: 'nearest', inline: 'start' })
    void this.manager.actions.setDropTarget(destination)
    if (!group) void this.manager.actions.setDropTarget(source?.id)
  }
}

const listSensors = [PointerSensor, ListKeyboard]
const rowText = `whitespace-nowrap ${textClasses('body', 'sm')}`
const panel = 'rounded-lg border-card border-outline'
const rowContent = 'flex items-center gap-1 py-1.5 px-3'

function SortableItem({ id, index, group, label, branch, children }: {
  id: string
  index: number
  group?: string
  branch?: BranchDisplay
  label: string
  children: ReactNode
}) {
  const drag = useSortable({
    id, index, group: group ?? 'list', transition: { duration: 150 },
    disabled: branch?.disabled, data: { step: branch?.step },
  })
  const slot = drag.isDragSource
  // Preserve the measured row height. For keyboard moves the row itself
  // remains visible and focused because there is no floating copy.
  const hideContent = slot && !(drag.sortable.manager?.dragOperation.activatorEvent instanceof KeyboardEvent)
  return (
    <li ref={drag.ref} role="listitem" tabIndex={0} aria-label={label} data-record={id} data-drop-slot={slot || undefined}
      aria-level={branch && branch.depth + 1} data-parent={branch?.parentId} data-drop-placement={branch?.marker}
      style={branch ? { '--depth': branch.depth } as CSSProperties : undefined}
      className={`${branch?.disabled ? '' : 'cursor-grab'} ${group ? 'border-t border-divider' : panel}
        ${slot || branch?.marker === 'inside' ? 'bg-accent/10' : 'bg-surface hover:bg-elevated focus-within:bg-elevated has-aria-checked:bg-accent/5'}
        ${branch ? 'relative ms-[calc(var(--depth)*--spacing(4))] sm:ms-[calc(var(--depth)*--spacing(7))]' : ''}
        ${branch?.marker === 'inside' ? 'ring-2 ring-accent/70' : ''}
        ${branch?.marker === 'before' ? 'before:absolute before:inset-x-0 before:-top-1 before:h-0.5 before:rounded-full before:bg-accent' : ''}
        ${branch?.marker === 'after' ? 'after:absolute after:inset-x-0 after:-bottom-1 after:h-0.5 after:rounded-full after:bg-accent' : ''}
        ${hideContent ? '*:opacity-0' : ''}`}>
      <div className={rowContent}>{children}</div>
    </li>
  )
}

function ListGroup({ id, heading, count, summary, collapsed, onToggle, active, children }: {
  id: string
  heading: ReactNode
  count: number
  summary: ReactNode
  collapsed: boolean
  onToggle: () => void
  active: boolean
  children: ReactNode
}) {
  const title = useId()
  const { ref } = useDroppable({ id })
  // Include half the visual gap on each side so there is no dead zone
  // between the last slot of a group and the first slot of the next one.
  return (
    <section aria-labelledby={title} data-group={id} data-column={id} data-drop-target={active || undefined}
      className="min-w-min py-1.5">
      <div className={`${panel} overflow-clip bg-surface`}>
        <Button type="button" ref={ref} aria-expanded={!collapsed} onClick={onToggle}
          className={`flex w-full cursor-pointer items-center gap-2 py-2 ps-2.5 pe-3 text-start font-semibold ${colorTransition}
            ${active ? 'bg-accent/5 text-accent' : 'bg-elevated/60 hover:bg-elevated'}`}>
          <IconChevronDown aria-hidden className={`size-icon-sm shrink-0 motion-safe:transition-transform ${collapsed ? '-rotate-90' : ''}`} />
          <span id={title} className="inline-flex min-w-0 items-center truncate [&_*]:cursor-pointer">{heading}</span>
          <span className="rounded-full bg-content/5 px-2 text-xs font-medium text-muted tabular-nums">{count}</span>
          <span className="ms-auto tabular-nums">{summary}</span>
        </Button>
        <ol data-items aria-labelledby={title} hidden={collapsed && !active} className="relative">{children}</ol>
      </div>
    </section>
  )
}

function groupRecords<T>(data: readonly T[], grouping: RecordGrouping<T>) {
  const groups = new Map<string, T[]>()
  for (const row of data) {
    const key = grouping.key(row)
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return [...groups].sort(([, a], [, b]) => grouping.compare(a[0], b[0]))
}

export function RecordList<T extends object>({ label, emptyLabel, data, rowId, moveLabel, grouping, hierarchy, onReorder, children }: ListProps<T>) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  if (!data.length) return <p role="status" className="py-6 text-center text-muted">{emptyLabel}</p>
  const columns = grouping
    ? groupRecords(data, grouping).map(([id, records]) => ({ id, records }))
    : [{ id: 'list', records: data }]
  function toggle(ids: string[], collapse: boolean) {
    setCollapsed(previous => {
      const updated = new Set(previous)
      for (const id of ids) {
        if (collapse) updated.add(id)
        else updated.delete(id)
      }
      return updated
    })
  }
  function controls(ids: string[]) {
    const labels = hierarchy ?? grouping
    if (!ids.length || !labels) return null
    const allCollapsed = ids.every(id => collapsed.has(id))
    const Toggle = allCollapsed ? IconChevronsDown : IconChevronsUp
    return (
      <Button type="button" onClick={() => toggle(ids, !allCollapsed)}
        className="flex h-control-sm w-fit cursor-pointer items-center gap-2 px-2.5 text-xs text-muted hover:text-content">
        <Toggle aria-hidden className="size-icon-sm" />
        {allCollapsed ? labels.expandAllLabel : labels.collapseAllLabel}
      </Button>
    )
  }
  const className = `w-full min-w-0 overflow-auto ${rowText}`
  const preview = (row: T, branch?: ReactNode) => (
    <div data-row-preview="" className={`${rowText} ${panel} bg-surface shadow-md`}>
      <div className={rowContent}>{children(row, branch)}</div>
    </div>
  )
  if (hierarchy) return (
    <SortableOutline label={label} className={className} data={data} rowId={rowId} hierarchy={hierarchy}
      collapsed={collapsed} toggle={toggle} controls={controls} onReorder={onReorder} preview={preview}>
      {(row, index, display, branch) => (
        <SortableItem key={rowId(row)} id={rowId(row)} index={index} label={moveLabel(row)} branch={display}>
          {children(row, branch)}
        </SortableItem>
      )}
    </SortableOutline>
  )
  return (
    <>
      {grouping && controls(columns.map(column => column.id))}
      <SortableRecords label={label} columns={columns} rowId={rowId} sensors={listSensors}
        className={className}
        onMove={(row, column, index) => {
          if (grouping && grouping.key(row) !== column.id) grouping.onMove(row, column.records[0])
          onReorder(row, column.records, index)
        }}
        preview={(row, keyboard) => keyboard ? null : preview(row)}>
        {(column, items, active) => {
          const { id, records } = column
          // A collapsed header accepts the first position without expanding
          // its records. Only the dragged row needs a temporary slot there.
          const folded = !!grouping && collapsed.has(id)
          const visible = folded ? items.slice(0, active ? 1 : 0) : items
          const rows = visible.map((item, index) => (
            <SortableItem key={rowId(item)} id={rowId(item)} group={grouping && id} index={index} label={moveLabel(item)}>
              {children(item)}
            </SortableItem>
          ))
          if (!grouping) return (
            <div key={id} data-column={id} className="min-w-min">
              <ol data-items aria-label={label} className="relative flex flex-col gap-1">{rows}</ol>
            </div>
          )
          return (
            <ListGroup key={id} id={id} heading={grouping.heading(records[0])} summary={grouping.summary(records)}
              count={records.length} collapsed={folded} onToggle={() => toggle([id], !folded)} active={active}>
              {rows}
            </ListGroup>
          )
        }}
      </SortableRecords>
    </>
  )
}
