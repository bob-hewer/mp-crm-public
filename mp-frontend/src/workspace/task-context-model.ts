import { useInfiniteQuery, type QueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { request, type RecordRow } from '../records'
import { quiet, useSubject } from './runtime'
import { objectKey } from './schema'

const page = z.object({
  items: z.array(z.object({
    id: z.uuid(), object: objectKey, title: z.string().optional(), removable: z.boolean().optional(),
  })),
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
    queryFn: async ({ pageParam }) => page.parse(await request('tasks/contexts', {
      method: 'POST', csrfToken, body: { id, offset: pageParam },
    })),
    getNextPageParam: data => data.nextOffset,
  })
}

export async function attachTaskContext(client: QueryClient, csrfToken: string, row: Pick<RecordRow, 'id' | 'version'>,
  object: string, recordId: string) {
  await request('tasks/context', { method: 'POST', csrfToken, body: {
    id: row.id, version: row.version, object, recordId, remove: false,
  } })
  void client.invalidateQueries({ queryKey: ['crm', 'tasks', object] })
  void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })
  void client.invalidateQueries({ queryKey: ['crm', 'task-contexts', row.id] })
}
