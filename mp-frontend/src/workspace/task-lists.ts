import { useLingui } from '@lingui/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { queryRecords, RecordRequestError, recordRow, request, type RecordRow } from '../records'
import type { FirstDayOfWeek } from '../ui/calendar-values'
import { quiet, schemaQuery, useSubject } from './runtime'
import type { CatalogItem, Schema } from './schema'
import { canPlanTaskField, editableTaskField, taskName, taskScopes, type TaskChange, type TaskGrant } from './task-model'
import { personalLayout } from './task-folders'
import { rankPositions } from './task-order'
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
  id: string; group: 'personal' | 'shared' | 'crm'; settings?: boolean; deletable?: boolean; pending?: boolean
  position?: number; folder?: FolderEntry; renameVersion?: number; placement?: RecordRow
}
export type MenuChange = TaskChange & { object?: 'TaskFolder' }
type DirectoryEntry = FolderEntry & { row: RecordRow; sortable: boolean; rename: boolean; pending: boolean }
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

// The menu projection omits members and booking details. Check their
// actual values only after the user opens the versioned list editor.
export function writableListSettings(schema: Schema | undefined, row: RecordRow | undefined, grant: TaskGrant | undefined,
  projection: 'menu' | 'dialog') {
  const allowed = new Set<string>()
  if (!row || !schema || !grant) return allowed
  const can = (name: string) => canPlanTaskField(schema, row, grant, name) &&
    (projection === 'menu' || Object.hasOwn(row.values, name))
  for (const name of ['icon', 'color', 'bookingEnabled']) if (can(name)) allowed.add(name)
  const personal = row.values.private === true
  if (Object.hasOwn(row.values, 'private') && row.ruleStates?.private?.visible !== false &&
    grant.actions.includes('relate') && can('members') && (!personal || can('sharingEnabled')) &&
    (projection === 'menu' || Array.isArray(row.values.members))) {
    allowed.add('members')
    if (personal) allowed.add('sharingEnabled')
  }
  return allowed
}

function comparePosition(a: RecordRow, b: RecordRow) {
  return (position(a) ?? Infinity) - (position(b) ?? Infinity) || a.id.localeCompare(b.id)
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
  return [...rows.values()].sort(comparePosition)
}

function useMenuGrants(available: Schema | undefined, rows: RecordRow[], csrfToken: string) {
  const pages = []
  if (available) for (let i = 0; i < rows.length; i += 200) pages.push({ items: rows.slice(i, i + 200) })
  const { grants, rights } = usePageRights(available, pages, csrfToken)
  const pending = new Set<string>()
  for (const [index, page] of rights.entries()) {
    if (page.isPending) for (const row of pages[index].items) pending.add(row.id)
  }
  return { grants, pending }
}

export function useTaskFolders(enabled: boolean, csrfToken: string, schema?: Schema) {
  const { i18n } = useLingui()
  const subject = useSubject()
  const client = useQueryClient()
  const descriptor = schemaQuery(subject, 'TaskFolder', i18n.locale)
  const folders = useQuery({
    ...quiet, enabled, queryKey: ['crm', 'task-lists', subject, 'folders'],
    queryFn: ({ signal }) => menuRecords('TaskFolder', csrfToken, signal, () => client.fetchQuery(descriptor)),
  })
  const rows = enabled && folders.isSuccess ? folders.data : []
  const { grants, pending } = useMenuGrants(schema, rows, csrfToken)
  const entries: DirectoryEntry[] = rows.flatMap(row => {
    const name = row.values.name
    if (typeof name !== 'string' || !name.trim() || row.ruleStates?.name?.visible === false) return []
    const grant = grants.get(row.id)
    return [{ id: row.id, label: name, position: position(row), row,
      sortable: !!schema && canPlanTaskField(schema, row, grant, 'position'),
      rename: !!schema && canPlanTaskField(schema, row, grant, 'name'),
      pending: pending.has(row.id),
    }]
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
  const { grants, pending } = useMenuGrants(available, rows, csrfToken)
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
    if (pending.has(row.id)) entry.pending = true
    if (grant?.version === row.version) {
      entry.deletable = grant.actions.includes('delete')
      entry.settings = writableListSettings(available, row, grant, 'menu').size > 0
    }
    if (available && typeof row.values.name === 'string' && canPlanTaskField(available, row, grant, 'name')) {
      entry.renameVersion = row.version
    }
    if (available && entry.group === 'shared' && row.values.private !== true && Object.hasOwn(row.values, 'private') &&
      row.ruleStates?.private?.visible !== false && Object.hasOwn(row.values, 'folderId') &&
      grant?.actions.includes('relate') && canPlanTaskField(available, row, grant, 'folder')) entry.placement = row
    return entry
  })
  function order(group: ListEntry['group'], parentId: string | null = null,
    folders: ReadonlyMap<string, DirectoryEntry> = new Map(), incoming?: RecordRow) {
    if (group !== 'shared') return
    const peers = shared.get(parentId) ?? []
    const siblings = !parentId && folders.size
      ? peers.concat([...folders.values()].map(entry => entry.row)).sort(comparePosition) : peers
    // Missing attributes can be withheld by the field policy. An explicitly
    // null position is readable and sorts after the assigned positions.
    if (siblings.length + Number(!!incoming) < 2 || peers.some(row => !Object.hasOwn(row.values, 'private') ||
      row.ruleStates?.private?.visible === false) || siblings.some(row => !Object.hasOwn(row.values, 'position') ||
      row.ruleStates?.position?.visible === false)) return
    const records = new Map(siblings.map(row => [row.id, row]))
    if (incoming) records.set(incoming.id, incoming)
    function sortable(row: RecordRow) {
      return Object.hasOwn(row.values, 'position') && (folders.get(row.id)?.sortable ??
        (!!editable && canPlanTaskField(editable, row, grants.get(row.id), 'position')))
    }
    return {
      canMove(id: string) {
        const row = records.get(id)
        return !!row && sortable(row)
      },
      change(id: string, index: number): MenuChange[] | string {
        const row = records.get(id)
        if (!row || !Number.isInteger(index) || index < 0 || index >= records.size) return []
        if (!sortable(row)) return 'orderUnavailable'
        const changes = rankPositions(row, siblings, index, records, sortable, { id, version: row.version, values: {} }, false)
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
        return [...left, ...right.reverse(), ...changes.filter(change => change.id === id)].map(change =>
          folders.has(change.id) ? { ...change, object: 'TaskFolder' } : change)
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

export async function saveTaskListOrder(changes: MenuChange[], csrfToken: string) {
  for (const { object = 'TaskList', id, version, values } of changes) {
    const saved = recordRow.parse(await request('records/' + object + '/' + id, {
      method: 'PATCH', csrfToken, body: { version, values }, idempotencyKey: crypto.randomUUID(),
    }))
    if (saved.id !== id || saved.version <= version) throw new RecordRequestError(409)
  }
}
