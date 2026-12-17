import { DragOverlay, useDragOperation, type DragDropEventHandlers } from '@dnd-kit/react'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

type Point = { x: number; y: number }

// Look through the moving preview. A linear widget owns the pointer while
// inside its bounds, even when it has no fields yet.
function zoneAt(canvas: HTMLElement, point: Point) {
  const hit = document.elementFromPoint(point.x, point.y)
  if (!hit || !canvas.contains(hit)) return
  const main = hit.closest('[data-card-block="main"], [data-card-title]')
  const block = main ? canvas.querySelector('[data-card-block="main"]') : hit.closest('[data-widget]')
  const anchor = block?.querySelector<HTMLElement>('[data-layout-anchor^="block:"]') ??
    hit.closest('[data-layout-section]')?.querySelector<HTMLElement>('[data-layout-anchor^="section:"]')
  return anchor?.dataset.layoutAnchor
}

export function useFieldHover(canvas: RefObject<HTMLElement | null>, active: boolean) {
  const [zone, show] = useState<string>()
  const pending = useRef<string>(undefined)
  const timer = useRef<number>(undefined)
  const pointer = useRef<Point>(undefined)
  function hover(next?: string) {
    if (pending.current === next) return
    pending.current = next
    window.clearTimeout(timer.current)
    // Keep the current slot while crossing a sibling on the way to it.
    // Only a sustained hover moves or dismisses the single hint.
    timer.current = window.setTimeout(() => show(next), 220)
  }
  function reset() {
    pointer.current = undefined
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

function Mirror({ element, destination }: { element?: Element; destination?: Element }) {
  const preview = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const content = element?.querySelector('[data-placement-content]')
    if (!content || !preview.current) return
    // A view-only snapshot avoids mounting an extra live input while the
    // original field is being dragged between independently rendered groups.
    const copy = content.cloneNode(true) as HTMLElement
    for (const item of copy.querySelectorAll('[id]')) item.removeAttribute('id')
    preview.current.replaceChildren(copy)
  }, [element])
  // The keyboard sensor changes only the logical destination. Follow it
  // visually as well, so the preview does not cover the displaced field.
  useLayoutEffect(() => {
    const node = preview.current
    if (!node || !element || !destination) return
    const start = element.getBoundingClientRect()
    const end = destination.getBoundingClientRect()
    node.style.translate = (end.left - start.left) + 'px ' + (end.top - start.top) + 'px'
    return () => { node.style.removeProperty('translate') }
  }, [element, destination])
  return <div ref={preview} data-field-preview="" inert
    className="pointer-events-none rounded-md bg-surface shadow-lg motion-safe:transition-[translate] motion-safe:duration-150" />
}

// Keep the collision rectangles stationary and translate only field content.
// Advancing to the next slot cannot reverse the previous move under the pointer.
function displace(from: HTMLElement, to: HTMLElement, insert: boolean) {
  const shifted: HTMLElement[] = []
  function move(slot: Element, dx: number, dy: number, width?: number) {
    const body = slot.querySelector<HTMLElement>('[data-placement-content]')
    if (!body) return
    shifted.push(body)
    body.style.translate = dx + 'px ' + dy + 'px'
    if (width) body.style.width = width + 'px'
  }
  const row = to.closest<HTMLElement>('[data-layout-row]')
  const block = row?.parentElement
  const start = from.getBoundingClientRect()
  const end = to.getBoundingClientRect()
  let tail: HTMLElement | undefined
  if (insert && row && block) {
    const rows = [...block.querySelectorAll<HTMLElement>(':scope > [data-layout-row]')]
    const origin = rows.findIndex(item => item.contains(from))
    const destination = rows.indexOf(row)
    const gap = parseFloat(getComputedStyle(block).rowGap) || 0
    const down = origin >= 0 && origin < destination
    const distance = (origin < 0 ? end.height : start.height) + gap
    const displaced = down ? rows.slice(origin + 1, destination + 1) : rows.slice(destination, origin < 0 ? rows.length : origin)
    for (const item of displaced) move(item, 0, down ? -distance : distance)
    // Reserve room before the append target as well, even when it appears
    // after the pointer has already displaced the last field.
    if (origin < 0) {
      tail = rows.at(-1)
      if (tail) tail.style.marginBottom = distance + 'px'
    }
  } else {
    move(to, start.left - end.left, start.top - end.top, start.width)
  }
  return () => {
    tail?.style.removeProperty('margin-bottom')
    for (const item of shifted) {
      item.style.removeProperty('translate')
      item.style.removeProperty('width')
    }
  }
}

export function LayoutFieldDrag() {
  const { source, target } = useDragOperation()
  const from = source?.data.location ? source.element : undefined
  const to = target?.data.location?.field ? target.element?.closest('[data-placement]') : undefined
  const insert = !!target?.data.insert
  useLayoutEffect(() => {
    if (!(from instanceof HTMLElement)) return
    from.style.opacity = '0'
    return () => { from.style.removeProperty('opacity') }
  }, [from])
  useLayoutEffect(() => {
    if (!(from instanceof HTMLElement) || !(to instanceof HTMLElement) || from === to) return
    return displace(from, to, insert)
  }, [from, to, insert])
  return <DragOverlay disabled={item => !item?.data.location} dropAnimation={null} className="pointer-events-none empty:hidden">
    {item => <Mirror element={item.element}
      destination={item.manager?.dragOperation.activatorEvent instanceof KeyboardEvent ? to ?? undefined : undefined} />}
  </DragOverlay>
}
