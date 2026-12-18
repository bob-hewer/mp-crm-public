import { DragOverlay, useDragDropManager, useDragOperation, type DragDropEventHandlers } from '@dnd-kit/react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { rowWidths, type FieldLocation, type Location } from './card-layout-model'
import type { Layout } from './schema'

type Point = { x: number; y: number }

// The heading of a dedicated linear section lives outside its only widget.
// Older mixed sections still use the hovered widget or the section's tile row.
function zoneAt(canvas: HTMLElement, point: Point) {
  const hit = document.elementFromPoint(point.x, point.y)
  if (!hit || !canvas.contains(hit)) return
  const main = hit.closest('[data-card-block="main"], [data-card-title]')
  const section = hit.closest<HTMLElement>('[data-layout-section]')
  const widget = hit.closest<HTMLElement>('[data-widget]')
  if (section?.dataset.sectionKind === 'table' || section?.dataset.sectionKind === 'analytics' ||
    widget?.dataset.widget === 'analytics') return
  const block = main ? canvas.querySelector('[data-card-block="main"]') :
    section?.dataset.sectionKind === 'linear' ? section : widget
  const editor = main && block?.querySelector('[data-card-description]')?.getBoundingClientRect()
  if (editor) {
    const side = point.y < editor.top + editor.height / 2 ? 'before' : 'after'
    const anchor = block?.querySelector<HTMLElement>('[data-layout-anchor="block:description:' + side + '"]')
    if (anchor) return anchor.dataset.layoutAnchor
  }
  const anchor = block?.querySelector<HTMLElement>('[data-layout-anchor^="block:"]') ??
    section?.querySelector<HTMLElement>('[data-layout-anchor^="section:"]')
  return anchor?.dataset.layoutAnchor
}

export function useFieldHover(canvas: RefObject<HTMLElement | null>, active: boolean) {
  const [zone, show] = useState<string>()
  const pending = useRef<string>(undefined)
  const origin = useRef<Point>(undefined)
  const timer = useRef<number>(undefined)
  const pointer = useRef<Point>(undefined)
  function hover(next?: string) {
    // A slow pass through a tall section is not a request for a new row.
    // Wait for the pointer to settle, otherwise the hint pushes the intended
    // destination out from under it. Ignore a few pixels of hand jitter.
    const start = origin.current
    const point = pointer.current
    if (pending.current === next && (!start || !point || Math.hypot(start.x - point.x, start.y - point.y) < 5)) return
    pending.current = next
    origin.current = point
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => show(next), 220)
  }
  function reset() {
    pointer.current = undefined
    origin.current = undefined
    pending.current = undefined
    window.clearTimeout(timer.current)
    show(undefined)
  }
  useEffect(() => {
    if (!active) return
    function refresh() {
      if (canvas.current && pointer.current) hover(zoneAt(canvas.current, pointer.current))
    }
    // The first movement may arrive before the empty targets are mounted.
    refresh()
    window.addEventListener('scroll', refresh, true)
    return () => {
      window.removeEventListener('scroll', refresh, true)
      window.clearTimeout(timer.current)
    }
  }, [active, canvas])
  const onDragMove: DragDropEventHandlers['onDragMove'] = ({ operation, to }) => {
    if (!canvas.current || !to || !operation.source?.data.location || operation.activatorEvent instanceof KeyboardEvent) return
    pointer.current = to
    hover(zoneAt(canvas.current, to))
  }
  const onDragOver: DragDropEventHandlers['onDragOver'] = ({ operation: { activatorEvent, target } }) => {
    if (activatorEvent instanceof KeyboardEvent) show(target?.data.append ? String(target.id) : undefined)
  }
  return { zone, reset, onDragMove, onDragOver }
}

