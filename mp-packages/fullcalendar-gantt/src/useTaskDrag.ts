import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { movePoint, type TimeAxis } from './layout'
import type { GanttConfig, GanttTask } from './model'
import type { ScheduleEdit } from './schedule'

type Part = 'move' | 'left' | 'right' | 'deadline'
type Proposal = readonly GanttTask[] | null

// FullCalendar rejects zero before eventAllow. Work from the fixed endpoint
// and original dates so reversing during a drag restores even clipped tasks.
function editAt(task: GanttTask, part: Part, dx: number, axis: TimeAxis, limit?: Date): ScheduleEdit | null {
  const { id, start, end } = task
  if (part === 'deadline') {
    const next = task.deadline && movePoint(task.deadline, dx, axis)
    return next ? { id, start, end, deadline: next < end ? end : next } : null
  }
  if (part === 'move') {
    const duration = +end - +start
    const next = movePoint(start, dx, axis)
    if (limit && ((next && +next + duration >= +limit) || (!next && dx > 0))) {
      // The stop need not fall on a snap. Preserve duration at that exact instant.
      return { id, start: new Date(+limit - duration), end: limit }
    }
    return next && { id, start: next, end: new Date(+next + duration) }
  }
  const left = part === 'left'
  const fixed = left ? end : start
  // On coarse grids a whole bar can be narrower than half a snap.
  if ((left ? dx : -dx) >= axis.project(end) - axis.project(start)) {
    return { id, start: fixed, end: fixed }
  }
  const next = movePoint(left ? start : end, dx, axis)
  if (!left && limit && (next ? next >= limit : dx > 0)) return { id, start, end: limit }
  if (!next) return null
  return left ? { id, start: next > end ? end : next, end } : { id, start, end: next < start ? start : next }
}

function hit(target: EventTarget | null): { id: string; part: Part } | undefined {
  if (!(target instanceof Element)) return
  const point = target.closest<HTMLElement>('[data-milestone]')?.dataset.milestone
  if (point) return { id: point, part: 'move' }
  const deadline = target.closest<HTMLElement>('[data-deadline]')?.dataset.deadline
  if (deadline) return { id: deadline, part: 'deadline' }
  const lane = target.closest('.calendar-event')?.closest<HTMLElement>('[data-resource-id]')
  const id = lane?.dataset.resourceId
  if (!id) return
  const grip = target.closest('.calendar-timeline-grip')
  return { id, part: !grip ? 'move' : grip.classList.contains('calendar-grip-start') ? 'left' : 'right' }
}

