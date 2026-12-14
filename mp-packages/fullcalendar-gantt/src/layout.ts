import { addDays, addMilliseconds, addMonths, addYears } from 'date-fns'
import type { GanttTask } from './model'

// The Scheduler builds this projection in the same render as its ResourceLane
// elements. All x positions are relative to its current horizontal clip.
export interface TimeAxis {
  width: number
  minWidth: number
  snapDuration: { days: number; months: number; years: number; milliseconds: number }
  snapWidth: number
  start: Date
  end: Date
  project: (date: Date) => number
}

export type Row = {
  id: string
  top: number
  height: number
}
export type Point = { x: number; y: number }
export type Side = 'start' | 'finish'

export function projectTask(task: GanttTask, row: Row, axis: TimeAxis) {
  const y = row.top + row.height / 2
  const start = axis.project(task.start)
  const end = task.milestone ? start : axis.project(task.end)
  const visible = (date: Date, x: number) =>
    date >= axis.start && date < axis.end && x >= 0 && x < axis.width
  const diamond = task.milestone && visible(task.start, start)
  const bar = !task.milestone && task.start < axis.end && task.end > axis.start && end > 0 && start < axis.width
  // The date of the deadline is independent of the minimum clickable bar width.
  const right = Math.max(end, Math.max(0, start) + axis.minWidth)
  // Centre the 14px port just beyond the nominal 28px diamond. The
  // extra half-pixel at each tip is an optical adjustment only.
  const portOffset = diamond ? 21 : 7
  const startX = start - portOffset
  const deadlineX = !task.milestone && task.deadline ? axis.project(task.deadline) : undefined
  // Leave the connection handle clear of the deadline on more compressed scales.
  const finishX = diamond ? start + portOffset : deadlineX != null && deadlineX >= right && deadlineX < right + 13
    ? deadlineX + 7 : right + 7
  const deadline = task.deadline && deadlineX != null && task.deadline >= axis.start &&
    task.start < axis.end && start < axis.width && deadlineX >= 0
    ? {
        left: Math.max(0, start),
        right: Math.min(deadlineX, axis.width),
        line: visible(task.deadline, deadlineX),
        tight: !diamond && deadlineX - right < 6,
      } : null
  return {
    task, y, deadline,
    bar: bar ? { left: Math.max(0, start), width: Math.min(axis.width, right) - Math.max(0, start) } : null,
    top: row.top, bottom: row.top + row.height, diamond: diamond ? start : null,
    // A clipped port can disappear while the bar still blocks a link.
    obstacle: bar || diamond ? { left: startX - 9, right: finishX + 9 } : null,
    start: (diamond || (bar && visible(task.start, start))) && startX >= 0 ? { x: startX, y } : null,
    finish: (diamond || (bar && task.end <= axis.end)) && finishX < axis.width ? { x: finishX, y } : null,
  }
}

type Position = ReturnType<typeof projectTask>

type TaskIndex = {
  byId: (id: string) => GanttTask | undefined
  successors: ReadonlyMap<string, readonly string[]>
}

export function taskIndex(tasks: readonly GanttTask[]) {
  const offsets = new Map(tasks.map((task, i) => [task.id, i]))
  const successors = new Map<string, string[]>()
  for (const task of tasks) {
    for (const id of task.predecessors ?? []) {
      const list = successors.get(id)
      if (list) list.push(task.id)
      else successors.set(id, [task.id])
    }
  }
  // Proposals replace dates in place in the row order. Keep the same
  // topology and look up only mounted rows and their neighbours per snap.
  return (snapshot: readonly GanttTask[]): TaskIndex => ({
    successors,
    byId(id: string) {
      const i = offsets.get(id)
      return i == null ? undefined : snapshot[i]
    },
  })
}

// Look up only neighbours of mounted ports. The native row offsets also cover
// virtual rows, whereas descendants of collapsed phases have no offset.
export function connectedEdges(
  positions: Map<string, Position>, index: TaskIndex, axis: TimeAxis,
  rowTops: ReadonlyMap<string, number>, rowHeights: ReadonlyMap<string, number>,
) {
  const edges: { from: GanttTask; to: GanttTask; finish: Point; start: Point }[] = []
  function endpoint(id: string, side: Side) {
    const local = positions.get(id)?.[side]
    if (local) return local
    const task = index.byId(id)
    const top = rowTops.get(id)
    if (!task || top == null) return
    const date = side === 'finish' ? task.end : task.start
    const x = axis.project(date)
    const y = top + (rowHeights.get(id) ?? 0) / 2
    if (date < axis.start || x <= 0) return { x: -24, y }
    // Calendar fractions may land a floating-point rounding error inside the clip.
    if (date >= axis.end || x >= axis.width - 1e-6) return { x: axis.width + 24, y }
    return { x: x + (side === 'finish' ? 7 : -7), y }
  }
  for (const { task, start, finish } of positions.values()) {
    if (start) {
      for (const id of task.predecessors ?? []) {
        const previous = endpoint(id, 'finish')
        const from = index.byId(id)
        if (previous && from) edges.push({ from, to: task, finish: previous, start })
      }
    }
    if (finish) {
      for (const id of index.successors.get(task.id) ?? []) {
        if (positions.get(id)?.start) continue // Already emitted by the visible successor.
        const next = endpoint(id, 'start')
        const to = index.byId(id)
        if (next && to) edges.push({ from: task, to, finish, start: next })
      }
    }
  }
  return edges
}