// Adapt the existing field before taking its snapshot. In particular a
// collection changes to tags in a linear slot. A second RecordInput would
// register another editor and another set of live subscriptions.
export function LayoutFieldContent({ id, linear, children }: {
  id?: string; linear: boolean; children: (asLine: boolean) => ReactNode
}) {
  const { source, target } = useDragOperation()
  let asLine = linear
  if (id && source?.data.location && target?.data.location && source.id !== target.id) {
    if (source.id === id) asLine = !!target.data.insert || target.data.append === 'block'
    if (target.id === id && !target.data.insert) asLine = !!source.data.linearGrip
  }
  const field = useMemo(() => children(asLine), [children, asLine])
  return <div data-placement-content="" className={source?.data.location ? 'pointer-events-none' : undefined}>{field}</div>
}

function snapshot(content: HTMLElement, dragged: boolean) {
  const copy = content.cloneNode(true) as HTMLElement
  copy.inert = true
  copy.hidden = false
  copy.style.removeProperty('height')
  copy.removeAttribute('data-placement-content')
  copy.setAttribute(dragged ? 'data-field-preview' : 'data-field-displaced', '')
  for (const item of copy.querySelectorAll('[id], [name], [for], [form]')) {
    item.removeAttribute('id')
    item.removeAttribute('name')
    item.removeAttribute('for')
    item.removeAttribute('form')
  }
  return copy
}

function Mirror({ element }: { element?: Element }) {
  const preview = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const content = element?.querySelector<HTMLElement>('[data-placement-content]')
    if (content) preview.current?.replaceChildren(snapshot(content, true))
  }, [element])
  return <div ref={preview} className="pointer-events-none rounded-md bg-surface shadow-lg" />
}

type Destination = { location: Location; insert?: boolean; append?: 'block' | 'section'; free?: number }

// Paint the snapshots inside their actual destination containers so they
// inherit the correct width and theme and participate in row sizing. Moving
// content through another widget's stacking context clips or occludes it.
function displace(from: HTMLElement, to: HTMLElement, origin: FieldLocation, destination: Destination, layout: Layout, capacity: number) {
  const cleanups: (() => void)[] = []
  const { location, insert, append, free } = destination
  const src = layout[origin.tab]?.groups[origin.group]
  const dest = layout[location.tab]?.groups[location.group]
  const options = src?.settings?.[origin.field]
  const row = to.closest<HTMLElement>('[data-layout-row]')
  const group = row?.parentElement
  const reorder = insert && src && src === dest && group && group.contains(from)
  const fields = reorder ? [...group.querySelectorAll<HTMLElement>(':scope > [data-layout-row] > [data-placement]')] : [from, to]
  const before = new Map(fields.map(slot => [slot, slot.getBoundingClientRect()]))
  const animate = !matchMedia('(prefers-reduced-motion: reduce)').matches
  function place(slot: HTMLElement, field: HTMLElement, replace: boolean) {
    const content = field.querySelector<HTMLElement>('[data-placement-content]')
    if (!content) return
    const copy = snapshot(content, field === from)
    const previous = slot.querySelector<HTMLElement>('[data-placement-content]')
    if (replace && previous) {
      previous.hidden = true
      cleanups.push(() => { previous.hidden = false })
    }
    slot.prepend(copy)
    cleanups.push(() => copy.remove())
    if (field === from) {
      copy.className += ' self-start rounded-md bg-record-selection/10 inset-ring-2 inset-ring-record-selection'
    } else if (animate) {
      const start = before.get(field)!
      const end = before.get(slot)!
      const dx = Math.sign(start.left - end.left) * 12
      const dy = Math.sign(start.top - end.top) * 12
      copy.style.overflow = 'clip'
      copy.firstElementChild?.animate([{ translate: dx + 'px ' + dy + 'px', opacity: .4 }, { translate: '0px 0px', opacity: 1 }],
        { duration: 130, easing: 'ease-out' })
    }
    if (reorder && field.dataset.placement) {
      const width = src.settings?.[field.dataset.placement]?.labelWidth ?? src.labelWidth
      copy.style.setProperty('--spacing-field-label', width + 'px')
    }
    return copy
  }
  if (reorder) {
    // Reordering a linear block rotates its occupied slots. Other rows and
    // all drag handles retain their identity while the pointer traverses them.
    const start = fields.indexOf(from)
    const end = fields.indexOf(to)
    if (start >= 0 && end >= 0) {
      const step = start < end ? 1 : -1
      for (let i = start; i !== end; i += step) place(fields[i], fields[i + step], true)
      place(to, from, true)
    }
  } else if (location.field && !insert) {
    const displaced = place(from, to, true)
    if (displaced && !from.closest('[data-layout-grid]')) {
      const width = dest?.settings?.[location.field]?.labelWidth ?? src?.labelWidth
      if (width) displaced.style.setProperty('--spacing-field-label', width + 'px')
    }
    place(to, from, true)
  } else {
    from.style.opacity = '0'
    cleanups.push(() => from.style.removeProperty('opacity'))
    const incoming = place(to, from, false)
    if (incoming) {
      incoming.style.width = '100%'
      if (insert || append === 'block') {
        const width = options?.labelWidth ?? dest?.labelWidth
        if (width) incoming.style.setProperty('--spacing-field-label', width + 'px')
        if (insert && group) incoming.style.marginBottom = getComputedStyle(group).rowGap
      } else if (free) {
        const names = src?.rows.find(row => row.includes(origin.field))
        const width = names && names.length > 1 ? rowWidths(src, names, capacity)[names.indexOf(origin.field)] : options?.units
        const units = Math.min(free, width ?? 2)
        if (!append || to.clientWidth >= 480) incoming.style.width = 100 * units / (append ? capacity : free) + '%'
      }
    }
  }
  // A taller replacement can push its counterpart away from the pointer.
  // Leave the hit rectangles in their original positions relative to
  // the scrolling card. The visible fields themselves size the rows.
  if (location.field) for (const [slot, rect] of before) {
    const handle = slot.querySelector<HTMLElement>('[data-placement-handle]')
    if (!handle) continue
    const after = slot.getBoundingClientRect()
    handle.style.top = rect.top - after.top + 'px'
    handle.style.height = rect.height + 'px'
    cleanups.push(() => {
      handle.style.removeProperty('top')
      handle.style.removeProperty('height')
    })
  }
  return () => { for (const cleanup of cleanups) cleanup() }
}

