import { addSnaps, type TimeAxis } from './layout'
import type { GanttTask } from './model'

type PlanningMode = false | TimeAxis['snapDuration']
type ScheduledTask = Pick<GanttTask, 'id' | 'start' | 'end' | 'milestone' | 'parentId' | 'predecessors' | 'deadline'>
export type ScheduleEdit = Pick<ScheduledTask, 'id' | 'start' | 'end' | 'deadline'>

// Children contribute to parent bounds, so visit each parent after its
// children as well as after its own predecessors. Compile once per snapshot.
function graph(tasks: readonly ScheduledTask[], byId: ReadonlyMap<string, number>) {
  const parent = tasks.map(() => -1)
  const predecessors: number[][] = tasks.map(() => [])
  const outgoing: number[][] = tasks.map(() => [])
  const remaining = tasks.map(() => 0)
  for (let i = 0; i < tasks.length; i++) {
    const parentId = tasks[i].parentId
    if (parentId !== undefined) {
      const owner = byId.get(parentId)
      if (owner === undefined) return null
      parent[i] = owner
      outgoing[i].push(owner)
      remaining[owner]++
    }
    for (const id of tasks[i].predecessors ?? []) {
      const before = byId.get(id)
      if (before === undefined) return null
      predecessors[i].push(before)
      outgoing[before].push(i)
      remaining[i]++
    }
  }

  const order: number[] = []
  const descendants: number[][] = tasks.map(() => [])
  for (let i = 0; i < tasks.length; i++) if (!remaining[i]) order.push(i)
  for (const i of order) {
    const owner = parent[i]
    if (owner >= 0) {
      descendants[owner].push(i)
      for (const child of descendants[i]) descendants[owner].push(child)
    }
    for (const next of outgoing[i]) if (--remaining[next] === 0) order.push(next)
  }
  if (order.length !== tasks.length) return null
  return { order, descendants, predecessors, parent }
}

type Graph = NonNullable<ReturnType<typeof graph>>

// A drag may only consume the gap before the first child. Once that gap
// closes, translate the entire subtree by the same elapsed time.
function fitChildren(
  children: readonly number[], start: number[], end: number[], i: number, oldStart: number, oldEnd: number,
) {
  if (!children.length) return
  if (start[i] !== oldStart) {
    let first = start[i]
    for (const child of children) first = Math.min(first, start[child])
    const shift = start[i] - first
    if (shift > 0) {
      for (const child of children) {
        start[child] += shift
        end[child] += shift
      }
    }
  }
  if (end[i] >= oldEnd) return
  for (const child of children) {
    if (start[child] >= end[i]) {
      // A point stays a point. An interval wholly beyond the new end
      // takes the parent's available window, which may itself be zero.
      start[child] = start[child] === end[child] ? end[i] : start[i]
    }
    end[child] = Math.min(end[child], end[i])
  }
}

function propagate(
  { order, descendants, predecessors, parent }: Graph, start: number[], end: number[], due: number[],
) {
  // An inherited deadline is a cap, not an instruction to create a new
  // deadline on a descendant which did not have one.
  const cap = due.slice()
  for (let k = order.length - 1; k >= 0; k--) {
    const i = order[k]
    const owner = parent[i]
    if (owner < 0) continue
    cap[i] = Math.min(cap[i], cap[owner])
    if (due[i] !== Infinity) due[i] = cap[i]
  }

  // Moving a parent may shift a child that already supplied a predecessor
  // finish in this pass. Iterate to stability, rejecting incompatible plans.
  for (let pass = 0; pass <= order.length; pass++) {
    let shifted = false
    for (const i of order) {
      const oldStart = start[i]
      const oldEnd = end[i]
      let earliest = oldStart
      for (const previous of predecessors[i]) earliest = Math.max(earliest, end[previous])
      if (earliest > cap[i]) return false
      start[i] = earliest
      end[i] = Math.min(earliest + (oldEnd - oldStart), cap[i])
      if (earliest !== oldStart) {
        fitChildren(descendants[i], start, end, i, oldStart, oldEnd)
        shifted = true
      }
      // Parent bounds expand monotonically. A raw drag position before a
      // predecessor's finish must never become part of the parent interval.
      const owner = parent[i]
      if (owner >= 0) {
        start[owner] = Math.min(start[owner], start[i])
        end[owner] = Math.max(end[owner], end[i])
      }
    }
    if (!shifted) return true
  }
  return false
}

