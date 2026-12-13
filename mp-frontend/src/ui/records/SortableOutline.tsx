import { Button } from '@base-ui/react/button'
import { DragDropProvider, DragOverlay, KeyboardSensor, PointerSensor } from '@dnd-kit/react'
import { IconChevronDown, IconCornerLeftUp, IconSubtask } from '@tabler/icons-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Hint } from '../Hint'
import { recordOutline, type Branch, type Direction, type Placement, type RecordHierarchy } from './record-outline'

export type BranchDisplay = {
  depth: number
  parentId?: string
  disabled: boolean
  marker?: 'before' | 'after' | 'inside'
  step: (direction: Direction) => void
}

class OutlineKeyboard extends KeyboardSensor {
  protected override handleMove(direction: Direction, event: KeyboardEvent) {
    event.preventDefault()
    this.manager.dragOperation.source?.data.step(direction)
  }
}
const sensors = [PointerSensor, OutlineKeyboard]

type Props<T> = {
  label: string
  className: string
  data: readonly T[]
  rowId: (record: T) => string
  hierarchy: RecordHierarchy<T>
  collapsed: Set<string>
  toggle: (ids: string[], collapse: boolean) => void
  onReorder: (record: T, visible: readonly T[], index: number) => void
  controls: (ids: string[]) => ReactNode
  preview: (record: T, branch?: ReactNode) => ReactNode
  children: (record: T, index: number, display: BranchDisplay, branch?: ReactNode) => ReactNode
}

function visibleBranches<T>(branches: Branch<T>[], collapsed: Set<string>): Branch<T>[] {
  return branches.flatMap(node => collapsed.has(node.id) ? [node] : [node, ...visibleBranches(node.children, collapsed)])
}

type Hover<T> = { slot?: Placement<T>; candidate?: Branch<T> }

export function SortableOutline<T>({ label, className, data, rowId, hierarchy, collapsed, toggle, controls, onReorder, preview, children }: Props<T>) {
  const tree = useMemo(() => recordOutline(data, rowId, hierarchy), [data, rowId, hierarchy])
  const roots = tree.siblings()
  const items = visibleBranches(roots, collapsed)
  const list = useRef<HTMLOListElement>(null)
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const [active, setActive] = useState<string>()
  const source = active === undefined ? undefined : tree.nodes.get(active)
  const [hover, setHover] = useState<Hover<T>>({})
  const [nested, setNested] = useState<Branch<T>>()
  const destination = source && nested && nested === hover.candidate ? tree.inside(source, nested) : hover.slot

  // Keep the entire tree stationary while aiming. A moving gap would take the
  // intended parent out from under the pointer before the dwell time elapsed.
  function locate(x: number, y: number): Hover<T> {
    if (!source || !list.current) return {}
    const bounds = list.current.getBoundingClientRect()
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return {}
    const offset = y - bounds.top
    for (const row of list.current.querySelectorAll<HTMLElement>('[data-record]')) {
      const fraction = (offset - row.offsetTop) / row.offsetHeight
      if (fraction > 1) continue
      const node = tree.nodes.get(row.dataset.record!)
      if (!node || node === source) return {}
      const slot = tree.beside(source, node, fraction >= .5)
      const candidate = fraction >= .2 && fraction <= .8 && tree.inside(source, node) ? node : undefined
      return { slot, candidate }
    }
    return source.parent ? { slot: { index: roots.length } } : {}
  }
  function track(x: number, y: number) {
    const { slot, candidate } = locate(x, y)
    setHover(previous => previous.candidate === candidate && previous.slot?.parent === slot?.parent &&
      previous.slot?.index === slot?.index ? previous : { slot, candidate })
  }
  useEffect(() => {
    const { candidate } = hover
    if (!candidate) return
    const timer = setTimeout(() => setNested(candidate), 500)
    return () => {
      clearTimeout(timer)
      setNested(undefined)
    }
  }, [hover.candidate])
  useEffect(() => {
    if (!source) return
    function refresh() {
      if (pointer.current) track(pointer.current.x, pointer.current.y)
    }
    window.addEventListener('scroll', refresh, true)
    return () => window.removeEventListener('scroll', refresh, true)
  }, [source])

  // An insertion after a row belongs below its last visible descendant.
  const peers = tree.siblings(destination?.parent).filter(node => node !== source)
  const next = destination && peers[destination.index]
  const last = peers.at(-1)
  const target = destination && (destination.inside || destination.parent && collapsed.has(destination.parent.id)
    ? destination.parent
    : next ?? (last && visibleBranches([last], collapsed).at(-1)))
  const marker = target === destination?.parent ? 'inside' : next ? 'before' : 'after'

  function step(direction: Direction) {
    if (!source) return
    setHover(previous => {
      const slot = tree.step(source, previous.slot, direction)
      return slot ? { slot } : previous
    })
  }
  useEffect(() => {
    if (target && !pointer.current) {
      list.current?.querySelector(`[data-record="${CSS.escape(target.id)}"]`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [target])

  function indicator(node: Branch<T>) {
    if (!node.children.length) return null
    const expanded = !collapsed.has(node.id)
    const { completed: isDone } = hierarchy
    const completed = isDone && node.children.filter(child => isDone(child.record)).length
    const count = completed === undefined ? node.children.length : `${completed}/${node.children.length}`
    return (
      <Hint content={hierarchy.countLabel} trigger={
        <Button type="button" aria-expanded={expanded} aria-label={`${hierarchy.toggleLabel(node.record, expanded)} · ${count}`}
          onClick={() => toggle([node.id], expanded)} className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md pe-1 text-xs text-muted tabular-nums hover:bg-accent/10 hover:text-accent">
          <IconChevronDown aria-hidden className={`size-icon-2xs motion-safe:transition-transform ${expanded ? '' : '-rotate-90'}`} />
          <IconSubtask aria-hidden className="size-icon-sm" />{count}
        </Button>
      } />
    )
  }
  return (
    <>
      {controls([...tree.nodes.values()].filter(node => node.children.length).map(node => node.id))}
      <DragDropProvider sensors={sensors} onCollision={event => event.preventDefault()} onDragOver={event => event.preventDefault()}
        onDragStart={({ operation }) => setActive(String(operation.source?.id))}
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
          const slot = nested && nested === final.candidate ? tree.inside(source, nested) : final.slot
          if (!slot || !tree.accepts(source, slot.parent)) return
          const siblings = tree.siblings(slot.parent)
          if (siblings[slot.index] === source) return
          if (slot.parent !== source.parent) hierarchy.onParentChange(source.record, slot.parent?.record)
          if (slot.parent) toggle([slot.parent.id], false)
          onReorder(source.record, siblings.map(node => node.record), slot.index)
        }}>
        <section aria-label={label} className={className}>
          <ol ref={list} aria-label={label} className="relative mx-0.5 flex min-w-min flex-col gap-1 py-1">
            {items.map((node, index) => children(node.record, index, {
              depth: node.depth, parentId: node.parent?.id, disabled: !tree.canMove(node), step,
              marker: node === target ? marker : undefined,
            }, indicator(node)))}
            {source?.parent && (
              <li aria-hidden className="flex h-control-md items-center gap-2 rounded-md bg-elevated px-3 text-xs text-muted">
                <IconCornerLeftUp className="size-icon-sm" />{hierarchy.rootLabel}
              </li>
            )}
          </ol>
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
