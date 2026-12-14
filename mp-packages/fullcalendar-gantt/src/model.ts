import type { ReactNode } from 'react'

export interface GanttTask {
  id: string
  title: string
  color: string
  start: Date
  end: Date
  milestone?: boolean
  deadline?: Date
  predecessors?: readonly string[]
}

export interface GanttConfig {
  tasks: readonly GanttTask[]
  onOpen: (id: string) => void
  onMoveMilestone: (id: string, date: Date) => void
  onToggleDependency: (from: string, to: string) => void
  renderRemove: (label: string, remove: () => void) => ReactNode
  labels: {
    dependency: (fromTitle: string, toTitle: string) => string
    milestone: (title: string) => string
    deadline: (title: string, date: Date) => string
    start: (title: string) => string
    finish: (title: string) => string
    remove: (fromTitle: string, toTitle: string) => string
    invalid: string
  }
}

// A scheduling preview can check the visible graph. The server still owns the
// complete graph, permissions and resource reservations.
export function canSchedule(tasks: readonly GanttTask[], id: string, start: Date, end: Date) {
  const task = tasks.find(item => item.id === id)
  if (!task || !Number.isFinite(+start) || !Number.isFinite(+end)) return false
  if (task.milestone ? +start !== +end : start >= end) return false
  if (task.deadline && end > task.deadline) return false
  return tasks.every(other => {
    if (task.predecessors?.includes(other.id) && start < other.end) return false
    if (other.predecessors?.includes(id) && end > other.start) return false
    return true
  })
}

export function canConnect(tasks: readonly GanttTask[], from: string, to: string) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const before = byId.get(from)
  const after = byId.get(to)
  if (!before || !after || from === to || after.predecessors?.includes(from)) return false
  if (before.end > after.start) return false

  // Equal-time milestones can form a cycle even when all dates are ordered.
  const pending = [from]
  const seen = new Set<string>()
  while (pending.length) {
    const id = pending.pop()!
    if (id === to) return false
    if (seen.has(id)) continue
    seen.add(id)
    for (const parent of byId.get(id)?.predecessors ?? []) pending.push(parent)
  }
  return true
}
