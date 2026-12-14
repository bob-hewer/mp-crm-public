import { maxTaskDepth, type GanttTask } from '@mp-crm/fullcalendar-gantt'
import type { RecordRow, RecordValues } from '../records'
import { color } from '../ui/order-theme'
import type { SharedBooking } from '../ui/calendar/AssignmentTimeline'
import type { Interval } from './calendar-model'
import { editableTaskField, type TaskChange } from './task-model'
import type { Schema } from './schema'

export type TaskRights = ReadonlyMap<string, { version: number; actions: readonly string[] }>
type Project = ReturnType<typeof ganttModel>
const bar = color({ palette: 'blue', shade: '500' })
const occupancy = color({ palette: 'slate', shade: '500' })

function visible(row: RecordRow, key: string) {
  return row.ruleStates?.[key]?.visible !== false
}

function value(row: RecordRow, key: string) {
  const raw = row.values[key]
  return visible(row, key) && typeof raw === 'string' && raw || undefined
}

function instant(row: RecordRow, key: string) {
  const raw = value(row, key)
  if (raw && Number.isFinite(Date.parse(raw))) return new Date(raw)
}

function related(row: RecordRow, field: string) {
  if (visible(row, field) && row.relationAccess?.[field]?.canOpen) return value(row, field + 'Id')
}

// Keep the full source separate from the scheduler's bounded tree. Hidden
// references and parents on later pages cannot safely be replaced as a set.
export function ganttModel(rows: readonly RecordRow[]) {
  const records = new Map(rows.map(row => [row.id, row]))
  const tasks: GanttTask[] = []
  const users = new Map<string, string>()
  const partialLinks = new Set<string>()
  const detached = new Set<string>()
  for (const row of records.values()) {
    const start = instant(row, 'start')
    const end = instant(row, 'end')
    const milestone = visible(row, 'milestone') && row.values.milestone === true
    if (!start || !end || (milestone ? +start !== +end : start >= end)) continue
    const assignee = related(row, 'assignee')
    if (assignee) users.set(assignee, value(row, 'assigneeName') ?? assignee)
    tasks.push({ id: row.id, title: value(row, 'name') ?? row.id, start, end, milestone, assignee,
      deadline: instant(row, 'deadline'), color: bar })
  }
  const known = new Set(tasks.map(task => task.id))
  for (const task of tasks) {
    const row = records.get(task.id)!
    const parent = related(row, 'parentTask')
    const ancestors = new Set([task.id])
    let id = parent
    while (id && known.has(id) && !ancestors.has(id) && ancestors.size < maxTaskDepth) {
      ancestors.add(id)
      id = related(records.get(id)!, 'parentTask')
    }
    if (id || !parent && (row.values.parentTaskId != null || row.values.parentTaskName != null)) detached.add(task.id)
    else if (parent) task.parentId = parent
    // The Go projection encodes a present nil collection as JSON null.
    const members = row.values.predecessors === null ? [] : row.values.predecessors
    if (!visible(row, 'predecessors') || !Array.isArray(members)) {
      partialLinks.add(task.id)
      continue
    }
    const ids = members.flatMap(item => item && typeof item === 'object' && !Array.isArray(item) &&
      item.canOpen === true && typeof item.id === 'string' && known.has(item.id) ? [item.id] : [])
    if (ids.length !== members.length) partialLinks.add(task.id)
    task.predecessors = ids
  }
  const incomplete = detached.size > 0 || partialLinks.size > 0
  return { tasks, users, records, incomplete, partialLinks, detached }
}

// Scheduler buffers many years at coarse zoom. Read the central period first,
// then let the user follow cursors and remaining batches explicitly.
export function occupancyWindows(range: Interval, ids: string[]) {
  const span = 366 * 86400000
  const midpoint = (+range.start + +range.end) / 2
  const ranges: Interval[] = []
  for (let start = +range.start; start < +range.end; start += span) {
    ranges.push({ start: new Date(start), end: new Date(Math.min(+range.end, start + span)) })
  }
  const distance = (period: Interval) => Math.max(+period.start - midpoint, midpoint - +period.end)
  ranges.sort((a, b) => distance(a) - distance(b))
  const groups: string[][] = []
  for (let i = 0; i < ids.length; i += 100) groups.push(ids.slice(i, i + 100))
  return ranges.flatMap(period => groups.map(ids => ({ ...period, ids })))
}

