import { addSnaps, type TimeAxis } from './layout'
import { taskResourceIds, type GanttTask, type TaskEdit } from './model'
import { createSchedule } from './schedule'
import { canPlaceDuring, saturatedResourceRanges, workload, type Reservation, type WorkingHours } from './workload'

type Snap = TimeAxis['snapDuration']
type Interval = { start: number; end: number }

function sameEdit(a: TaskEdit | null, b: TaskEdit | null) {
  return a === b || !!(a && b && a.id === b.id && a.assignee === b.assignee && a.part === b.part
    && a.sourceResourceId === b.sourceResourceId
    && +a.start === +b.start && +a.end === +b.end && a.deadline?.getTime() === b.deadline?.getTime())
}

function sameSnap(a: Snap, b: Snap) {
  return a === b || (a.years === b.years && a.months === b.months && a.days === b.days && a.milliseconds === b.milliseconds)
}

// Work in elapsed time for moving bars, but keep a real calendar snap when
// forced to shorten one. Touching a busy interval's endpoint is legal.
function placements(
  edit: TaskEdit, busy: readonly Interval[], earliest: number, latest: number, snap: Snap,
  calendars: readonly WorkingHours[],
) {
  const start = +edit.start
  const end = +edit.end
  const duration = end - start
  const candidates: Interval[] = []
  function gap(left: number, right: number) {
    if (left >= right) return
    if (edit.part === 'left') {
      if (left < end && end <= right) candidates.push({ start: Math.max(left, start), end })
    } else if (edit.part === 'right') {
      if (left <= start && start < right) candidates.push({ start, end: Math.min(right, end) })
    } else if (right - left >= duration) {
      const from = Math.max(left, Math.min(start, right - duration))
      candidates.push({ start: from, end: from + duration })
      // The nearest free edge may fall after closing or before opening.
      // A weekly schedule repeats in local wall time, even across a DST
      // transition. Try both edges of each shift and recheck all resources.
      for (const hours of calendars) {
        if (canPlaceDuring(new Date(from), new Date(from + duration), hours)) continue
        const day = new Date(from)
        day.setHours(0, 0, 0, 0)
        day.setDate(day.getDate() - 7)
        for (let i = 0; i <= 14; i++, day.setDate(day.getDate() + 1)) {
          for (const shift of hours.shifts) {
            if (!shift.daysOfWeek.includes(day.getDay())) continue
            const opening = new Date(day).setHours(0, shift.startMinute)
            const closing = new Date(day).setHours(0, shift.endMinute)
            for (const time of [opening, closing - duration]) {
              if (time >= left && time + duration <= right) candidates.push({ start: time, end: time + duration })
            }
          }
        }
      }
    } else if (+addSnaps(new Date(left), 1, snap) <= right) {
      candidates.push({ start: left, end: right })
    }
  }

  let left = earliest
  for (const range of busy) {
    if (range.start >= latest) break
    gap(left, Math.min(latest, range.start))
    left = Math.max(left, range.end)
  }
  gap(left, latest)
  return candidates
}

// A drag on an additional lane must not replace the primary assignee.
function reassign<T extends GanttTask>(task: T, edit: TaskEdit): T | null {
  const source = edit.sourceResourceId ?? task.assignee
  const target = edit.assignee
  if (source === task.assignee && (target === undefined || source === target)) return task
  const ids = taskResourceIds(task)
  if (source !== undefined && !ids.includes(source)) return null
  if (target === undefined || source === target) return task
  if (ids.includes(target)) return null
  if (!task.additionalResourceIds?.length) return { ...task, assignee: target }

  const additional = ids.filter(id => id !== task.assignee)
  return {
    ...task,
    assignee: source === task.assignee ? target : task.assignee,
    additionalResourceIds: additional.map(id => id === source ? target : id),
  }
}

/** Apply capacity to a complete schedule, including descendants and tasks
 * shifted by dependencies. Each trial starts from the same immutable plan. */
