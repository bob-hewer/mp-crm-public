import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import type { VirtualTable } from './table-window'

const maximum = 4096
const edgeDistance = 6
type Draft = { id: string; width: number; viewport: HTMLElement; scroll?: number }

// Keep a drag local to the table. The host can persist a released divider
// immediately, without saving a stream of intermediate widths.
export function useColumnResize(options: VirtualTable | undefined, commit?: (id: string, width: number) => void) {
  const [draft, show] = useState<Draft>()
  const stop = useRef<() => void>(undefined)
  const enabled = !!commit
  useLayoutEffect(() => () => stop.current?.(), [enabled])
  useLayoutEffect(() => {
    // Apply scrolling after the new table extent is in the DOM.
    if (draft?.scroll !== undefined) draft.viewport.scrollLeft = draft.scroll
  }, [draft])

  function separator(id: string, size: number, container: RefObject<HTMLElement | null>, lastOverflow?: number) {
    // Only the last field must cover the distance to the viewport boundary.
    const minimum = lastOverflow === undefined ? 40 : Math.max(40, Math.ceil(size - lastOverflow))
    const clamp = (width: number) => Math.min(maximum, Math.max(minimum, Math.round(width)))
    const apply = (width: number) => {
      if (width !== size && width >= minimum) commit?.(id, width)
    }
    return {
      'aria-valuemin': minimum, 'aria-valuemax': Math.max(maximum, size), 'aria-valuenow': size,
      onKeyDown(event: KeyboardEvent) {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        apply(clamp(size + (event.key === 'ArrowLeft' ? -10 : 10)))
      },
      onPointerDown(event: PointerEvent<HTMLElement>) {
        const viewport = container.current
        if (!viewport || event.button !== 0 || !commit || minimum > maximum) return
        event.preventDefault()
        event.stopPropagation()
        stop.current?.()
        const { pointerId, clientX: start } = event
        const handle: HTMLElement = event.currentTarget
        handle.focus({ preventScroll: true })
        handle.setPointerCapture(pointerId)
        const events = new AbortController()
        const listener = { signal: events.signal }
        const initialScroll = viewport.scrollLeft
        let pointer = start
        let extra = 0
        let width = size
        let frame = 0
        let lastTime = 0
        const distance = () => pointer - (viewport.getBoundingClientRect().right - edgeDistance)
        const update = () => {
          width = clamp(size + pointer - start + extra)
          show({ id, width, viewport, scroll: extra ? initialScroll + extra : undefined })
        }
        // A divider flush with the right edge has no space for an ordinary
        // drag. Moving towards that edge starts a continuous extension.
        function advance(time: number) {
          frame = 0
          const beyond = distance()
          if (beyond < 0) return
          const speed = Math.min(290, 145 + beyond * 3)
          extra += speed * Math.max(0, Math.min(40, time - lastTime)) / 1000
          lastTime = time
          update()
          if (width < maximum) frame = requestAnimationFrame(advance)
        }
        handle.addEventListener('pointermove', next => {
          if (next.pointerId !== pointerId) return
          const movement = next.clientX - pointer
          pointer = next.clientX
          update()
          if (movement < 0 && frame) {
            cancelAnimationFrame(frame)
            frame = 0
          }
          if (lastOverflow !== undefined && movement > 0 && !frame && width < maximum && distance() >= 0) {
            lastTime = performance.now()
            frame = requestAnimationFrame(advance)
          }
        }, listener)
        function cancel() {
          events.abort()
          cancelAnimationFrame(frame)
          if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId)
          stop.current = undefined
          show(undefined)
        }
        stop.current = cancel
        for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
          handle.addEventListener(type, end => {
            if (end.pointerId !== pointerId) return
            cancel()
            if (end.type === 'pointerup') apply(width)
          }, listener)
        }
        window.addEventListener('blur', cancel, listener)
      },
    }
  }
  const virtual = draft && options ? { ...options, columnLayout: {
    ...options.columnLayout, [draft.id]: { ...options.columnLayout?.[draft.id], width: draft.width },
  } } : options
  return { virtual, separator }
}