/**
 * Each preview starts from the same immutable rows, even if a previous snap
 * shortened a successor. Pass the current snap for auto-scheduling or false
 * for manual mode. A null edit reconciles a new link or enables planning.
 * An impossible proposal returns null and never changes the original rows.
 */
export function createSchedule<T extends ScheduledTask>(tasks: readonly T[]) {
  const byId = new Map(tasks.map((task, i) => [task.id, i]))
  const links = graph(tasks, byId)
  const starts = tasks.map(t => +t.start)
  const ends = tasks.map(t => +t.end)
  const deadlines = tasks.map(t => t.deadline ? +t.deadline : Infinity)
  const valid = byId.size === tasks.length && tasks.every((_, i) =>
    Number.isFinite(starts[i]) && Number.isFinite(ends[i]) && starts[i] <= ends[i] && !Number.isNaN(deadlines[i]))

  function calculate(i: number, from: number, to: number, deadline: number, auto: PlanningMode): readonly T[] | null {
    if (!valid || Number.isNaN(deadline)) return null
    if (i >= 0 && (!Number.isFinite(from) || !Number.isFinite(to) || from > to)) return null
    if (!auto) {
      if (i < 0) return tasks
      if (to > deadline) return null
      if (starts[i] === from && ends[i] === to && deadlines[i] === deadline) return tasks
      const result = tasks.slice()
      result[i] = updated(i, from, to, deadline)
      return result
    }
    if (!links) return null

    const start = starts.slice()
    const end = ends.slice()
    const due = deadlines.slice()
    if (i >= 0) {
      start[i] = from
      end[i] = to
      due[i] = deadline
      fitChildren(links.descendants[i], start, end, i, starts[i], ends[i])
    }
    if (!propagate(links, start, end, due)) return null

    let result: T[] | undefined
    for (let j = 0; j < tasks.length; j++) {
      if (starts[j] === start[j] && ends[j] === end[j] && deadlines[j] === due[j]) continue
      // Only a deliberate resize may turn a bar into a point. Preserve
      // shorter originals on coarse grids, and count real months and DST.
      const duration = j === i ? to - from : ends[j] - starts[j]
      if (end[j] - start[j] < duration && end[j] < +addSnaps(new Date(start[j]), 1, auto)) return null
      result ??= tasks.slice()
      result[j] = updated(j, start[j], end[j], due[j])
    }
    return result ?? tasks
  }

  function updated(i: number, start: number, end: number, due: number): T {
    return {
      ...tasks[i], start: new Date(start), end: new Date(end), milestone: start === end,
      ...(start === end ? { deadline: undefined } : due !== deadlines[i] ? { deadline: new Date(due) } : {}),
    }
  }

  // Scheduler can ask about the same snap for hit testing, painting and drop.
  let previous: { i: number; from: number; to: number; due: number; auto: PlanningMode; rows: readonly T[] | null } | undefined
  return (edit: ScheduleEdit | null, auto: PlanningMode) => {
    const i = edit ? byId.get(edit.id) : -1
    if (i === undefined) return null
    const from = edit ? +edit.start : 0
    const to = edit ? +edit.end : 0
    const due = edit?.deadline ? +edit.deadline : deadlines[i] ?? Infinity
    if (previous && previous.i === i && previous.from === from && previous.to === to
      && previous.due === due && previous.auto === auto) return previous.rows
    const rows = calculate(i, from, to, due, auto)
    previous = { i, from, to, due, auto, rows }
    return rows
  }
}
