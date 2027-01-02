import { Button } from '@base-ui/react/button'
import { DragDropProvider, DragOverlay } from '@dnd-kit/react'
import { IconChevronDown, IconCornerLeftUp, IconSubtask } from '@tabler/icons-react'
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Hint } from '../Hint'
import type { RecordGrouping } from './RecordList'
import { recordPointer, SlotKeyboard, type RecordColumn, type RecordPointerDrag } from './SortableRecords'
import { recordOutline, watchRowDwell, type Branch, type Direction, type Placement, type RecordHierarchy, type RecordReorder, type RowHover } from './record-outline'

export type BranchDisplay = {
  group?: string
  depth: number
  parentId?: string
  disabled: boolean
  dropParent: boolean
  step: (direction: Direction, shift: boolean) => void
}

const sensors = [recordPointer, SlotKeyboard]

type Props<T> = {
  label: string
  className: string
  data: readonly T[]
  rowId: (record: T) => string
  hierarchy: RecordHierarchy<T>
  columns: readonly RecordColumn<T>[]
  grouping?: RecordGrouping<T>
  collapsedGroups: ReadonlySet<string>
  renderColumn: (column: RecordColumn<T>, rows: ReactNode, active: boolean) => ReactNode
  collapsed: Set<string>
  toggle: (ids: string[], collapse: boolean) => void
  onPointerDrag?: RecordPointerDrag<T>
  onReorder: RecordReorder<T>
  controls: (ids: string[]) => ReactNode
  preview: (record: T, branch?: ReactNode) => ReactNode
  children: (record: T, index: number, display: BranchDisplay, branch?: ReactNode) => ReactNode
}

// Project the move without changing the tree used for policy checks and commit.
// The same keyed row reserves the slot as in a flat list. Expanded descendants
// follow it, including their indentation, until the drop or cancellation.
export function visibleBranches<T>(
  roots: Branch<T>[], group: string | undefined, collapsed: Set<string>, source?: Branch<T>, destination?: Placement<T>,
) {
  const crossesGroup = source && destination && source.group !== destination.group
  const items: { node: Branch<T>; depth: number; parentId?: string }[] = []
  function visit(siblings: Branch<T>[], depth: number, parent?: Branch<T>) {
    const folded = parent && collapsed.has(parent.id)
    const rows = folded ? [] : destination ? siblings.filter(node => node !== source) : siblings
    if (source && destination && group === destination.group && parent === destination.parent) {
      // For a collapsed parent show the pending branch only. A successful
      // drop opens the parent, while Escape keeps its original disclosure.
      rows.splice(destination.index, 0, source)
    }
    for (const node of rows) {
      items.push({ node, depth, parentId: parent?.id })
      if (!crossesGroup || node !== source) visit(node.children, depth + 1, node)
    }
  }
  visit(roots, 0)
  return items
}

export function branchIndicator<T>(
  node: Branch<T>, hierarchy: Pick<RecordHierarchy<T>, 'completed' | 'countLabel' | 'toggleLabel'>,
  collapsed: Set<string>, toggle: Props<T>['toggle'],
) {
  if (!node.children.length) return null
  const expanded = !collapsed.has(node.id)
  const { completed: isDone } = hierarchy
  const completed = isDone && node.children.filter(child => isDone(child.record)).length
  const count = completed === undefined ? node.children.length : `${completed}/${node.children.length}`
  const button = <Button type="button" aria-expanded={expanded} aria-label={`${hierarchy.toggleLabel(node.record, expanded)} · ${count}`}
    onClick={() => toggle([node.id], expanded)} className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md pe-1 text-xs text-muted tabular-nums hover:bg-role-primary/10 hover:text-role-primary">
    <span className="inline-flex w-icon-sm justify-center">
      <IconChevronDown aria-hidden data-branch-arrow="" className={`size-icon-2xs motion-safe:transition-transform ${expanded ? '' : '-rotate-90'}`} />
    </span>
    <IconSubtask aria-hidden className="size-icon-sm" />{count}
  </Button>
  return hierarchy.countLabel ? <Hint content={hierarchy.countLabel} trigger={button} /> : button
}

