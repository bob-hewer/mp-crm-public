import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { movePoint, type Row, type TimeAxis } from './layout'
import type { GanttTask, TaskDragConfig, TaskEdit } from './model'
import type { ScheduleEdit } from './schedule'

type Part = NonNullable<TaskEdit['part']>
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
    if (!next) return null
    if (limit && +next + duration >= +limit) {
      // The stop need not fall on a snap. Preserve duration at that exact instant.
      return { id, start: new Date(+limit - duration), end: limit }
    }
    return { id, start: next, end: new Date(+next + duration) }
  }
  const left = part === 'left'
  const fixed = left ? end : start
  // On coarse grids a whole bar can be narrower than half a snap.
  if ((left ? dx : -dx) >= axis.project(end) - axis.project(start)) {
    return { id, start: fixed, end: fixed }
  }
  const next = movePoint(left ? start : end, dx, axis)
  if (!next) return null
  if (!left && limit && next >= limit) return { id, start, end: limit }
  return left ? { id, start: next > end ? end : next, end } : { id, start, end: next < start ? start : next }
}

function hit(target: EventTarget | null): { id: string; part: Part } | undefined {
  if (!(target instanceof Element)) return
  const point = target.closest<HTMLElement>('[data-milestone]')?.dataset.milestone
  if (point) return { id: point, part: 'move' }
  const deadline = target.closest<HTMLElement>('[data-deadline]')?.dataset.deadline
  if (deadline) return { id: deadline, part: 'deadline' }
  const bar = target.closest<HTMLElement>('.calendar-event')
  if (!bar || bar.hasAttribute('data-reserved')) return
  const id = bar.dataset.taskId ?? bar.closest<HTMLElement>('[data-resource-id]')?.dataset.resourceId
  if (!id) return
  const grip = target.closest('.calendar-timeline-grip')
  return { id, part: !grip ? 'move' : grip.classList.contains('calendar-grip-start') ? 'left' : 'right' }
}