export function LayoutFieldDrag({ layout, capacity }: { layout: Layout; capacity: number }) {
  const manager = useDragDropManager()
  const { source, target } = useDragOperation()
  const from = source?.data.location ? source.element : undefined
  useLayoutEffect(() => {
    if (!from || !manager) return
    // LayoutFieldContent switches presentation before displace measures the
    // slots. Keep the live fields at their original heights throughout the drag.
    // Only the snapshots should resize to fit their destination.
    const heights = new Map<HTMLElement, number>()
    for (const item of manager.registry.draggables) {
      if (!item.data.location) continue
      const content = item.element?.querySelector<HTMLElement>('[data-placement-content]')
      if (content) heights.set(content, content.getBoundingClientRect().height)
    }
    for (const [content, height] of heights) content.style.height = height + 'px'
    return () => {
      for (const content of heights.keys()) content.style.removeProperty('height')
    }
  }, [from, manager])
  const to = target?.data.location && source?.id !== target.id ?
    target.data.location.field ? target.element?.closest('[data-placement]') : target.element : undefined
  useLayoutEffect(() => {
    if (!(from instanceof HTMLElement) || !source) return
    if (to instanceof HTMLElement && target) {
      const { location, append, insert, free } = target.data
      return displace(from, to, source.data.location, { location, append, insert, free }, layout, capacity)
    }
    from.style.opacity = '0'
    return () => { from.style.removeProperty('opacity') }
  }, [from, to, source, target, layout, capacity])
  return <DragOverlay disabled={item => !item?.data.location} dropAnimation={null} className="pointer-events-none">
    {item => to ? null : <Mirror element={item.element} />}
  </DragOverlay>
}