// Round only bends. The two straight end segments keep the marker horizontal.
function roundedPath(points: Point[]) {
  let d = `M${points[0].x},${points[0].y}`
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]
    const prev = points[i - 1]
    const next = points[i + 1]
    const radius = Math.min(4, (Math.abs(prev.x - p.x) + Math.abs(prev.y - p.y)) / 2,
      (Math.abs(next.x - p.x) + Math.abs(next.y - p.y)) / 2)
    d += ` L${p.x + Math.sign(prev.x - p.x) * radius},${p.y + Math.sign(prev.y - p.y) * radius}`
    d += ` Q${p.x},${p.y} ${p.x + Math.sign(next.x - p.x) * radius},${p.y + Math.sign(next.y - p.y) * radius}`
  }
  const last = points[points.length - 1]
  return d + ` L${last.x},${last.y}`
}

// A vertical run can stay at the same x until a bar obstructs it. At that
// point only the two nearest clear edges matter. Any extra horizontal travel
// can wait until the next row. Retain the cheapest path reaching each edge.
export function dependencyRoute(from: Point, to: Point, rows: readonly Position[]) {
  const start = { x: from.x + 3, y: from.y }
  const end = { x: to.x - 4, y: to.y }
  const exit = start.x + 9
  const entry = end.x - 9
  const down = start.y < end.y
  let firstGap: number | undefined
  let lastGap = (start.y + end.y) / 2
  let entryClear = true
  const routes = new Map<number, { distance: number; turns: Point[] }>()
  routes.set(exit, { distance: 0, turns: [] })
  for (let i = 0; i < rows.length; i++) {
    const row = rows[down ? i : rows.length - 1 - i]
    if (row.y <= Math.min(start.y, end.y) || row.y >= Math.max(start.y, end.y)) continue
    const y = down ? row.top : row.bottom
    firstGap ??= y
    lastGap = down ? row.bottom : row.top
    if (!row.obstacle) continue
    const { left, right } = row.obstacle
    if (left < entry && entry < right) entryClear = false
    for (const [x, route] of routes) {
      if (x <= left || x >= right) continue
      routes.delete(x)
      for (const edge of [left, right]) {
        const distance = route.distance + Math.abs(x - edge)
        const previous = routes.get(edge)
        if (!previous || distance < previous.distance) {
          routes.set(edge, { distance, turns: [...route.turns, { x, y }, { x: edge, y }] })
        }
      }
    }
  }
  const points = [start, { x: exit, y: start.y }]
  // Share the first vertical run. When the entry is clear, turn once
  // immediately below (or above) the source instead of zigzagging later.
  if (firstGap != null && entryClear && (entry < exit || routes.get(exit)?.distance !== 0)) {
    return [...points, { x: exit, y: firstGap }, { x: entry, y: firstGap }, { x: entry, y: end.y }, end]
  }
  // All routes have equal vertical length. Include the final approach to
  // the arrowhead and prefer the left side when distances are equal.
  let shortest = Infinity
  let lane = exit
  for (const [x, route] of routes) {
    const total = route.distance + Math.abs(x - entry)
    if (total < shortest || (total === shortest && x < lane)) {
      lane = x
      shortest = total
    }
  }
  points.push(...routes.get(lane)!.turns)
  if (lane > entry) points.push({ x: lane, y: lastGap }, { x: entry, y: lastGap }, { x: entry, y: end.y })
  else points.push({ x: lane, y: end.y })
  points.push(end)
  return points
}

export function dependencyPath(from: Point, to: Point, rows: readonly Position[]) {
  return roundedPath(dependencyRoute(from, to, rows))
}

export function movePoint(
  date: Date, distance: number, axis: Pick<TimeAxis, 'snapDuration' | 'snapWidth' | 'start' | 'end'>,
) {
  const steps = Math.round(distance / axis.snapWidth)
  if (!steps) return date
  // Shift from the original point, not the start of its slot. Calendar units
  // preserve local time across DST, while sub-day steps measure elapsed time.
  const target = addSnaps(date, steps, axis.snapDuration)
  return target >= axis.start && target < axis.end ? target : null
}

export function addSnaps(date: Date, steps: number, snap: TimeAxis['snapDuration']) {
  const { years, months, days, milliseconds } = snap
  if (years) date = addYears(date, steps * years)
  if (months) date = addMonths(date, steps * months)
  if (days) date = addDays(date, steps * days)
  if (milliseconds) date = addMilliseconds(date, steps * milliseconds)
  return date
}
