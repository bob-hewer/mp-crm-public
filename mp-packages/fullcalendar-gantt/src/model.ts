import type { TimeAxis } from './layout'
import type { ReactNode } from 'react'
import type { ScheduleEdit } from './schedule'

export interface GanttTask {
  id: string
  title: string
  parentId?: string
  color: string
  assignee?: string
  additionalResourceIds?: readonly string[]
  start: Date
  end: Date
  milestone?: boolean
  deadline?: Date
  predecessors?: readonly string[]
}

/** The primary assignee and any other lanes share a single interval. */
export function taskResourceIds({ assignee, additionalResourceIds }: Pick<GanttTask, 'assignee' | 'additionalResourceIds'>) {
  const primary = assignee === undefined ? [] : [assignee]
  return additionalResourceIds?.length ? [...new Set([...primary, ...additionalResourceIds])] : primary
}

export const maxTaskDepth = 4

// Validate the flat row source once before Scheduler expands its tree. A missing
// parent would silently hide the task. The depth bound also stops cycles.
export function taskRows(tasks: readonly Pick<GanttTask, 'id' | 'title' | 'parentId'>[]) {
  const parents = new Map(tasks.map(task => [task.id, task.parentId]))
  if (parents.size !== tasks.length) throw new Error('Duplicate Gantt task ID')
  return tasks.map(({ id, title, parentId }, order) => {
    let depth = 1
    for (let parent = parentId; parent !== undefined; parent = parents.get(parent)) {
      if (!parents.has(parent)) throw new Error('Unknown Gantt parent ' + parent)
      if (++depth > maxTaskDepth) throw new RangeError('Gantt hierarchy exceeds ' + maxTaskDepth + ' levels')
    }
    // Scheduler stringifies an explicit undefined as the parent ID "undefined".
    return { id, title, parentId: parentId ?? '', order }
  })
}

export type TaskEdit = ScheduleEdit & {
  /** The target lane replaces sourceResourceId, or the primary assignee if omitted. */
  assignee?: string
  sourceResourceId?: string
  part?: 'move' | 'left' | 'right' | 'deadline'
}

export interface TaskDragConfig {
  tasks: readonly GanttTask[]
  autoSchedule: boolean
  onSnapChange: (duration: TimeAxis['snapDuration']) => void
  plan: (edit: TaskEdit) => readonly GanttTask[] | null
  onEdit: (edit: TaskEdit) => boolean
  onPreview?: (changes: readonly GanttTask[], proposal?: readonly GanttTask[]) => void
}

export interface GanttConfig extends TaskDragConfig {
  externalPreview?: readonly GanttTask[]
  onOpen: (id: string) => void
  onToggleDependency: (from: string, to: string) => boolean
  renderBar: (task: GanttTask) => ReactNode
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

// Time conflicts are handled separately by the selected planning mode.
// A parent's finish also depends on its children, including hidden rows.
function canAddEdge(tasks: readonly GanttTask[], from: string, to: string, kind: 'dependency' | 'parent') {
  const inputs = new Map(tasks.map(task => [task.id, [...(task.predecessors ?? [])]]))
  if (!inputs.has(from) || !inputs.has(to)) return false
  // A child may already be an explicit predecessor of its proposed parent.
  if (kind === 'dependency' && inputs.get(to)!.includes(from)) return false
  for (const task of tasks) {
    if (kind === 'parent' && task.id === from) continue
    if (task.parentId !== undefined) inputs.get(task.parentId)?.push(task.id)
  }
  const pending = [from]
  const seen = new Set<string>()
  while (pending.length) {
    const id = pending.pop()!
    if (id === to) return false
    if (seen.has(id)) continue
    seen.add(id)
    for (const input of inputs.get(id) ?? []) pending.push(input)
  }
  return true
}

export function canConnect(tasks: readonly GanttTask[], from: string, to: string) {
  return canAddEdge(tasks, from, to, 'dependency')
}

// The outline separately checks the depth of the entire moving branch.
export function canReparent(tasks: readonly GanttTask[], id: string, parentId?: string) {
  if (parentId === undefined) return tasks.some(task => task.id === id)
  return canAddEdge(tasks, id, parentId, 'parent')
}
