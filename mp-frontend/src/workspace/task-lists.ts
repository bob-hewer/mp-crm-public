import { useLingui } from '@lingui/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { queryRecords, RecordRequestError, recordRow, request, type RecordRow } from '../records'
import type { FirstDayOfWeek } from '../ui/calendar-values'
import { quiet, schemaQuery, useSubject } from './runtime'
import type { CatalogItem, Schema } from './schema'
import { editableTaskField, taskName, taskScopes, type TaskChange } from './task-model'
import { personalLayout } from './task-folders'
import { taskOrder } from './task-order'
import { usePageRights } from './page-rights'

export const weekPeriods = ['today', 'calendar'] as const
export type WeekPeriod = typeof weekPeriods[number]
export type WeekStart = FirstDayOfWeek | 'today'
const appearance = z.strictObject({
  label: z.string().trim().min(1).max(128), icon: z.string().optional(), color: z.string().optional(),
})
export const taskNavigation = z.strictObject({
  weekStart: z.enum(weekPeriods).optional(),
  crm: z.record(z.string(), appearance).optional(),
  personal: personalLayout.optional(),
  collapsed: z.record(z.string(), z.boolean()).optional(),
})
export type TaskNavigation = z.infer<typeof taskNavigation>
export type FolderEntry = { id: string; label: string; position?: number }
export type ListEntry = z.infer<typeof appearance> & {
  id: string; group: 'personal' | 'shared' | 'crm'; actions?: readonly string[]
  position?: number; folder?: FolderEntry
}
type Filter = { id: string; label: string }

function position(row: RecordRow) {
  return row.ruleStates?.position?.visible !== false && typeof row.values.position === 'number'
    ? row.values.position : undefined
}

function listGroup(row: RecordRow) {
  return row.values.private === true && row.ruleStates?.private?.visible !== false ? 'personal' : 'shared'
}

function listEntry(row: RecordRow): ListEntry {
  const icon = row.ruleStates?.icon?.visible !== false && row.values.icon
  const color = row.ruleStates?.color?.visible !== false && row.values.color
  const { folderId, folderName } = row.values
  const rank = row.relatedValues?.['folder.position']
  const folder = row.ruleStates?.folder?.visible !== false && typeof folderId === 'string' && typeof folderName === 'string' &&
    folderName.trim() ? { id: folderId, label: folderName, position: typeof rank === 'number' ? rank : undefined } : undefined
  return { id: row.id, label: taskName(row), group: listGroup(row), folder,
    position: position(row),
    icon: typeof icon === 'string' ? icon : undefined, color: typeof color === 'string' ? color : undefined }
}

async function menuRecords(object: 'TaskList' | 'TaskFolder', csrfToken: string, signal: AbortSignal, schema: () => Promise<Schema>) {
  const rows = new Map<string, RecordRow>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  let fields = object === 'TaskFolder' ? ['name', 'position'] : ['name', 'position', 'private', 'folder', 'icon', 'color']
  do {
    const read = () => queryRecords(object, {
      relatedFields: fields.includes('folder') ? ['folder.position'] : undefined,
      cursor, limit: 200, fields, includeAvatar: false, includeCover: false,
    }, csrfToken, signal)
    // Older or restricted schemas can omit individual navigation fields.
    // Keep the same authorized projection across subsequent cursors.
    const page = await read().catch(async error => {
      if (cursor || !(error instanceof RecordRequestError) || ![400, 403, 422].includes(error.status)) throw error
      const available = await schema()
      const selected = fields.filter(name => available.fields[name])
      if (!selected.length || selected.length === fields.length) throw error
      fields = selected
      return read()
    })
    for (const row of page.items) rows.set(row.id, row)
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw new RecordRequestError(409)
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return [...rows.values()].sort((a, b) => (position(a) ?? Infinity) - (position(b) ?? Infinity) || a.id.localeCompare(b.id))
}

export function useTaskFolders(enabled: boolean, csrfToken: string) {
  const { i18n } = useLingui()
  const subject = useSubject()
  const client = useQueryClient()
  const descriptor = schemaQuery(subject, 'TaskFolder', i18n.locale)
  const folders = useQuery({
    ...quiet, enabled, queryKey: ['crm', 'task-lists', subject, 'folders'],
    queryFn: ({ signal }) => menuRecords('TaskFolder', csrfToken, signal, () => client.fetchQuery(descriptor)),
  })
  const rows = enabled && folders.isSuccess ? folders.data : []
  const entries = rows.flatMap(row => {
    const name = row.values.name
    return typeof name === 'string' && name.trim() && row.ruleStates?.name?.visible !== false
      ? [{ id: row.id, label: name, position: position(row) }] : []
  })
  return { entries, error: enabled ? folders.error : null, refetch: folders.refetch }
}

export function useTaskLists(enabled: boolean, csrfToken: string, listsVisible = true, catalog: CatalogItem[] = [],
  overrides: TaskNavigation['crm'] = {}, inTasks = false) {
  const { i18n } = useLingui()
  const subject = useSubject()
  const client = useQueryClient()
  const descriptor = schemaQuery(subject, 'TaskList', i18n.locale)
  const result = useQuery({
    ...quiet, enabled: enabled && listsVisible, queryKey: ['crm', 'task-lists', subject],
    queryFn: ({ signal }) => menuRecords('TaskList', csrfToken, signal, () => client.fetchQuery(descriptor)),
  })
  const filters: Filter[] = enabled ? taskScopes.map(id =>
    ({ id, label: i18n._(id === 'unassigned' ? 'board.unassigned' : 'tasks.' + (id === 'week' ? 'weekFilter' : id)) })) : []
  const rows = enabled && listsVisible && result.isSuccess ? result.data : []
  // The catalog alone cannot distinguish a personal invitation from ownership.
  const manage = inTasks && rows.length > 0 && catalog.some(item => item.object === 'TaskList' &&
    item.actions.some(action => action === 'update' || action === 'delete'))
  const schema = useQuery({ ...descriptor, enabled: manage })
  const available = manage && schema.isSuccess ? schema.data : undefined
  const editable = available && editableTaskField(available, 'position', false) ? available : undefined
  const pages = []
  if (available) for (let i = 0; i < rows.length; i += 200) pages.push({ items: rows.slice(i, i + 200) })
  const { grants } = usePageRights(available, pages, csrfToken)
  const shared = new Map<string | null, RecordRow[]>()
  const lists = rows.map(row => {
    const entry = listEntry(row)
    if (inTasks && entry.group === 'shared') {
      const parent = entry.folder?.id ?? null
      const peers = shared.get(parent) ?? []
      peers.push(row)
      shared.set(parent, peers)
    }
    const grant = grants.get(row.id)
    if (grant?.version === row.version) entry.actions = grant.actions
    return entry
  })
  function order(group: ListEntry['group'], parentId: string | null = null) {
    if (!editable || group !== 'shared') return
    const siblings = shared.get(parentId) ?? []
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
          if (Number(change.values.position) < (position(records.get(change.id)!) ?? Infinity)) left.push(change)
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