export function useTaskDrag(
  canvas: RefObject<HTMLElement | null>, axis: TimeAxis, config: TaskDragConfig, byId: (id: string) => GanttTask | undefined,
  reportInvalid: (invalid: boolean) => void,
  { resourceRows, categoryByResource, externalPreview }: {
    resourceRows?: readonly Row[]
    categoryByResource?: ReadonlyMap<string, string>
    externalPreview?: readonly GanttTask[]
  } = {},
) {
  const [preview, show] = useState<Proposal>()
  const lanes = useRef(resourceRows)
  useLayoutEffect(() => { lanes.current = resourceRows }, [resourceRows])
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
      const { pointerId, clientX: x, clientY: y } = event
      const reassign = lanes.current && handle.part === 'move'
      // One bar can be projected into several lanes. Only the grabbed assignment can change.
      const sourceResourceId = reassign && event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-resource-id]')?.dataset.resourceId : undefined
      if (reassign && !sourceResourceId) return
      const category = sourceResourceId && categoryByResource?.get(sourceResourceId)
      if (reassign && categoryByResource && category === undefined) return
      let assignee = sourceResourceId
      let cursorY = y
      const origin = layer.getBoundingClientRect().left + projection.current.project(task.start)
      const bounds = pane.getBoundingClientRect()
      const drag = new AbortController()
      const listener = { signal: drag.signal }
      let frame = 0
      let cursor = x
      let active = false
      let heldAtStart = true

      let stopAt: { direction: number; steps: number; edit: TaskEdit } | undefined
      const propose = () => {
        if (reassign && !assignee) return null
        const axis = projection.current
        const shifted = layer.getBoundingClientRect().left + axis.project(task.start)
        let dx = cursor - x - (shifted - origin)
        if (reassign) {
          // Allow some drift when crossing lanes, even if the bar is shorter
          // than a snap. Recapture a little closer to avoid jitter at release.
          // Keep the first adjacent snap reachable at every zoom level.
          const margin = Math.min(10, axis.snapWidth * 0.35)
          heldAtStart = Math.abs(dx) <= axis.snapWidth / 2 + margin * (heldAtStart ? 1 : 0.6)
          if (heldAtStart) dx = 0
        }
        const direction = Math.sign(dx)
        const steps = Math.abs(Math.round(dx / axis.snapWidth))
        const at = (delta: number): TaskEdit | null => {
          const interval = editAt(task, handle.part, delta, axis, limit)
          return interval && { ...interval, part: handle.part, ...(reassign && { sourceResourceId, assignee }) }
        }
        const edit = at(dx)
        if (!edit || !config.autoSchedule) return edit
        // A later gap may fit even beyond a blocked snap on this lane.
        if (config.plan(edit)) return edit
        if (stopAt?.direction === direction && steps > stopAt.steps) return stopAt.edit
        let low = 0
        let high = steps
        let best = at(0)!
        while (high - low > 1) {
          const mid = Math.floor((high + low) / 2)
          const attempt = at(direction * mid * axis.snapWidth)
          if (attempt && config.plan(attempt)) {
            low = mid
            best = attempt
          } else high = mid
        }
        stopAt = { direction, steps: low, edit: best }
        return best
      }
      // Hit-test the current lane bounds only when the pointer changes rows.
      // Stacking a preview can itself move row boundaries under a still pointer.
      let lastY = y
      let lastTop = pane.scrollTop
      function pointAt() {
        if (!reassign || (lastY === cursorY && lastTop === pane.scrollTop)) return
        lastY = cursorY
        lastTop = pane.scrollTop
        const localY = Math.max(bounds.top + 1, Math.min(cursorY, bounds.bottom - 1)) - layer.getBoundingClientRect().top
        const row = lanes.current?.find(row => localY >= row.top && localY < row.top + row.height)
        // A category heading or another kind of resource cancels the last valid proposal.
        const target = row && (!categoryByResource || category === categoryByResource.get(row.id)) ? row.id : undefined
        if (assignee !== target) {
          assignee = target
          surface.dataset.dragging = target ? 'move' : 'blocked'
          stopAt = undefined
        }
      }
      const pan = (delta: number) => Math.sign(delta) * Math.min(24, Math.ceil(Math.abs(delta) / 3))
      const paint = () => {
        frame = 0
        pointAt()
        const edit = propose()
        show(edit && config.plan(edit))
        const outside = cursor - Math.min(bounds.right, Math.max(bounds.left, cursor))
        const vertical = reassign ? cursorY - Math.min(bounds.bottom - 12, Math.max(bounds.top + 12, cursorY)) : 0
        if (outside) pane.scrollLeft += pan(outside)
        if (vertical) pane.scrollTop += pan(vertical)
        if (outside || (vertical && pane.scrollTop !== lastTop)) frame = requestAnimationFrame(paint)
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
        if (reassign) cursorY = move.clientY
        if (!active) {
          if (Math.abs(cursor - x) < 3 && Math.abs(cursorY - y) < 3) return
          active = suppress = true
          surface.setPointerCapture(pointerId)
          surface.dataset.dragging = handle.part
        }
        if (!frame) frame = requestAnimationFrame(paint)
      }, listener)
      window.addEventListener('pointerup', up => {
        if (up.pointerId !== pointerId) return
        cursor = up.clientX
        if (reassign) cursorY = up.clientY
        pointAt()
        const edit = active && propose()
        stop()
        if (active && (!reassign || assignee)) reportInvalid(!edit || !config.onEdit(edit))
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
  }, [canvas, config, byId, reportInvalid, categoryByResource])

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
    if (changed && preview) onPreview?.(changed, preview)
  }, [changed, preview, onPreview])

  const mirrors = useMemo(() => {
    if (resourceRows) return
    return externalPreview ? externalPreview.filter((task, i) => task !== config.tasks[i]) : changed
  }, [resourceRows, externalPreview, config.tasks, changed])
  useLayoutEffect(() => {
    if (!mirrors) return
    const surface = canvas.current!.parentElement!
    const ids = new Set(mirrors.map(t => t.id))
    const lanes = Array.from(surface.querySelectorAll<HTMLElement>('[data-resource-id]'))
      .filter(el => ids.has(el.dataset.resourceId!))
    for (const lane of lanes) lane.dataset.previewing = ''
    return () => {
      for (const lane of lanes) delete lane.dataset.previewing
    }
  }, [canvas, mirrors, axis])
  return externalPreview ?? preview
}