export function useTaskDrag(
  canvas: RefObject<HTMLElement | null>, axis: TimeAxis, config: GanttConfig, byId: (id: string) => GanttTask | undefined,
  reportInvalid: (invalid: boolean) => void,
) {
  const [preview, show] = useState<Proposal>()
  const projection = useRef(axis)
  useLayoutEffect(() => { projection.current = axis }, [axis])

  useLayoutEffect(() => {
    const layer = canvas.current!
    const surface = layer.parentElement!
    const pane = layer.closest<HTMLElement>('[data-timeline-canvas]')!.parentElement!
    const events = new AbortController()
    const { signal } = events
    let cancel: (() => void) | undefined
    let suppress = false
    function press(event: PointerEvent) {
      if (!event.isPrimary || event.button !== 0 || cancel) return
      suppress = false
      const handle = hit(event.target)
      const task = handle && byId(handle.id)
      if (!handle || !task) return
      reportInvalid(false)
      let limit = task.deadline
      if (config.autoSchedule) {
        for (let parent = task.parentId; parent; parent = byId(parent)?.parentId) {
          const due = byId(parent)?.deadline
          if (due && (!limit || due < limit)) limit = due
        }
      }
      const { pointerId, clientX: x } = event
      const origin = layer.getBoundingClientRect().left + projection.current.project(task.start)
      const bounds = pane.getBoundingClientRect()
      const drag = new AbortController()
      const listener = { signal: drag.signal }
      let frame = 0
      let cursor = x
      let active = false

      let stopAt: { direction: number; steps: number; edit: ScheduleEdit } | undefined
      const propose = () => {
        const axis = projection.current
        const shifted = layer.getBoundingClientRect().left + axis.project(task.start)
        const dx = cursor - x - (shifted - origin)
        const direction = Math.sign(dx)
        const steps = Math.abs(Math.round(dx / axis.snapWidth))
        const edit = editAt(task, handle.part, dx, axis, limit)
        if (!edit || !config.autoSchedule) return edit
        // Once the chain hits a limit, keep the same proposal while the
        // pointer is beyond it. Reversing always uses the original snapshot.
        if (stopAt?.direction === direction && steps > stopAt.steps) return stopAt.edit
        if (config.plan(edit)) return edit
        let low = 0
        let high = steps
        let best = editAt(task, handle.part, 0, axis, limit)!
        while (high - low > 1) {
          const mid = Math.floor((high + low) / 2)
          const attempt = editAt(task, handle.part, direction * mid * axis.snapWidth, axis, limit)
          if (attempt && config.plan(attempt)) {
            low = mid
            best = attempt
          } else high = mid
        }
        stopAt = { direction, steps: low, edit: best }
        return best
      }
      const paint = () => {
        frame = 0
        const edit = propose()
        show(edit && config.plan(edit))
        const outside = cursor - Math.min(bounds.right, Math.max(bounds.left, cursor))
        if (outside) {
          pane.scrollLeft += Math.sign(outside) * Math.min(24, Math.ceil(Math.abs(outside) / 3))
          frame = requestAnimationFrame(paint)
        }
      }
      function stop() {
        cancelAnimationFrame(frame)
        drag.abort()
        cancel = undefined
        delete surface.dataset.dragging
        if (surface.hasPointerCapture(pointerId)) surface.releasePointerCapture(pointerId)
        show(undefined)
      }
      cancel = stop
      window.addEventListener('pointermove', move => {
        if (move.pointerId !== pointerId) return
        cursor = move.clientX
        if (!active) {
          if (Math.abs(cursor - x) < 3) return
          active = suppress = true
          surface.setPointerCapture(pointerId)
          surface.dataset.dragging = handle.part
        }
        if (!frame) frame = requestAnimationFrame(paint)
      }, listener)
      window.addEventListener('pointerup', up => {
        if (up.pointerId !== pointerId) return
        cursor = up.clientX
        const edit = active && propose()
        stop()
        if (active) reportInvalid(!edit || !config.onEdit(edit))
      }, listener)
      window.addEventListener('pointercancel', e => { if (e.pointerId === pointerId) stop() }, listener)
      window.addEventListener('blur', stop, listener)
      window.addEventListener('keydown', e => { if (e.key === 'Escape') stop() }, listener)
    }
    surface.addEventListener('pointerdown', press, { signal })
    surface.addEventListener('click', event => {
      if (suppress && event.detail) {
        suppress = false
        event.stopPropagation()
        event.preventDefault()
      }
    }, { signal, capture: true })
    return () => {
      events.abort()
      cancel?.()
    }
  }, [canvas, config, byId, reportInvalid])

  const changed = useMemo(() => preview && preview !== config.tasks
    ? preview.filter((task, i) => task !== config.tasks[i]) : undefined, [preview, config.tasks])

  // Scrolling can replace DOM lanes while the drag stays on the same snap.
  // Refresh those lanes without resetting the finish cells in the fixed pane.
  const { onPreview } = config
  const active = !!changed
  useLayoutEffect(() => {
    if (active && onPreview) return () => onPreview([])
  }, [active, onPreview])
  useLayoutEffect(() => {
    if (changed) onPreview?.(changed)
  }, [changed, onPreview])

  useLayoutEffect(() => {
    if (!changed) return
    const surface = canvas.current!.parentElement!
    const ids = new Set(changed.map(t => t.id))
    const lanes = Array.from(surface.querySelectorAll<HTMLElement>('[data-resource-id]'))
      .filter(el => ids.has(el.dataset.resourceId!))
    for (const lane of lanes) lane.dataset.previewing = ''
    return () => {
      for (const lane of lanes) delete lane.dataset.previewing
    }
  }, [canvas, changed, axis])
  return preview
}
