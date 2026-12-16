import { useLingui } from '@lingui/react'
import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { queryRecords, RecordRequestError, type RecordRow } from '../records'
import { quiet, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import { taskName, taskScopes } from './task-model'

export const weekStarts = ['monday', 'sunday', 'today'] as const
export type WeekStart = typeof weekStarts[number]
const appearance = z.strictObject({
  label: z.string().trim().min(1).max(128), icon: z.string().optional(), color: z.string().optional(),
})
export const taskNavigation = z.strictObject({
  weekStart: z.enum(weekStarts).optional(),
  crm: z.record(z.string(), appearance).optional(),
})
export type TaskNavigation = z.infer<typeof taskNavigation>
export type ListEntry = z.infer<typeof appearance> & { id: string; group: 'personal' | 'shared' | 'crm' }
type Filter = { id: string; label: string }

function position(row: RecordRow) {
  return typeof row.values.position === 'number' ? row.values.position : Number.MAX_SAFE_INTEGER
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
  return [...rows.values()]
    .sort((a, b) => position(a) - position(b) || a.id.localeCompare(b.id))
    .map((row): ListEntry => {
      const field = (name: string) => row.ruleStates?.[name]?.visible !== false ? row.values[name] : undefined
      const icon = field('icon')
      const color = field('color')
      return { id: row.id, label: taskName(row), group: field('private') === true ? 'personal' : 'shared',
        icon: typeof icon === 'string' ? icon : undefined, color: typeof color === 'string' ? color : undefined }
    })
}

export function useTaskLists(enabled: boolean, csrfToken: string, listsVisible = true, catalog: CatalogItem[] = [],
  overrides: TaskNavigation['crm'] = {}) {
  const { i18n } = useLingui()
  const subject = useSubject()
  const result = useQuery({
    ...quiet, enabled: enabled && listsVisible, queryKey: ['crm', 'task-lists', subject],
    queryFn: ({ signal }) => taskLists(csrfToken, signal),
  })
  const filters: Filter[] = enabled ? taskScopes.map(id =>
    ({ id, label: i18n._('tasks.' + (id === 'week' ? 'weekFilter' : id)) })) : []
  const lists: ListEntry[] = enabled && listsVisible && result.isSuccess ? [...result.data] : []
  if (enabled) for (const item of catalog) {
    if (item.serviceOnly || !item.tasksEnabled) continue
    const id = 'crm-' + item.object
    const appearance = overrides[id] ?? { label: item.pluralLabel || item.label || item.object, icon: item.icon, color: item.color }
    lists.push({ id, group: 'crm', ...appearance })
  }
  return { items: [...filters, ...lists], filters, lists, isLoading: result.isLoading, isError: result.isError,
    error: result.error, refetch: result.refetch }
}
