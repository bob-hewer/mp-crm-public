import { z } from 'zod'
import {
  issue, queryCardTasks, RecordRequestError, recordRow, request, taskPage, type RecordRow, type RecordValues,
} from '../records'
import { fieldVisible, type Schema } from './schema'

export const taskObjects = ['TaskFolder', 'TaskList', 'TaskBoard', 'TaskType'] as const
export const taskModuleObjects = new Set<string>(['Task', ...taskObjects, 'TaskStage',
  'PlanningResource', 'ResourceSection', 'ResourceWorkingHours', 'Booking', 'Occupancy'])
export type TaskObject = 'Task' | typeof taskObjects[number]
export const taskScopes = ['inbox', 'all', 'mine', 'unassigned', 'today', 'week', 'overdue']

const schedule = ['start', 'end', 'deadline', 'duration', 'allDay', 'milestone', 'reminderMinutes', 'repeat',
  'repeatEvery', 'repeatWeekdays', 'repeatNth', 'repeatZone', 'repeatUntil', 'afterCompletion']
export const taskSections = {
  quick: ['name', 'list', 'board', 'stage', 'taskType', 'assignee', 'deadline', 'tags', 'parentTask', 'description'],
  complete: ['outcome'],
  reopen: [],
  organize: ['name', 'description', 'status', 'priority', 'taskType', 'board', 'stage', 'assignee', 'tags', 'position'],
  schedule,
  move: ['list', 'board', 'stage', 'parentTask', 'position'],
  dependencies: ['predecessors'],
  TaskList: ['name', 'folder', 'position', 'private', 'members'],
  TaskFolder: ['name', 'position'],
  TaskBoard: ['name', 'wipLimit', 'requireOutcome', 'resources', 'autoBooking'],
  TaskType: ['name', 'board', 'personMode', 'requireOutcome'],
}
export type TaskMode = keyof typeof taskSections
export const taskDraft = recordRow.pick({ id: true, values: true, ruleStates: true, relatedValues: true }).extend({
  revision: z.int().positive(), issues: issue.array().optional(),
  preview: z.array(z.object({ id: z.guid(), object: z.string(), values: recordRow.shape.values })).optional(),
})
export type TaskDraft = z.infer<typeof taskDraft>
export type TaskEdit = {
  object: TaskObject; mode: TaskMode; initial?: RecordValues
} & ({ draft: TaskDraft; row?: never } | { row: RecordRow; draft?: never })
export type TaskChange = { id: string; version: number; values: RecordValues; bookingBacklog?: boolean }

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
  return typeof row.values.name === 'string' && row.values.name || row.id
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
  const field = attribute === 'parentTaskId' ? 'parentTask' : attribute === 'assigneeId' ? 'assignee' :
    attribute === 'stageId' ? 'stage' : attribute
  const rules = row.ruleStates?.[field]
  if (rules?.visible === false || rules?.editable === false || !editableTaskField(schema, field, false)) return false
  if (field === 'parentTask' || field === 'predecessors' || field === 'stage') return grant.actions.includes('relate')
  if (field === 'assignee') return grant.actions.includes('relate') || grant.actions.includes('assign')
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
// through the same authorized child query used by the task card.
export async function planTaskChange(row: RecordRow, values: RecordValues, csrfToken: string, signal?: AbortSignal) {
  const changes: TaskChange[] = [{ id: row.id, version: row.version, values }]
  if (!Object.hasOwn(values, 'listId') || values.listId === row.values.listId) return changes
  const known = new Set([row.id])
  for (let i = 0; i < changes.length; i++) {
    let offset = 0
    for (;;) {
      const page = await queryCardTasks({ object: 'Task', id: changes[i].id, csrfToken }, { offset, limit: 200 }, signal)
      for (const child of page.items) {
        if (known.has(child.id)) throw new RecordRequestError(409)
        known.add(child.id)
        if (known.size > 200) throw new TaskBranchLimit()
        const destination: RecordValues = { listId: values.listId }
        if (Object.hasOwn(values, 'boardId')) destination.boardId = values.boardId
        changes.push({ id: child.id, version: child.version, values: destination })
      }
      if (!page.nextOffset) break
      if (page.nextOffset <= offset) throw new RecordRequestError(409)
      offset = page.nextOffset
    }
  }
  return changes
}

export async function taskPlan(changes: TaskChange[], csrfToken: string, idempotencyKey?: string) {
  const route = idempotencyKey ? 'tasks/apply' : 'tasks/preview'
  const result = taskPage.parse(await request(route, { method: 'POST', body: { changes }, csrfToken, idempotencyKey }))
  if (result.items.length !== changes.length || changes.some((change, i) => change.id !== result.items[i].id)) {
    throw new RecordRequestError(409)
  }
  return result.items
}