export function createCapacitySchedule<T extends GanttTask>(
  tasks: readonly T[], limits: ReadonlyMap<string, number>, reservations: readonly Reservation[] = [],
  hours?: ReadonlyMap<string, WorkingHours>,
) {
  const schedule = createSchedule(tasks)
  const byId = new Map(tasks.map((task, i) => [task.id, i]))

  // A single bar normally visits many snaps against the same fixed bookings.
  // Only the last set of lanes is retained. Propagation to any other task
  // invalidates this shortcut, as does a conflict in the original snapshot.
  let validLoad: boolean | undefined
  let last: { index: number; ids: string[]; busy: Interval[] } | undefined
  function fixedRanges(rows: readonly T[], index: number) {
    if (validLoad === false || rows.some((row, i) => i !== index && row !== tasks[i])) return
    validLoad ??= [...workload(tasks, limits, reservations).values()].every(entry =>
      Number.isInteger(entry.limit) && entry.limit > 0 && !entry.conflict)
    if (!validLoad) return
    const ids = taskResourceIds(rows[index]).filter(id => limits.has(id))
    const cached = last
    if (cached?.index === index && cached.ids.length === ids.length && ids.every((id, i) => id === cached.ids[i])) {
      return cached.busy
    }
    const constraints = new Map(ids.map(id => [id, limits.get(id)!]))
    const busy = ids.length ? saturatedResourceRanges(tasks, constraints, tasks[index].id, reservations) : []
    last = { index, ids, busy }
    return busy
  }

  function conflict(rows: readonly T[], index: number | undefined) {
    if (index !== undefined) {
      const busy = fixedRanges(rows, index)
      if (busy) {
        const task = rows[index]
        const start = +task.start
        const end = +task.end
        const overlaps = !task.milestone && start < end && busy.some(range => start < range.end && range.start < end)
        return overlaps ? { busy } : null
      }
    }
    const load = workload(rows, limits, reservations)
    return [...load.values()].some(entry => entry.conflict) ? { load } : null
  }

  function fitsShifts(rows: readonly T[]) {
    if (!hours?.size) return true
    return rows.every((task, i) => {
      if (task.milestone || +task.start === +task.end) return true
      // An existing booking may predate a shift change. Validate only the
      // placements affected by this edit, including indirect rescheduling.
      const prior = tasks[i]
      if (task === prior || (task.assignee === prior.assignee && task.additionalResourceIds === prior.additionalResourceIds
        && +task.start === +prior.start && +task.end === +prior.end)) return true
      return taskResourceIds(task).every(id => canPlaceDuring(task.start, task.end, hours.get(id)))
    })
  }

  function calculate(edit: TaskEdit | null, auto: boolean, snap: Snap): readonly T[] | null {
    const index = edit ? byId.get(edit.id) : undefined
    function propose(input: TaskEdit | null) {
      const rows = schedule(input, auto ? snap : false)
      if (!rows || index === undefined || !input) return rows
      const updated = reassign(rows[index], input)
      if (!updated) return null
      if (updated === rows[index]) return rows
      const assigned = rows.slice()
      assigned[index] = updated
      return assigned
    }

    const rows = propose(edit)
    if (!rows) return null
    if (!limits.size) return fitsShifts(rows) ? rows : null
    const blocked = conflict(rows, index)
    if (!blocked) return fitsShifts(rows) ? rows : null
    if (!edit || index === undefined || edit.part === 'deadline' || +edit.end === +edit.start) return null

    const moving = rows[index]
    let earliest = -Infinity
    let latest = moving.deadline?.getTime() ?? Infinity
    if (auto) {
      for (const id of moving.predecessors ?? []) earliest = Math.max(earliest, +rows[byId.get(id)!].end)
      for (let parent = moving.parentId; parent; parent = rows[byId.get(parent)!].parentId) {
        latest = Math.min(latest, rows[byId.get(parent)!].deadline?.getTime() ?? Infinity)
      }
    }

    const candidates: Interval[] = []
    const start = +edit.start
    const end = +edit.end
    if (blocked.busy) {
      const calendars = taskResourceIds(moving).map(id => hours?.get(id)).filter(item => item !== undefined)
      candidates.push(...placements(edit, blocked.busy, earliest, latest, snap, calendars))
    } else {
      const { load } = blocked
      for (const [i, task] of rows.entries()) {
        if (task.milestone || (i !== index && task === tasks[i])) continue
        const ids = taskResourceIds(task)
        if (!ids.some(id => load.get(id)?.conflict)) continue
        // An alternative slot can hit a different resource, even one that
        // wasn't over capacity at the proposed time. Search their joint gaps.
        const constraints = new Map<string, number>()
        for (const id of ids) {
          const resource = load.get(id)
          if (!resource) continue
          if (!Number.isInteger(resource.limit) || resource.limit < 1) return null
          if (resource.peak >= resource.limit) constraints.set(id, resource.limit)
        }
        const busy = saturatedResourceRanges(rows, constraints, task.id, reservations)
        if (i === index) {
          const calendars = ids.map(id => hours?.get(id)).filter(item => item !== undefined)
          candidates.push(...placements(edit, busy, earliest, latest, snap, calendars))
        } else {
          // A successor on another resource may be the only conflicting bar.
          // Translate its free boundaries back to the edited bar. Replanning
          // below accounts for slack, parent bounds and other moving tasks.
          for (const range of busy) {
            for (const shift of [range.start - +task.end, range.end - +task.start]) {
              if (edit.part === 'right') {
                if (shift < 0 && end + shift > start) candidates.push({ start, end: end + shift })
              } else if (edit.part === 'left') {
                if (shift > 0 && start + shift < end) candidates.push({ start: start + shift, end })
              } else candidates.push({ start: start + shift, end: end + shift })
            }
          }
        }
      }
    }

    // Prefer a complete move even when a smaller opening is closer. Break
    // distance ties towards the earlier slot to keep repeated drags stable.
    const shortened = (slot: Interval) => Number(slot.end - slot.start < end - start)
    const distance = (slot: Interval) => Math.abs(slot.start - start) + Math.abs(slot.end - end)
    candidates.sort((a, b) => shortened(a) - shortened(b) || distance(a) - distance(b) || a.start - b.start)
    for (const slot of candidates) {
      if (slot.start === start && slot.end === end) continue
      const next = propose({ ...edit, start: new Date(slot.start), end: new Date(slot.end) })
      if (!next || !fitsShifts(next)) continue
      if (!conflict(next, index)) return next
    }
    return null
  }

  let previous: { edit: TaskEdit | null; auto: boolean; snap: Snap; rows: readonly T[] | null } | undefined
  return (edit: TaskEdit | null, auto: boolean, snap: Snap): readonly T[] | null => {
    if (previous && auto === previous.auto && sameEdit(edit, previous.edit) && sameSnap(snap, previous.snap)) return previous.rows
    const rows = calculate(edit, auto, snap)
    previous = { edit, auto, snap, rows }
    return rows
  }
}
