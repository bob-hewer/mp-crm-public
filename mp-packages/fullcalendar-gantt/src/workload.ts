import type { GanttTask } from './model'

type Assignment = Pick<GanttTask, 'id' | 'start' | 'end' | 'milestone' | 'assignee'>
type Load = { peak: number; limit: number; conflict: boolean }
type Endpoints = { starts: number[]; ends: number[] }

const chronological = (a: number, b: number) => a - b

function collect(tasks: readonly Assignment[], buckets: ReadonlyMap<string, Endpoints>, excludeId?: string) {
  for (const task of tasks) {
    if (task.assignee === undefined || task.milestone || task.id === excludeId) continue
    const bucket = buckets.get(task.assignee)
    if (!bucket) continue
    const start = +task.start
    const end = +task.end
    if (!(start < end)) continue
    bucket.starts.push(start)
    bucket.ends.push(end)
  }
  for (const { starts, ends } of buckets.values()) {
    starts.sort(chronological)
    ends.sort(chronological)
  }
}

/** Count simultaneous tasks across the full plan, including assigned parents. */
export function workload(tasks: readonly Assignment[], limits: ReadonlyMap<string, number>): ReadonlyMap<string, Load> {
  const intervals = new Map<string, Endpoints & { limit: number }>()
  for (const [id, limit] of limits) intervals.set(id, { starts: [], ends: [], limit })
  collect(tasks, intervals)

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
export function saturatedRanges(tasks: readonly Assignment[], assignee: string, limit: number, excludeId: string) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('WIP limit must be a positive integer')
  const ranges: { start: number; end: number }[] = []
  const starts: number[] = []
  const ends: number[] = []
  collect(tasks, new Map([[assignee, { starts, ends }]]), excludeId)

  // After i finishes, saturation requires i + limit starts. That span
  // lasts at least until the next finish. Merge touching spans as we go.
  for (let i = 0; i + limit <= starts.length; i++) {
    const start = starts[i + limit - 1]
    const end = ends[i]
    if (start >= end) continue
    const previous = ranges.at(-1)
    if (previous && start <= previous.end) previous.end = end
    else ranges.push({ start, end })
  }
  return ranges
}
