import { taskResourceIds, type GanttTask } from './model'

type Interval = Pick<GanttTask, 'start' | 'end' | 'milestone' | 'assignee' | 'additionalResourceIds'>
type Assignment = Interval & { id: string }
export type Reservation = Interval & { assignee: string }
/** Weekly windows in the calendar's local time. Sunday is day zero in Scheduler. */
export type WorkingHours = {
  shifts: readonly { daysOfWeek: number[]; startMinute: number; endMinute: number }[]
  allowOvertime?: boolean
}

/** A partial overlap is sufficient. Both the shift and the booking exclude
 * their end, so touching a shift boundary alone does not count. */
export function canPlaceDuring(start: Date, end: Date, hours?: WorkingHours): boolean {
  if (!(start < end)) return false
  if (!hours?.shifts.length || hours.allowOvertime) return true
  const day = new Date(start)
  day.setHours(0, 0, 0, 0)
  // Include the first partial day and at most one more weekly cycle.
  // Use local wall-clock minutes, not elapsed minutes from midnight.
  for (let i = 0; i <= 7 && day < end; i++, day.setDate(day.getDate() + 1)) {
    for (const shift of hours.shifts) {
      if (!shift.daysOfWeek.includes(day.getDay())) continue
      const from = new Date(day).setHours(0, shift.startMinute)
      const to = new Date(day).setHours(0, shift.endMinute)
      if (from < to && from < +end && +start < to) return true
    }
  }
  return false
}

type Load = { peak: number; limit: number; conflict: boolean }
type Endpoints = { starts: number[]; ends: number[] }

const chronological = (a: number, b: number) => a - b

function collect(tasks: readonly Assignment[], reservations: readonly Reservation[],
  buckets: ReadonlyMap<string, Endpoints>, excludeId?: string) {
  function occupy(id: string, task: Interval) {
    const bucket = buckets.get(id)
    if (!bucket) return
    bucket.starts.push(+task.start)
    bucket.ends.push(+task.end)
  }
  function add(task: Interval) {
    if (task.milestone || !(task.start < task.end)) return
    // Keep the common case allocation-free in the full-snapshot sweep.
    if (!task.additionalResourceIds?.length) {
      if (task.assignee !== undefined) occupy(task.assignee, task)
      return
    }
    for (const id of taskResourceIds(task)) occupy(id, task)
  }
  for (const task of tasks) if (task.id !== excludeId) add(task)
  // IDs in other lists need not be unique within the editable list.
  for (const reservation of reservations) add(reservation)
  for (const { starts, ends } of buckets.values()) {
    starts.sort(chronological)
    ends.sort(chronological)
  }
}

/** Count simultaneous tasks across the full plan, including assigned parents. */
export function workload(tasks: readonly Assignment[], limits: ReadonlyMap<string, number>,
  reservations: readonly Reservation[] = []): ReadonlyMap<string, Load> {
  const intervals = new Map<string, Endpoints & { limit: number }>()
  for (const [id, limit] of limits) intervals.set(id, { starts: [], ends: [], limit })
  collect(tasks, reservations, intervals)

  const result = new Map<string, Load>()
  for (const [id, { starts, ends, limit }] of intervals) {
    let peak = 0
    let finished = 0
    for (let i = 0; i < starts.length; i++) {
      // Intervals are half-open. Release all finishes at this instant before
      // counting the next start, even when several tasks change together.
      while (ends[finished] <= starts[i]) finished++
      peak = Math.max(peak, i + 1 - finished)
    }
    result.set(id, { peak, limit, conflict: peak > limit })
  }
  return result
}

/** Busy intervals in epoch milliseconds, excluding the task being dragged. */
export function saturatedRanges(tasks: readonly Assignment[], assignee: string, limit: number, excludeId: string,
  reservations: readonly Reservation[] = []) {
  return saturatedResourceRanges(tasks, new Map([[assignee, limit]]), excludeId, reservations)
}

/** A slot is blocked if any of the task's resources has reached capacity. */
export function saturatedResourceRanges(tasks: readonly Assignment[], limits: ReadonlyMap<string, number>, excludeId: string,
  reservations: readonly Reservation[]) {
  const buckets = new Map<string, Endpoints>()
  for (const [id, limit] of limits) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Concurrency limit must be a positive integer')
    buckets.set(id, { starts: [], ends: [] })
  }
  collect(tasks, reservations, buckets, excludeId)
  const ranges: { start: number; end: number }[] = []
  for (const [id, limit] of limits) {
    const { starts, ends } = buckets.get(id)!
    // After i finishes, saturation requires i + limit starts. Merge the
    // sorted spans on this lane before combining them with other lanes.
    let previous: (typeof ranges)[number] | undefined
    for (let i = 0; i + limit <= starts.length; i++) {
      const start = starts[i + limit - 1]
      const end = ends[i]
      if (start >= end) continue
      if (previous && start <= previous.end) previous.end = end
      else {
        previous = { start, end }
        ranges.push(previous)
      }
    }
  }
  if (limits.size <= 1) return ranges
  ranges.sort((a, b) => a.start - b.start)
  const merged: typeof ranges = []
  for (const range of ranges) {
    const previous = merged.at(-1)
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end)
    else merged.push(range)
  }
  return merged
}
