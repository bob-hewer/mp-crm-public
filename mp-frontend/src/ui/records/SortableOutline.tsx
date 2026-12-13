import { Button } from '@base-ui/react/button'
import { DragDropProvider, DragOverlay, KeyboardSensor, PointerSensor } from '@dnd-kit/react'
import { IconChevronDown, IconCornerLeftUp, IconSubtask } from '@tabler/icons-react'
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Hint } from '../Hint'
import type { RecordGrouping } from './RecordList'
import type { RecordColumn } from './SortableRecords'
import { recordOutline, type Branch, type Direction, type Placement, type RecordHierarchy } from './record-outline'

export type BranchDisplay = {
  group?: string
  depth: number
  parentId?: string
  disabled: boolean
  dropParent: boolean
  step: (direction: Direction, shift: boolean) => void
}

class OutlineKeyboard extends KeyboardSensor {
  protected override handleMove(direction: Direction, event: KeyboardEvent) {
    event.preventDefault()
    this.manager.dragOperation.source?.data.step(direction, event.shiftKey)
  }
}
const sensors = [PointerSensor, OutlineKeyboard]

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
  onReorder: (record: T, visible: readonly T[], index: number) => void
  controls: (ids: string[]) => ReactNode
  preview: (record: T, branch?: ReactNode) => ReactNode
  children: (record: T, index: number, display: BranchDisplay, branch?: ReactNode) => ReactNode
}