export function SortableOutline<T>({
  label, className, data, rowId, hierarchy, columns, grouping, collapsedGroups, renderColumn,
  collapsed, toggle, controls, onPointerDrag, onReorder, preview, children,
}: Props<T>) {
  const tree = useMemo(() => recordOutline(data, rowId, hierarchy, grouping?.key), [data, rowId, hierarchy, grouping])
  const list = useRef<HTMLElement>(null)
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const [active, setActive] = useState<string>()
  const source = active === undefined ? undefined : tree.nodes.get(active)
  const [hover, setHover] = useState<RowHover<T>>({})
  const [nested, setNested] = useState<RowHover<T>['candidate']>()
  const inside = nested && nested === hover.candidate
  const destination = source && inside ? tree.inside(source, nested.node) : hover.slot
  const keyboardId = useRef<string | undefined>(undefined)

  function locate(x: number, y: number): RowHover<T> {
    if (!source || !list.current) return {}
    const column = Array.from(list.current.querySelectorAll<HTMLElement>(':scope > [data-column]')).find(el => {
      const rect = el.getBoundingClientRect()
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
    })
    const lane = column?.querySelector<HTMLElement>('[data-items]')
    if (!lane) return {}
    const group = grouping && column?.dataset.column
    if (group !== source.group && !grouping?.onMove) return {}
    const offset = y - lane.getBoundingClientRect().top
    if (offset < 0 || (group && collapsedGroups.has(group))) return { slot: { group, index: 0 } }
    const slotTop = lane.querySelector<HTMLElement>(':scope > [data-drop-slot]')?.offsetTop
    for (const row of lane.querySelectorAll<HTMLElement>(':scope > [data-record]')) {
      const top = row.offsetTop
      const height = row.offsetHeight
      if (offset >= top + height) continue
      const node = tree.nodes.get(row.dataset.record!)
      return node ? tree.hoverRow(source, node, { top, height }, offset, slotTop, hover) : {}
    }
    const roots = tree.siblings(undefined, group)
    return group || tree.parentOf(source) ? { slot: { group, index: roots.length - Number(roots.includes(source)) } } : {}
  }
  function track(x: number, y: number) {
    const { slot, candidate } = locate(x, y)
    if (inside && candidate?.node === nested.node) return
    setHover(previous => previous.candidate === candidate && previous.slot?.parent === slot?.parent &&
      previous.slot?.group === slot?.group && previous.slot?.index === slot?.index ? previous : { slot, candidate })
  }
  const checkDwell = useEffectEvent((expected: RowHover<T>, elapsed: boolean) => {
    const point = pointer.current
    if (!point || hover !== expected) return
    const { candidate } = locate(point.x, point.y)
    if (candidate !== hover.candidate) {
      // dnd-kit schedules moves in a React transition. A frame checking a
      // displaced row must not replace a more recent, still pending slot.
      setHover(current => current === expected ? { slot: current.slot, candidate } : current)
    } else if (elapsed) setNested(candidate)
  })
  useEffect(() => {
    if (!hover.candidate) return
    return watchRowDwell(elapsed => checkDwell(hover, elapsed))
  }, [hover])
  const refresh = useEffectEvent(() => {
    if (pointer.current) track(pointer.current.x, pointer.current.y)
  })
  useEffect(() => {
    if (!source) return
    window.addEventListener('scroll', refresh, true)
    return () => window.removeEventListener('scroll', refresh, true)
  }, [source])

  function step(direction: Direction, shift: boolean) {
    if (!source) return
    setHover(previous => {
      if (grouping?.onMove && !shift && (direction === 'up' || direction === 'down')) {
        const current = columns.findIndex(column => column.id === (previous.slot?.group ?? source.group))
        const next = columns[current + (direction === 'up' ? -1 : 1)]
        return next ? { slot: { group: next.id, index: 0 } } : previous
      }
      const slot = tree.step(source, previous.slot, direction)
      return slot ? { slot } : previous
    })
  }
  useLayoutEffect(() => {
    const id = keyboardId.current
    if (id === undefined) return
    const row = list.current?.querySelector<HTMLElement>(`[data-record="${CSS.escape(id)}"]`)
    if (!source) {
      keyboardId.current = undefined
      // A drop can finish after focus has already moved to another control.
      // Restore only the focus lost by moving the row between DOM parents.
      if (document.activeElement !== document.body && document.activeElement !== row) return
    }
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest', inline: 'start' })
  }, [source, destination])

  const indicator = (node: Branch<T>) => branchIndicator(node, hierarchy, collapsed, toggle)
  return (
    <>
      {controls([...tree.visible].filter(node => node.children.length).map(node => node.id))}
      <DragDropProvider sensors={sensors} onCollision={event => event.preventDefault()} onDragOver={event => event.preventDefault()}
        onDragStart={({ operation: { source, activatorEvent } }, manager) => {
          if (!source) return
          if (activatorEvent instanceof KeyboardEvent) keyboardId.current = String(source.id)
          const node = tree.nodes.get(String(source.id))
          if (node && activatorEvent instanceof PointerEvent) {
            onPointerDrag?.(node.record, activatorEvent, () => manager.actions.stop({ canceled: true }))
          }
          setActive(String(source.id))
        }}
        onDragMove={({ operation, to }) => {
          if (!to || operation.activatorEvent instanceof KeyboardEvent) return
          pointer.current = to
          track(to.x, to.y)
        }}
        onDragEnd={({ canceled, nativeEvent }) => {
          const point = pointer.current
          pointer.current = null
          setNested(undefined)
          setActive(undefined)
          setHover({})
          if (canceled || !source) return
          // Opening the nested preview can itself move the parent away.
          let slot = destination
          if (nativeEvent instanceof PointerEvent && (!inside ||
            nativeEvent.clientX !== point?.x || nativeEvent.clientY !== point?.y)) {
            const final = locate(nativeEvent.clientX, nativeEvent.clientY)
            if (!inside || final.candidate?.node !== nested.node) slot = final.slot
          }
          if (!slot || !tree.accepts(source, slot.parent)) return
          const siblings = tree.siblings(slot.parent, slot.group)
          if (siblings[slot.index] === source) return
          if (grouping && slot.group !== undefined) {
            const column = columns.find(item => item.id === slot.group)
            if (!column) return
            if (source.group !== slot.group) {
              if (!grouping.onMove) return
              grouping.onMove(source.record, column.records[0])
            }
            if (keyboardId.current && collapsedGroups.has(slot.group)) {
              // The temporary slot disappears on drop. Leave focus on the closed group.
              list.current?.querySelector<HTMLButtonElement>(`[data-column="${CSS.escape(slot.group)}"] button`)?.focus()
            }
          }
          // A root drop only detaches a parent in the destination group.
          // Moving across a boundary otherwise preserves the underlying link.
          const parent = slot.parent || (source.parent?.group !== slot.group ? source.parent : undefined)
          if (parent !== source.parent) hierarchy.onParentChange?.(source.record, parent?.record)
          if (slot.parent) toggle([slot.parent.id], false)
          onReorder(source.record, siblings.map(node => node.record), slot.index, parent?.record)
        }}>
        <section ref={list} aria-label={label} className={className}>
          {columns.map(column => {
            const group = grouping && column.id
            const active = !!destination && destination.group === group
            const folded = group !== undefined && collapsedGroups.has(group)
            const leaving = source && source.group === group && destination && !active
            const roots = folded ? [] : leaving ? tree.remainingRoots(source) : tree.siblings(undefined, group)
            const items = visibleBranches(roots, group, collapsed, source, destination)
            const rows = items.map(({ node, depth, parentId }, index) => children(node.record, index, {
              group, depth, parentId, disabled: !tree.canMove(node), step,
              dropParent: node === destination?.parent && (!!destination.inside || collapsed.has(node.id)),
            }, indicator(node)))
            return renderColumn(column, <>
              {rows}
              {source && tree.parentOf(source) && !folded && (
                <li aria-hidden className="flex h-control-md items-center gap-2 rounded-md bg-record-selection/10 px-3 text-xs text-muted">
                  <IconCornerLeftUp className="size-icon-sm" />{hierarchy.rootLabel}
                </li>
              )}
            </>, active)
          })}
        </section>
        <DragOverlay dropAnimation={null}>
          {drag => source && !(drag.manager?.dragOperation.activatorEvent instanceof KeyboardEvent)
            ? (
              <div inert className={`motion-safe:transition-transform ${destination?.inside ? 'translate-y-full' : ''}`}>
                {preview(source.record, indicator(source))}
              </div>
            ) : null}
        </DragOverlay>
      </DragDropProvider>
    </>
  )
}
