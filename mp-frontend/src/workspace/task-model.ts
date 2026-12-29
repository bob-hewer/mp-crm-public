import type { QueryClient } from '@tanstack/react-query'
import { useRef } from 'react'
import { z } from 'zod'
import { beginWrite } from '../record-writes'
import {
  getRecordFields, issue, queryCardTasks, RecordRequestError, recordRow, request, taskPage, type RecordRow, type RecordValues, type Rebooking,
} from '../records'
import { fieldVisible, type Schema } from './schema'

// Keep the same receipt key when retrying a command after a lost response.
export function useTaskCommandKey() {
  const previous = useRef<{ body: string; key: string }>(undefined)
  return (body: object) => {
    const encoded = JSON.stringify(body)
    if (previous.current?.body !== encoded) previous.current = { body: encoded, key: crypto.randomUUID() }
    return previous.current.key
  }
}

export const taskObjects = ['TaskFolder', 'TaskList', 'TaskBoard', 'TaskType'] as const
export const taskModuleObjects = new Set<string>(['Task', ...taskObjects, 'TaskStage',
  'PlanningResource', 'ResourceSection', 'ResourceWorkingHours', 'Booking', 'Occupancy'])
export type TaskObject = 'Task' | typeof taskObjects[number]
export const taskScopes = ['inbox', 'all', 'mine', 'unassigned', 'today', 'week', 'overdue']

export async function refreshTaskViews(client: QueryClient, throwOnError = false) {
  const results = await Promise.allSettled(['tasks', 'task-workspace', 'kanban', 'planning', 'calendar', 'workspace-calendar'].map(key =>
    client.invalidateQueries({ queryKey: ['crm', key] }, { throwOnError })))
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
}

// A committed delta can advance both endpoints. Read their pages before
// asking for version-bound grants, even when the socket is delayed.
export async function refreshTaskLinks(client: QueryClient, throwOnError = false) {
  try {
    await refreshTaskViews(client, throwOnError)
  } finally {
    await client.invalidateQueries({ queryKey: ['crm', 'rights', 'Task'] }, { throwOnError })
  }
}

const schedule = ['start', 'end', 'deadline', 'duration', 'allDay', 'milestone', 'reminderMinutes', 'repeat',
  'repeatEvery', 'repeatWeekdays', 'repeatNth', 'repeatZone', 'repeatUntil', 'afterCompletion']
export const taskSections = {
  quick: ['name', 'list', 'board', 'stage', 'taskType', 'assignee', 'deadline', 'tags', 'parentTask', 'description'],
  complete: ['outcome'],
  organize: ['name', 'description', 'status', 'priority', 'taskType', 'board', 'stage', 'assignee', 'tags', 'position'],
  schedule,
  changeAssignee: ['assignee'],
  changeDeadline: ['deadline'],
  move: ['list', 'board', 'stage', 'parentTask', 'position'],
  dependencies: ['predecessors'],
  TaskList: ['name', 'folder', 'position', 'private', 'members'],
  TaskFolder: ['name', 'position'],
  TaskBoard: ['name', 'requireOutcome', 'resources', 'autoBooking'],
  TaskType: ['name', 'board', 'personMode', 'requireOutcome'],
}
export type TaskMode = keyof typeof taskSections
export const taskDraft = recordRow.pick({ id: true, values: true, ruleStates: true, relatedValues: true }).extend({
  revision: z.int().positive(), issues: issue.array().optional(),
  preview: z.array(z.object({ id: z.guid(), object: z.string(), values: recordRow.shape.values })).optional(),
})
export type TaskDraft = z.infer<typeof taskDraft>
export type TaskEdit = {
  object: TaskObject; mode: TaskMode; submitOnDrop?: boolean; initial?: RecordValues; requireOutcome?: boolean
} & ({ draft: TaskDraft; row?: never } | { row: RecordRow; draft?: never })
export type TaskChange = { id: string; version: number; values: RecordValues; bookingBacklog?: boolean; rebook?: Rebooking }

export function busyBookingTask(error: unknown) {
  if (error instanceof RecordRequestError) {
    return error.issues.find(issue => issue.object === 'Task' && issue.code === 'task_booking_busy')?.id
  }
}

export function keepTaskInBacklog(changes: TaskChange[], id: string): TaskChange[] {
  return changes.map(change => change.id === id ? { ...change, bookingBacklog: true } : change)
}

export type TaskGrant = { version: number; actions: readonly string[] }
export type TaskRights = ReadonlyMap<string, TaskGrant>

export function taskName(row: RecordRow) {
  return row.ruleStates?.name?.visible !== false && typeof row.values.name === 'string' && row.values.name || row.id
}

export function subtaskInitial(parent: Omit<RecordRow, 'version'>, listId?: string): RecordValues {
  const values: RecordValues = { parentTaskId: parent.id }
  for (const field of ['list', 'board', 'stage']) {
    if (parent.ruleStates?.[field]?.visible === false) continue
    const key = field + 'Id'
    const id = parent.values[key] ?? (field === 'list' ? listId : undefined)
    if (typeof id === 'string' && (field !== 'stage' || values.boardId)) values[key] = id
  }
  return values
}

export function editableTaskField(schema: Schema, name: string, create: boolean) {
  const field = schema.fields[name]
  if (!field || !fieldVisible(field, create ? 'create' : 'detail')) return false
  if (field.relation && !field.attributes.some(item => item.role === 'id')) return false
  return create ? field.create : field.update
}

