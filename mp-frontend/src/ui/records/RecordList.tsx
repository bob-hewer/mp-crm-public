import { Button } from '@base-ui/react/button'
import { KeyboardSensor, useDroppable } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { IconChevronDown, IconChevronsDown, IconChevronsUp } from '@tabler/icons-react'
import { useId, useLayoutEffect, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'
import { recordOutline, type RecordHierarchy, type RecordReorder } from './record-outline'
import { useRowClick } from './record-row'
import { branchIndicator, SortableOutline, visibleBranches, type BranchDisplay } from './SortableOutline'
import { recordPointer, SortableRecords, SurfacePointer, type RecordColumn, type RecordPointerDrag } from './SortableRecords'

export type RecordGrouping<T> = {
  key: (record: T) => string
  compare: (a: T, b: T) => number
  heading: (record: T) => ReactNode
  summary?: (records: readonly T[]) => ReactNode
  expandAllLabel: string
  collapseAllLabel: string
  /** Without a group writer, a drag may reorder rows only within their group. */
  onMove?: (record: T, destination: T) => void
}

type ListProps<T> = {
  label: string
  emptyLabel: string
  data: readonly T[]
  rowId: (record: T) => string
  /** Reserve a gutter for a grip and show a drag cursor over free space in flat rows. */
  dragSurface?: boolean
  compactTree?: boolean
  /** The CRM and task workspaces provide their own outer insets. */
  workspace?: boolean
  grouping?: RecordGrouping<T>
  onRowOpen?: (row: T) => void
  onVisibleOrder?: (ids: string[]) => void
  children: (record: T, branch?: ReactNode) => ReactNode
} & ({
  readOnly: true
  moveLabel?: never
  onPointerDrag?: never
  canMove?: never
  onReorder?: never
  hierarchy?: Pick<RecordHierarchy<T>, 'parentId' | 'completed' | 'countLabel' | 'toggleLabel' | 'expandAllLabel' | 'collapseAllLabel'>
} | {
  readOnly?: false
  moveLabel: (record: T) => string
  onPointerDrag?: RecordPointerDrag<T>
  canMove?: (record: T) => boolean
  onReorder: RecordReorder<T>
  hierarchy?: RecordHierarchy<T>
})

// Up/down keeps the group jump. Shift steps by row inside a group.
// Use the current DOM neighbours after every move, including a reversal.
class ListKeyboard extends KeyboardSensor {
  protected override handleMove(direction: 'up' | 'down' | 'left' | 'right', event: KeyboardEvent) {
    if (direction === 'left' || direction === 'right') return
    event.preventDefault()
    const { source } = this.manager.dragOperation
    const group = !event.shiftKey && source?.element?.closest('[data-group]:not([data-group-locked])')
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

const listSensors = [recordPointer, ListKeyboard]
const surfaceSensors = [SurfacePointer, ListKeyboard]
const rowText = `whitespace-nowrap text-record-ink ${textClasses('body', 'sm')}`
const panel = 'rounded-lg border-card border-record-divider'

export function rowContent(dragSurface = false, workspace = false) {
  if (workspace) return 'flex w-full min-w-0 items-center gap-[13px] px-1.5 py-1'
  return `flex items-center gap-1 py-1.5 ${dragSurface ? 'ps-4 pe-1' : 'px-3'}`
}

function SortableItem({ id, index, group, label, branch, disabled, dragSurface, workspace, onOpen, children }: {
  id: string
  index: number
  group?: string
  branch?: BranchDisplay
  label: string
  disabled?: boolean
  dragSurface?: boolean
  workspace?: boolean
  onOpen?: () => void
  children: ReactNode
}) {
  const drag = useSortable({
    id, index, group: group ?? 'list', transition: { duration: 150 },
    disabled: { draggable: disabled }, data: { step: branch?.step },
  })
  const slot = drag.isDragSource
  // Preserve the measured row height. For keyboard moves the row itself
  // remains visible and focused because there is no floating copy.
  const hideContent = slot && !(drag.sortable.manager?.dragOperation.activatorEvent instanceof KeyboardEvent)
  // A read-only row is still a drop target. Attaching the source ref would
  // give it a tab stop and drag instructions even with a disabled sensor.
  return <ListItem ref={disabled ? drag.targetRef : drag.ref} id={id} group={group} branch={branch} workspace={workspace}
    label={disabled ? undefined : label} slot={slot} hideContent={hideContent} dragSurface={dragSurface} onOpen={onOpen}>
    {children}
  </ListItem>
}

function ListItem({ ref, id, group, branch, label, slot, hideContent, dragSurface, workspace, onOpen, children }: {
  ref?: Ref<HTMLLIElement>
  id: string
  group?: string
  branch?: Pick<BranchDisplay, 'depth' | 'parentId' | 'dropParent'>
  label?: string
  slot?: boolean
  hideContent?: boolean
  dragSurface?: boolean
  workspace?: boolean
  onOpen?: () => void
  children: ReactNode
}) {
  const rowClick = useRowClick()
  const indent = workspace ? 'ms-[min(30%,calc(var(--depth)*var(--tree-indent)))]' : group ? 'ps-[calc(var(--depth)*var(--tree-indent))]' : 'ms-[calc(var(--depth)*var(--tree-indent))]'
  return (
    <li ref={ref} role="listitem" tabIndex={label === undefined ? undefined : 0} aria-label={label} data-record={id} data-drop-slot={slot || undefined}
      aria-level={branch && branch.depth + 1} data-parent={branch?.parentId} data-drop-placement={branch?.dropParent ? 'inside' : undefined}
      {...rowClick(slot ? undefined : onOpen)}
      style={branch ? { '--depth': branch.depth } as CSSProperties : undefined}
      className={`${group ? 'border-t border-record-divider' : panel}
        ${workspace ? 'group/list-row flex min-h-[55px] items-center' : ''}
        ${slot || branch?.dropParent ? 'bg-record-selection/10' : `bg-record-row hover:bg-record-hover focus-within:bg-record-hover has-aria-checked:bg-record-selection/5
          has-[[data-muted-line]]:bg-elevated! has-[[data-muted-line]]:hover:bg-accented! has-[[data-muted-line]]:focus-within:bg-accented!`}
        ${branch ? indent : ''} ${onOpen ? 'cursor-pointer' : ''}
        ${dragSurface && label !== undefined ? 'cursor-grab [&_.tag-frame]:cursor-grab' : ''}
        ${branch?.dropParent ? 'inset-ring-2 inset-ring-record-selection/70' : ''}
        ${hideContent ? '*:opacity-0' : ''}`}>
      <div className={rowContent(dragSurface, workspace)}>{children}</div>
    </li>
  )
}

function ListGroup({ id, heading, count, summary, collapsed, onToggle, active, locked, workspace, children }: {
  id: string
  heading: ReactNode
  count: number
  summary: ReactNode
  collapsed: boolean
  onToggle: () => void
  active: boolean
  locked: boolean
  workspace?: boolean
  children: ReactNode
}) {
  const title = useId()
  const { ref } = useDroppable({ id, disabled: locked })
  // Include half the visual gap on each side so there is no dead zone
  // between the last slot of a group and the first slot of the next one.
  return (
    <section aria-labelledby={title} data-group={id} data-group-locked={locked || undefined} data-column={id} data-drop-target={active || undefined}
      className={workspace ? 'min-w-0 py-[3px] first:pt-0 last:pb-0' : 'min-w-min py-1.5'}>
      <div className={`${panel} overflow-clip bg-surface`}>
        <Button type="button" ref={ref} aria-expanded={!collapsed} onClick={onToggle}
          className={`flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 py-2 ps-2.5 pe-3 text-start font-semibold ${colorTransition}
            ${active ? 'bg-record-selection/5 text-record-selection' : 'bg-record-header/60 text-record-header-ink hover:bg-record-hover'}`}>
          <span className="inline-flex min-w-0 items-center gap-2">
            <IconChevronDown aria-hidden className={`size-icon-sm shrink-0 motion-safe:transition-transform ${collapsed ? '-rotate-90' : ''}`} />
            <span id={title} className="inline-flex min-w-0 items-center truncate [&_*]:cursor-pointer">{heading}</span>
            <span className="shrink-0 rounded-full bg-record-header-ink/5 px-2 text-xs font-medium text-record-header-ink tabular-nums">{count}</span>
          </span>
          <span className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 tabular-nums empty:hidden">{summary}</span>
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

export function useBranchDisclosure(labels?: { expandAllLabel?: string; collapseAllLabel?: string }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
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
    if (!ids.length || !labels?.expandAllLabel || !labels.collapseAllLabel) return null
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
  return { collapsed, toggle, controls }
}

export function RecordList<T extends object>({ label, emptyLabel, data, rowId, moveLabel, canMove, grouping, hierarchy, onPointerDrag, onReorder, children, readOnly, onVisibleOrder, onRowOpen, dragSurface, compactTree, workspace }: ListProps<T>) {
  const groups = useBranchDisclosure(grouping)
  const branches = useBranchDisclosure(hierarchy)
  const columns = grouping
    ? groupRecords(data, grouping).map(([id, records]) => ({ id, records }))
    : [{ id: 'list', records: data }]
  const tree = hierarchy && (readOnly || onVisibleOrder) ? recordOutline(data, rowId, hierarchy, grouping?.key) : undefined
  useLayoutEffect(() => {
    // Report committed destinations only, excluding collapsed rows and drag previews.
    onVisibleOrder?.(columns.flatMap(({ id, records }) => {
      if (grouping && groups.collapsed.has(id)) return []
      const group = grouping && id
      return tree ? visibleBranches(tree.siblings(undefined, group), group, branches.collapsed).map(({ node }) => node.id)
        : records.map(rowId)
    }))
  })
  if (!data.length) return <p role="status" className="py-6 text-center text-muted">{emptyLabel}</p>
  const open = (row: T) => onRowOpen && (() => onRowOpen(row))
  const groupControls = grouping && groups.controls(columns.map(column => column.id))
  function renderColumn({ id, records }: RecordColumn<T>, rows: ReactNode, active: boolean) {
    if (!grouping) return (
      <div key={id} data-column={id} className={workspace ? 'min-w-0' : 'min-w-min'}>
        <ol data-items aria-label={label} className={`relative flex flex-col ${workspace ? 'gap-[6px]' : 'gap-1'} ${hierarchy && !workspace ? 'mx-0.5 py-1' : ''}`}>{rows}</ol>
      </div>
    )
    const folded = groups.collapsed.has(id)
    return (
      <ListGroup key={id} id={id} workspace={workspace} heading={grouping.heading(records[0])} summary={grouping.summary?.(records)} locked={!!readOnly || !grouping.onMove}
        count={records.length} collapsed={folded} onToggle={() => groups.toggle([id], !folded)} active={active}>
        {rows}
      </ListGroup>
    )
  }
  const indentation = compactTree
    ? '[--tree-indent:--spacing(2)] sm:[--tree-indent:--spacing(3.5)]'
    : '[--tree-indent:--spacing(4)] sm:[--tree-indent:--spacing(7)]'
  const className = `w-full min-w-0 overflow-auto ${rowText} ${hierarchy ? indentation : ''}`
  // Keep the same outline and disclosure controls for server-ordered lists.
  // No drag sensors or focusable move targets are mounted in this mode.
  if (readOnly) {
    return <>
      {(groupControls || tree) && <div className="flex flex-wrap gap-x-2">
        {groupControls}
        {tree && branches.controls([...tree.visible].filter(node => node.children.length).map(node => node.id))}
      </div>}
      <section aria-label={label} className={className}>{columns.map(column => {
        const group = grouping && column.id
        if (group && groups.collapsed.has(group)) return renderColumn(column, null, false)
        const rows = tree && hierarchy
          ? visibleBranches(tree.siblings(undefined, group), group, branches.collapsed).map(({ node, depth, parentId }) => (
            <ListItem key={node.id} id={node.id} group={group} workspace={workspace} onOpen={open(node.record)} branch={{ depth, parentId, dropParent: false }}>
              {children(node.record, branchIndicator(node, hierarchy, branches.collapsed, branches.toggle))}
            </ListItem>
          ))
          : column.records.map(row => <ListItem key={rowId(row)} id={rowId(row)} group={group} workspace={workspace} onOpen={open(row)} dragSurface={dragSurface}>{children(row)}</ListItem>)
        return renderColumn(column, rows, false)
      })}</section>
    </>
  }
  const preview = (row: T, branch?: ReactNode) => (
    <div data-row-preview="" className={`${rowText} ${panel} bg-record-row shadow-md`}>
      <div className={rowContent(dragSurface && !hierarchy, workspace)}>{children(row, branch)}</div>
    </div>
  )
  if (hierarchy) return (
    <SortableOutline label={label} className={className} data={data} rowId={rowId}
      hierarchy={canMove ? { ...hierarchy, canMove: row => canMove(row) && hierarchy.canMove?.(row) !== false } : hierarchy}
      columns={columns} grouping={grouping} collapsedGroups={groups.collapsed} renderColumn={renderColumn}
      collapsed={branches.collapsed} toggle={branches.toggle} onPointerDrag={onPointerDrag} onReorder={onReorder} preview={preview}
      controls={ids => (
        <div className="flex flex-wrap gap-2">{groupControls}{branches.controls(ids)}</div>
      )}>
      {(row, index, display, branch) => (
        <SortableItem key={rowId(row)} id={rowId(row)} workspace={workspace} onOpen={open(row)} index={index} label={moveLabel(row)} disabled={display.disabled} branch={display} group={display.group}>
          {children(row, branch)}
        </SortableItem>
      )}
    </SortableOutline>
  )
  return (
    <>
      {groupControls}
      <SortableRecords label={label} columns={columns} rowId={rowId} onPointerDrag={onPointerDrag} sensors={dragSurface ? surfaceSensors : listSensors}
        className={className} lockColumn={!!grouping && !grouping.onMove}
        onMove={(row, column, index) => {
          if (grouping && grouping.key(row) !== column.id) grouping.onMove?.(row, column.records[0])
          onReorder(row, column.records, index)
        }}
        preview={(row, keyboard) => keyboard ? null : preview(row)}>
        {(column, items, active) => {
          const { id } = column
          // A collapsed header accepts the first position without expanding
          // its records. Only the dragged row needs a temporary slot there.
          const folded = !!grouping && groups.collapsed.has(id)
          const visible = folded ? items.slice(0, active ? 1 : 0) : items
          const rows = visible.map((item, index) => (
            <SortableItem key={rowId(item)} id={rowId(item)} onOpen={open(item)} group={grouping && id} index={index} label={moveLabel(item)}
              disabled={canMove?.(item) === false} dragSurface={dragSurface} workspace={workspace}>
              {children(item)}
            </SortableItem>
          ))
          return renderColumn(column, rows, active)
        }}
      </SortableRecords>
    </>
  )
}