// Project the move without changing the tree used for policy checks and commit.
// The same keyed row reserves the slot as in a flat list. Expanded descendants
// follow it, including their indentation, until the drop or cancellation.
function visibleBranches<T>(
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

type Hover<T> = {
  slot?: Placement<T>
  candidate?: { node: Branch<T>; top: number; height: number }
}

function central(fraction: number) {
  return fraction >= .2 && fraction <= .8
}

export function SortableOutline<T>({
  label, className, data, rowId, hierarchy, columns, grouping, collapsedGroups, renderColumn,
  collapsed, toggle, controls, onReorder, preview, children,
}: Props<T>) {
  const tree = useMemo(() => recordOutline(data, rowId, hierarchy, grouping?.key), [data, rowId, hierarchy, grouping])
  const list = useRef<HTMLElement>(null)
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const [active, setActive] = useState<string>()
  const source = active === undefined ? undefined : tree.nodes.get(active)
  const [hover, setHover] = useState<Hover<T>>({})
  const [nested, setNested] = useState<Branch<T>>()
  const candidate = hover.candidate?.node
  const destination = source && nested && nested === candidate ? tree.inside(source, nested) : hover.slot
  const keyboardId = useRef<string | undefined>(undefined)

  function locate(x: number, y: number): Hover<T> {
    if (!source || !list.current) return {}
    const column = Array.from(list.current.querySelectorAll<HTMLElement>(':scope > [data-column]')).find(el => {
      const rect = el.getBoundingClientRect()
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
    })
    const lane = column?.querySelector<HTMLElement>('[data-items]')
    if (!lane) return {}
    const group = grouping && column?.dataset.column
    const offset = y - lane.getBoundingClientRect().top
    if (offset < 0 || (group && collapsedGroups.has(group))) return { slot: { group, index: 0 } }
    const previous = hover.candidate?.node.group === group ? hover.candidate : undefined
    for (const row of lane.querySelectorAll<HTMLElement>(':scope > [data-record]')) {
      const fraction = (offset - row.offsetTop) / row.offsetHeight
      if (fraction > 1) continue
      const node = tree.nodes.get(row.dataset.record!)
      if (!node) return {}
      // The gap may have displaced a pending parent. Its original central
      // band keeps the dwell timer alive, never a second insertion threshold.
      if (previous && node !== previous.node && central((offset - previous.top) / previous.height)) return hover
      // The slot and its descendants are not new targets. Reverse only
      // after crossing a displaced neighbour's current midpoint.
      if (tree.inBranch(source, node)) return { slot: hover.slot }
      const slot = tree.beside(source, node, fraction >= .5)
      if (!central(fraction) || !tree.inside(source, node)) return { slot }
      const candidate = previous?.node === node && previous.top === row.offsetTop && previous.height === row.offsetHeight
        ? previous : { node, top: row.offsetTop, height: row.offsetHeight }
      return { slot, candidate }
    }
    const roots = tree.siblings(undefined, group)
    return group || tree.parentOf(source) ? { slot: { group, index: roots.length - Number(roots.includes(source)) } } : {}
  }
  function track(x: number, y: number) {
    const { slot, candidate } = locate(x, y)
    setHover(previous => previous.candidate === candidate && previous.slot?.parent === slot?.parent &&
      previous.slot?.group === slot?.group && previous.slot?.index === slot?.index ? previous : { slot, candidate })
  }
  useEffect(() => {
    if (!candidate) return
    const timer = setTimeout(() => setNested(candidate), 500)
    return () => {
      clearTimeout(timer)
      setNested(undefined)
    }
  }, [candidate])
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
      if (grouping && !shift && (direction === 'up' || direction === 'down')) {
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
    row?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'nearest', inline: 'start' })
    if (!source) keyboardId.current = undefined
  }, [source, destination])

  function indicator(node: Branch<T>) {
    if (!node.children.length) return null
    const expanded = !collapsed.has(node.id)
    const { completed: isDone } = hierarchy
    const completed = isDone && node.children.filter(child => isDone(child.record)).length
    const count = completed === undefined ? node.children.length : `${completed}/${node.children.length}`
    return (
      <Hint content={hierarchy.countLabel} trigger={
        <Button type="button" aria-expanded={expanded} aria-label={`${hierarchy.toggleLabel(node.record, expanded)} · ${count}`}
          onClick={() => toggle([node.id], expanded)} className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md pe-1 text-xs text-muted tabular-nums hover:bg-record-link/10 hover:text-record-link">
          <IconChevronDown aria-hidden className={`size-icon-2xs motion-safe:transition-transform ${expanded ? '' : '-rotate-90'}`} />
          <IconSubtask aria-hidden className="size-icon-sm" />{count}
        </Button>
      } />
    )
  }
  return (
    <>
      {controls([...tree.visible].filter(node => node.children.length).map(node => node.id))}
      <DragDropProvider sensors={sensors} onCollision={event => event.preventDefault()} onDragOver={event => event.preventDefault()}
        onDragStart={({ operation: { source, activatorEvent } }) => {
          if (!source) return
          if (activatorEvent instanceof KeyboardEvent) keyboardId.current = String(source.id)
          setActive(String(source.id))
        }}
        onDragMove={({ operation, to }) => {
          if (!to || operation.activatorEvent instanceof KeyboardEvent) return
          pointer.current = to
          track(to.x, to.y)
        }}
        onDragEnd={({ canceled, nativeEvent }) => {
          pointer.current = null
          setActive(undefined)
          setHover({})
          if (canceled || !source) return
          const final = nativeEvent instanceof PointerEvent ? locate(nativeEvent.clientX, nativeEvent.clientY) : hover
          const slot = nested && nested === final.candidate?.node ? tree.inside(source, nested) : final.slot
          if (!slot || !tree.accepts(source, slot.parent)) return
          const siblings = tree.siblings(slot.parent, slot.group)
          if (siblings[slot.index] === source) return
          if (grouping && slot.group !== undefined) {
            const column = columns.find(item => item.id === slot.group)
            if (!column) return
            if (source.group !== slot.group) grouping.onMove(source.record, column.records[0])
            if (keyboardId.current && collapsedGroups.has(slot.group)) {
              // The temporary slot disappears on drop. Leave focus on the closed group.
              list.current?.querySelector<HTMLButtonElement>(`[data-column="${CSS.escape(slot.group)}"] button`)?.focus()
            }
          }
          // A root drop only detaches a parent in the destination group.
          // Moving across a boundary otherwise preserves the underlying link.
          if (slot.parent !== source.parent && (slot.parent || source.parent?.group === slot.group)) {
            hierarchy.onParentChange(source.record, slot.parent?.record)
          }
          if (slot.parent) toggle([slot.parent.id], false)
          onReorder(source.record, siblings.map(node => node.record), slot.index)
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
