import { addSnaps, type TimeAxis } from './layout'
import type { GanttTask, TaskEdit } from './model'
import { createSchedule } from './schedule'
import { canPlaceDuring, saturatedRanges, workload, type Reservation, type WorkingHours } from './workload'

type Snap = TimeAxis['snapDuration']
type Interval = { start: number; end: number }

function sameEdit(a: TaskEdit | null, b: TaskEdit | null) {
  return a === b || !!(a && b && a.id === b.id && a.assignee === b.assignee && a.part === b.part
    && +a.start === +b.start && +a.end === +b.end && a.deadline?.getTime() === b.deadline?.getTime())
}

function sameSnap(a: Snap, b: Snap) {
  return a === b || (a.years === b.years && a.months === b.months && a.days === b.days && a.milliseconds === b.milliseconds)
}

// Work in elapsed time for moving bars, but keep a real calendar snap when
// forced to shorten one. Touching a busy interval's endpoint is legal.
function placements(
  edit: TaskEdit, busy: readonly Interval[], earliest: number, latest: number, snap: Snap,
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

/** Apply capacity to a complete schedule, including descendants and tasks
 * shifted by dependencies. Each trial starts from the same immutable plan. */
export function createCapacitySchedule<T extends GanttTask>(
  tasks: readonly T[], limits: ReadonlyMap<string, number>, reservations: readonly Reservation[] = [],
  hours?: ReadonlyMap<string, WorkingHours>,
) {
  const schedule = createSchedule(tasks)
  const byId = new Map(tasks.map((task, i) => [task.id, i]))

  function fitsShifts(rows: readonly T[]) {
    if (!hours?.size) return true
    return rows.every((task, i) => {
      if (!task.assignee || task.milestone || +task.start === +task.end) return true
      // An existing booking may predate a shift change. Validate only the
      // placements affected by this edit, including indirect rescheduling.
      const prior = tasks[i]
      if (task === prior || (task.assignee === prior.assignee && +task.start === +prior.start && +task.end === +prior.end)) return true
      return canPlaceDuring(task.start, task.end, hours.get(task.assignee))
    })
  }

  function calculate(edit: TaskEdit | null, auto: boolean, snap: Snap): readonly T[] | null {
    const index = edit ? byId.get(edit.id) : undefined
    function propose(input: TaskEdit | null) {
      const rows = schedule(input, auto ? snap : false)
      if (!rows || index === undefined || input?.assignee === undefined || input.assignee === rows[index].assignee) return rows
      const assigned = rows.slice()
      assigned[index] = { ...assigned[index], assignee: input.assignee }
      return assigned
    }

    const rows = propose(edit)
    if (!rows) return null
    if (!limits.size) return fitsShifts(rows) ? rows : null
    const load = workload(rows, limits, reservations)
    if (![...load.values()].some(entry => entry.conflict)) return fitsShifts(rows) ? rows : null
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
    for (const [i, task] of rows.entries()) {
      if (task.assignee === undefined || task.milestone || (i !== index && task === tasks[i])) continue
      const resource = load.get(task.assignee)
      if (!resource?.conflict) continue
      if (!Number.isInteger(resource.limit) || resource.limit < 1) return null
      const busy = saturatedRanges(rows, task.assignee, resource.limit, task.id, reservations)
      if (i === index) {
        candidates.push(...placements(edit, busy, earliest, latest, snap))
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

    // Prefer a complete move even when a smaller opening is closer. Break
    // distance ties towards the earlier slot to keep repeated drags stable.
    const shortened = (slot: Interval) => Number(slot.end - slot.start < end - start)
    const distance = (slot: Interval) => Math.abs(slot.start - start) + Math.abs(slot.end - end)
    candidates.sort((a, b) => shortened(a) - shortened(b) || distance(a) - distance(b) || a.start - b.start)
    for (const slot of candidates) {
      if (slot.start === start && slot.end === end) continue
      const next = propose({ ...edit, start: new Date(slot.start), end: new Date(slot.end) })
      if (next && fitsShifts(next) && ![...workload(next, limits, reservations).values()].some(entry => entry.conflict)) return next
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
