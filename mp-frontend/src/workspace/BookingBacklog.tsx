import { useInfiniteQuery } from '@tanstack/react-query'
import { page, request } from '../records'
import { quiet, useSubject } from './runtime'
import type { CatalogItem } from './schema'

export function canReadBookingBacklog(items: CatalogItem[]) {
  return ['Task', 'TaskBoard'].every(object => items.some(item => item.object === object && item.actions.includes('read')))
}

export function useBookingBacklog(csrfToken: string, enabled: boolean, source = '') {
  const filter = source.startsWith('list:') ? { listId: source.slice(5) } : source ? { sourceObject: source } : {}
  return useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'planning', 'backlog', useSubject(), filter], enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) => page.parse(await request('planning/backlog', {
      method: 'POST', csrfToken, body: { limit: 200, cursor: pageParam, ...filter },
    }, signal)),
    getNextPageParam: page => page.nextCursor || undefined,
    refetchInterval: 15000,
  })
}
