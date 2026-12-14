import type { GanttTask } from './model'

// The Scheduler builds this projection in the same render as its ResourceLane
// elements. All x positions are relative to its current horizontal clip.
export interface TimeAxis {
  width: number
  minWidth: number
  timed: boolean
  start: Date
  end: Date
  project: (date: Date) => number
  snap: (x: number) => Date | null
}

export type Row = { id: string; top: number; height: number }
export type Point = { x: number; y: number }
export type Side = 'start' | 'finish'

export function projectTask(task: GanttTask, row: Row, axis: TimeAxis) {
  const y = row.top + row.height / 2
  const start = axis.project(task.start)
  const end = axis.project(task.end)
  const visible = (date: Date, x: number) =>
    date >= axis.start && date < axis.end && x >= 0 && x < axis.width
  const diamond = task.milestone && visible(task.start, start)
  const bar = !task.milestone && task.start < axis.end && task.end > axis.start && end > 0 && start < axis.width
  // The date of the deadline is independent of the minimum clickable bar width.
  const right = Math.max(end, Math.max(0, start) + axis.minWidth)
  const startX = diamond ? start - 14 : start - 7
  const deadlineX = task.deadline && axis.project(task.deadline)
  // Leave the connection handle clear of the deadline on more compressed scales.
  const finishX = diamond ? start + 14 : deadlineX != null && deadlineX >= right && deadlineX < right + 13
    ? deadlineX + 7 : right + 7
  const deadline = task.deadline && deadlineX != null && task.deadline >= axis.start &&
    task.end < axis.end && end < axis.width && deadlineX >= 0
    ? {
        left: Math.max(0, end),
        right: Math.min(deadlineX, axis.width),
        line: visible(task.deadline, deadlineX),
      } : null
  return {
    task, y, deadline, top: row.top, bottom: row.top + row.height, diamond: diamond ? start : null,
    start: (diamond || (bar && visible(task.start, start))) && startX >= 0 ? { x: startX, y } : null,
    finish: (diamond || (bar && task.end <= axis.end)) && finishX < axis.width ? { x: finishX, y } : null,
  }
}

type Position = ReturnType<typeof projectTask>

export function dependencyPath(from: Point, to: Point, rows: Position[]) {
  const x = from.x + 3
  const end = to.x - 4
  const mid = (x + end) / 2
  // On longer links, leave room for every intervening bar. Turn in the gap
  // before the destination rather than crossing a task or its resize handle.
  const down = from.y < to.y
  const between = rows.filter(row => row.y > Math.min(from.y, to.y) && row.y < Math.max(from.y, to.y))
  const clear = between.reduce((edge, row) => Math.max(edge, row.finish?.x ?? 0), x)
  if (end - x >= 18 && mid > clear + 6) return `M${x},${from.y} H${mid} V${to.y} H${end}`
  const turn = down ? between.at(-1)?.bottom : between[0]?.top
  const y = turn ?? (from.y + to.y) / 2
  return `M${x},${from.y} H${clear + 9} V${y} H${end - 9} V${to.y} H${end}`
}

export function movePoint(date: Date, x: number, axis: TimeAxis) {
  const target = axis.snap(x)
  if (!target || axis.timed) return target
  // A move by day retains wall-clock time, including over DST boundaries.
  target.setHours(date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds())
  return target
}