// The task endpoint edits assignees (User). Only rows representing a
// readable User are valid destinations. A room or device is a reservation.
export function resourceModel(project: Project, resources: RecordRow[], bookings: RecordRow[], text: (key: string) => string) {
  const users = new Map(project.users)
  const limits = new Map<string, number>()
  const lanes = new Map<string, string>()
  const choices = new Set<string>()
  const rows = resources.map(row => {
    const kind = value(row, 'kind')
    const person = kind === 'person' && related(row, 'contact')
    const id = person && !choices.has(person) ? person : 'resource:' + row.id
    const title = value(row, 'name') ?? row.id
    choices.add(id)
    lanes.set(row.id, id)
    if (person && id === person) users.set(person, value(row, 'contactName') ?? title)
    if (visible(row, 'capacity') && typeof row.values.capacity === 'number') limits.set(id, row.values.capacity)
    const section = related(row, 'section')
    const type = kind && ['person', 'place', 'equipment'].includes(kind) ? kind : 'resource'
    const category = { id: section ?? type, title: section && value(row, 'sectionName') || text(type) }
    return { id, title, category, eventColor: bar }
  })
  for (const [id, title] of users) {
    if (!choices.has(id)) rows.push({ id, title, category: { id: 'assignee', title: text('people') }, eventColor: bar })
  }
  const reservations: SharedBooking[] = bookings.flatMap(row => {
    const resource = visible(row, 'resource') && value(row, 'resourceId')
    const assignee = resource && lanes.get(resource)
    const start = instant(row, 'start')
    const end = instant(row, 'end')
    if (!assignee || !start || !end || !(start < end)) return []
    const units = visible(row, 'quantity') && typeof row.values.quantity === 'number' ? ' · ' + row.values.quantity : ''
    const title = text('reserved') + ' · ' + (value(row, 'name') ?? row.id) + units
    return [{ id: row.id, title, start, end, assignee, color: occupancy }]
  })
  return { users, rows, reservations, limits }
}

export function changesForPlan(schema: Schema, project: Project, next: readonly GanttTask[], rights: TaskRights,
  users: ReadonlyMap<string, string> = project.users): TaskChange[] | undefined {
  if (next.length !== project.tasks.length) return
  const changes: TaskChange[] = []
  for (const [index, task] of next.entries()) {
    const original = project.tasks[index]
    if (task.id !== original.id) return
    const row = project.records.get(task.id)!
    const grant = rights.get(task.id)
    const values: RecordValues = {}
    const writable = (field: string) => visible(row, field) && row.ruleStates?.[field]?.editable !== false &&
      editableTaskField(schema, field, false)
    const relate = grant?.actions.includes('relate')
    for (const key of ['start', 'end', 'deadline'] as const) {
      const current = task[key]
      if (current?.getTime() === original[key]?.getTime()) continue
      if (!writable(key) || !current || !Number.isFinite(+current)) return
      values[key] = current.toISOString()
    }
    const span = +task.end - +task.start
    if (span !== +original.end - +original.start && row.values.duration != null) {
      if (!writable('duration') || span % 1000) return
      values.duration = span / 1000
    }
    if (task.assignee !== original.assignee) {
      if ((!relate && !grant?.actions.includes('assign')) || !writable('assignee') || !task.assignee || !users.has(task.assignee)) return
      values.assigneeId = task.assignee
    }
    if (task.parentId !== original.parentId) {
      if (!relate || !writable('parentTask') || project.detached.has(task.id) ||
        !Object.hasOwn(row.values, 'parentTaskId') || task.parentId && !project.records.has(task.parentId)) return
      values.parentTaskId = task.parentId ?? null
    }
    const before = original.predecessors ?? []
    const after = task.predecessors ?? []
    if (before.length !== after.length || after.some((id, i) => before[i] !== id)) {
      if (!relate || !writable('predecessors') || project.partialLinks.has(task.id) ||
        after.some(id => !project.records.has(id))) return
      values.predecessors = after.map(id => ({ id }))
    }
    if (!Object.keys(values).length) continue
    if (grant?.version !== row.version || !grant.actions.includes('update')) return
    changes.push({ id: task.id, version: row.version, values })
  }
  return changes
}