// Task plans write relation IDs, while schema and row rules refer to the
// owning field. Check the same grant at drop time and during review.
export function canPlanTaskField(schema: Schema, row: RecordRow, grant: TaskGrant | undefined, attribute: string) {
  if (grant?.version !== row.version || !grant.actions.includes('update')) return false
  const field = Object.hasOwn(schema.fields, attribute) ? attribute : Object.keys(schema.fields).find(key =>
    schema.fields[key].attributes.some(item => item.key === attribute))
  if (!field) return false
  const rules = row.ruleStates?.[field]
  if (rules?.visible === false || rules?.editable === false || !editableTaskField(schema, field, false)) return false
  if (field === 'assignee') return grant.actions.includes('relate') || grant.actions.includes('assign')
  if (schema.fields[field].relation) return grant.actions.includes('relate')
  return true
}

// A readable personal list always permits the current user, even when an
// invitation hides other members. Shared lists have no implicit owner grant.
export function listAssignees(list?: RecordRow, subject?: string) {
  if (!list) return
  const { members, sharingEnabled } = list.values
  const personal = list.values.private === true
  if (!personal && (!Array.isArray(members) || !members.length)) return
  const allowed = new Set<string>()
  if (personal) {
    const owner = list.values.ownerId ?? list.values.createdById
    if (typeof owner === 'string') allowed.add(owner)
    if (subject) allowed.add(subject)
    if (sharingEnabled === false) return allowed
  }
  if (Array.isArray(members)) {
    for (const item of members) {
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string') allowed.add(item.id)
    }
  }
  return allowed
}

export class TaskBranchLimit extends Error {}

// A list query may cover only one page of a branch. Resolve its descendants
// through the same authorized subtree query used by the task card.
// Every page already includes all levels, even when the parent is off-page.
export async function taskBranch(row: RecordRow, csrfToken: string, signal?: AbortSignal, fields?: string[]) {
  const children = new Map<string, RecordRow>()
  let offset = 0
  for (;;) {
    const page = await queryCardTasks({ object: 'Task', id: row.id, csrfToken }, { fields, offset, limit: 200 }, signal)
    for (const child of page.items) {
      if (row.id === child.id || children.has(child.id)) throw new RecordRequestError(409)
      children.set(child.id, child)
      if (children.size >= 200) throw new TaskBranchLimit()
    }
    if (!page.nextOffset) break
    if (page.nextOffset <= offset) throw new RecordRequestError(409)
    offset = page.nextOffset
  }
  const required = new Map<string, string | null>()
  for (const child of children.values()) {
    const typeId = child.values.taskTypeId
    if (typeof typeId !== 'string' || required.has(typeId)) continue
    const type = await getRecordFields('TaskType', typeId, ['board'], csrfToken, signal)
    required.set(typeId, typeof type.values.boardId === 'string' ? type.values.boardId : null)
  }
  return { children, required }
}

export function compatibleStage(row: RecordRow, columns: RecordRow[]) {
  if (row.ruleStates?.status?.visible === false || !row.values.status) return
  const outcome = row.values.status === 'in_progress' ? 'open' : row.values.status
  const matches = columns.filter(column => column.ruleStates?.outcome?.visible !== false &&
    (column.values.outcome ?? 'open') === outcome)
  return matches.length === 1 ? matches[0] : undefined
}

export function planTaskChange(row: RecordRow, values: RecordValues, branch?: Awaited<ReturnType<typeof taskBranch>>,
  columns: RecordRow[] = [], stages: Record<string, string | null> = {}) {
  const changes: TaskChange[] = [{ id: row.id, version: row.version, values }]
  const choices: RecordRow[] = []
  if (branch && 'listId' in values && values.listId !== row.values.listId) {
    for (const child of branch.children.values()) {
      const destination: RecordValues = { listId: values.listId }
      const typeId = child.values.taskTypeId
      const required = typeof typeId === 'string' && branch.required.get(typeId)
      const board = required || values.boardId || null
      if (board !== (child.values.boardId ?? null)) {
        destination.boardId = board
        if (board && board === values.boardId && columns.length) {
          const compatible = compatibleStage(child, columns)
          if (!compatible) choices.push(child)
          const stage = compatible ?? columns.find(column => column.id === stages[child.id])
          if (stage) destination.stageId = stage.id
        }
      }
      changes.push({ id: child.id, version: child.version, values: destination })
    }
  }
  return { changes, choices }
}

export async function taskPlan(changes: TaskChange[], csrfToken: string, idempotencyKey?: string) {
  const route = idempotencyKey ? 'tasks/apply' : 'tasks/preview'
  const receipts = idempotencyKey && changes.map(change =>
    beginWrite('Task', change.id, change.version, Object.keys(change.values)))
  let saved: RecordRow[] | undefined
  try {
    const result = taskPage.parse(await request(route, { method: 'POST', body: { changes }, csrfToken, idempotencyKey }))
    if (result.items.length !== changes.length || changes.some((change, i) => change.id !== result.items[i].id)) {
      throw new RecordRequestError(409)
    }
    saved = result.items
    return saved
  } finally {
    if (receipts) receipts.forEach((confirm, i) => confirm(saved?.[i]))
  }
}
