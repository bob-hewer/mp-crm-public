import { useLingui } from '@lingui/react'
import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { queryRecords, RecordRequestError, recordRow, request, type RecordRow } from '../records'
import type { FirstDayOfWeek } from '../ui/calendar-values'
import { quiet, schemaQuery, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import { editableTaskField, taskName, taskScopes, type TaskChange } from './task-model'
import { taskOrder } from './task-order'
import { useTaskRights } from './task-rights'

export const weekPeriods = ['today', 'calendar'] as const
export type WeekPeriod = typeof weekPeriods[number]
export type WeekStart = FirstDayOfWeek | 'today'
const appearance = z.strictObject({
  label: z.string().trim().min(1).max(128), icon: z.string().optional(), color: z.string().optional(),
})
export const taskNavigation = z.strictObject({
  weekStart: z.enum(weekPeriods).optional(),
  crm: z.record(z.string(), appearance).optional(),
})
export type TaskNavigation = z.infer<typeof taskNavigation>
export type ListEntry = z.infer<typeof appearance> & {
  id: string; group: 'personal' | 'shared' | 'crm'; actions?: readonly string[]
}
type Filter = { id: string; label: string }

function position(row: RecordRow) {
  return row.ruleStates?.position?.visible !== false && typeof row.values.position === 'number'
    ? row.values.position : Number.MAX_SAFE_INTEGER
}

function listGroup(row: RecordRow) {
  return row.values.private === true && row.ruleStates?.private?.visible !== false ? 'personal' : 'shared'
}

function listEntry(row: RecordRow): ListEntry {
  const icon = row.ruleStates?.icon?.visible !== false && row.values.icon
  const color = row.ruleStates?.color?.visible !== false && row.values.color
  return { id: row.id, label: taskName(row), group: listGroup(row),
    icon: typeof icon === 'string' ? icon : undefined, color: typeof color === 'string' ? color : undefined }
}

async function taskLists(csrfToken: string, signal: AbortSignal) {
  const rows = new Map<string, RecordRow>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  let fields = ['name', 'position', 'private', 'icon', 'color']
  do {
    const read = () => queryRecords('TaskList', {
      cursor, limit: 200, fields, includeAvatar: false, includeCover: false,
    }, csrfToken, signal)
    // A role can lack one of the presentation fields. Retry with just
    // the navigation fields rather than suppressing all readable lists.
    const page = await read().catch(error => {
      if (cursor || !(error instanceof RecordRequestError) || ![400, 403, 422].includes(error.status)) throw error
      fields = ['name', 'position', 'private']
      return read()
    })
    for (const row of page.items) rows.set(row.id, row)
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw new RecordRequestError(409)
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return [...rows.values()].sort((a, b) => position(a) - position(b) || a.id.localeCompare(b.id))
}

export function useTaskLists(enabled: boolean, csrfToken: string, listsVisible = true, catalog: CatalogItem[] = [],
  overrides: TaskNavigation['crm'] = {}, inTasks = false) {
  const { i18n } = useLingui()
  const subject = useSubject()
  const result = useQuery({
    ...quiet, enabled: enabled && listsVisible, queryKey: ['crm', 'task-lists', subject],
    queryFn: ({ signal }) => taskLists(csrfToken, signal),
  })
  const filters: Filter[] = enabled ? taskScopes.map(id =>
    ({ id, label: i18n._(id === 'unassigned' ? 'board.unassigned' : 'tasks.' + (id === 'week' ? 'weekFilter' : id)) })) : []
  const rows = enabled && listsVisible && result.isSuccess ? result.data : []
  const groups: Record<'personal' | 'shared', RecordRow[]> = { personal: [], shared: [] }
  if (inTasks) for (const row of rows) groups[listGroup(row)].push(row)
  // The catalog alone cannot distinguish a personal invitation from ownership.
  const manage = inTasks && rows.length > 0 && catalog.some(item => item.object === 'TaskList' &&
    item.actions.some(action => action === 'update' || action === 'delete'))
  const schema = useQuery({ ...schemaQuery(subject, 'TaskList', i18n.locale), enabled: manage })
  const available = manage && schema.isSuccess ? schema.data : undefined
  const editable = available && editableTaskField(available, 'position', false) ? available : undefined
  const pages = []
  if (available) for (let i = 0; i < rows.length; i += 200) pages.push({ items: rows.slice(i, i + 200) })
  const { grants } = useTaskRights(available, pages, csrfToken)
  const lists = rows.map(row => {
    const entry = listEntry(row)
    const grant = grants.get(row.id)
    if (grant?.version === row.version) entry.actions = grant.actions
    return entry
  })
  function order(group: ListEntry['group']) {
    if (!editable || group === 'crm') return
    const siblings = groups[group]
    // Missing attributes can be withheld by the field policy. An explicitly
    // null position is readable and sorts after the assigned positions.
    if (siblings.length < 2 || siblings.some(row => !Object.hasOwn(row.values, 'private') ||
      row.ruleStates?.private?.visible === false || !Object.hasOwn(row.values, 'position') ||
      row.ruleStates?.position?.visible === false)) return
    const records = new Map(siblings.map(row => [row.id, row]))
    const ranking = taskOrder(editable, records, grants, false, false)
    return {
      canMove(id: string) {
        const row = records.get(id)
        return !!row && ranking.canMove(row)
      },
      change(id: string, index: number) {
        const row = records.get(id)
        if (!row || !Number.isInteger(index) || index < 0 || index >= siblings.length) return []
        const changes = ranking.change(row, siblings, index)
        if (typeof changes === 'string') return changes
        // List records have individual PATCH commands. Spread ties outwards
        // before writing the source to keep the other lists in relative order
        // even if a later record rejects its update.
        const left: TaskChange[] = []
        const right: TaskChange[] = []
        for (const change of changes) {
          if (change.id === id) continue
          if (Number(change.values.position) < position(records.get(change.id)!)) left.push(change)
          else right.push(change)
        }
        return [...left, ...right.reverse(), ...changes.filter(change => change.id === id)]
      },
    }
  }
  if (enabled) for (const item of catalog) {
    if (item.serviceOnly || !item.tasksEnabled) continue
    const id = 'crm-' + item.object
    const appearance = overrides[id] ?? { label: item.pluralLabel || item.label || item.object, icon: item.icon, color: item.color }
    lists.push({ id, group: 'crm', ...appearance })
  }
  return { items: [...filters, ...lists], filters, lists, order, isLoading: result.isLoading, isError: result.isError,
    error: result.error, refetch: result.refetch }
}

export async function saveTaskListOrder(changes: TaskChange[], csrfToken: string) {
  for (const { id, version, values } of changes) {
    const saved = recordRow.parse(await request('records/TaskList/' + id, {
      method: 'PATCH', csrfToken, body: { version, values }, idempotencyKey: crypto.randomUUID(),
    }))
    if (saved.id !== id || saved.version <= version) throw new RecordRequestError(409)
  }
}
