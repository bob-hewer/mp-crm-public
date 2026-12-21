import { useInfiniteQuery, type QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { request, type RecordRow } from '../records'
import { quiet, useSubject } from './runtime'
import { objectKey, type CatalogItem } from './schema'
import { taskObjects } from './task-model'

export function contextTargets(catalog: CatalogItem[]) {
  const internal = new Set<string>([...taskObjects, 'Task', 'User', 'Role', 'Group'])
  return catalog.filter(item => !item.serviceOnly && !internal.has(item.object) && item.actions.includes('relate'))
}

const page = z.object({
  items: z.array(z.object({
    id: z.uuid(), object: objectKey, title: z.string().optional(), removable: z.boolean().optional(),
  })),
  multiple: z.boolean().optional(),
  canAttach: z.boolean().optional(),
  scope: z.string().optional(),
  nextOffset: z.int().positive().optional(),
  templates: z.object({
    compact: z.string().regex(/^compact[A-Za-z0-9]+$/).optional(),
    detail: z.string().regex(/^detail[A-Za-z0-9]+$/).optional(),
  }).optional(),
})

export function useTaskContexts(csrfToken: string, id: string, version?: number, editing = false) {
  return useInfiniteQuery({
    ...quiet, enabled: !!version, initialPageParam: 0,
    queryKey: ['crm', 'task-contexts', id, useSubject(), version],
    refetchOnWindowFocus: !editing, refetchOnReconnect: !editing,
    // Let an in-flight page finish across immediate card remounts. The
    // editor and all links widgets share the same identity-scoped result.
    queryFn: async ({ pageParam }) => {
      const data = page.parse(await request('tasks/contexts', {
        method: 'POST', csrfToken, body: { id, offset: pageParam },
      }))
      if (data.nextOffset !== undefined && data.nextOffset <= pageParam) throw new Error('Invalid task context offset')
      return data
    },
    getNextPageParam: data => data.nextOffset,
  })
}

type Link = { id: string; object: string }
type Change = Link & { remove: boolean }

function identity(entry: Link) {
  return entry.object + '/' + entry.id
}

export function taskContextItems(pages: readonly z.infer<typeof page>[]) {
  // An insertion before the current offset can repeat a member on the next
  // page. Keep one tag with its latest permissions.
  const items = new Map<string, z.infer<typeof page>['items'][number]>()
  for (const page of pages) {
    for (const item of page.items) items.set(identity(item), item)
  }
  return [...items.values()]
}

export function taskContextChanges(current: readonly (Link & { removable?: boolean })[],
  next: readonly Partial<Link>[], targets: readonly string[]): Change[] {
  const before = new Map(current.map(item => [identity(item), item]))
  const after = new Map<string, Link>()
  for (const { id, object } of next) {
    if (!object || !id) continue
    after.set(identity({ object, id }), { object, id })
  }
  const changes: Change[] = []
  for (const [key, item] of after) {
    if (!before.has(key) && targets.includes(item.object)) changes.push({ ...item, remove: false })
  }
  for (const [key, { id, object, removable }] of before) {
    if (removable && !after.has(key)) changes.push({ id, object, remove: true })
  }
  return changes
}

export async function changeTaskContexts(client: QueryClient, csrfToken: string, row: Pick<RecordRow, 'id' | 'version'>,
  changes: readonly Change[]) {
  // The endpoint changes one edge at a time without advancing the task
  // version. Stop at the first rejection and reload even a partial result.
  const objects = new Set<string>()
  try {
    for (const { object, id, remove } of changes) {
      objects.add(object)
      await request('tasks/context', { method: 'POST', csrfToken, body: {
        id: row.id, version: row.version, object, recordId: id, remove,
      } })
    }
  } finally {
    await Promise.all([
      ...[...objects].map(object => client.invalidateQueries({ queryKey: ['crm', 'tasks', object] })),
      client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] }),
      client.invalidateQueries({ queryKey: ['crm', 'task-contexts', row.id] }),
    ])
  }
}
