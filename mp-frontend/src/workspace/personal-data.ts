import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { quiet, useSubject } from './runtime'
import { objectKey } from './schema'

export const categories = ['mention', 'reply', 'favorite', 'task_assignment', 'task_reminder', 'task_digest'] as const
const reference = z.object({ object: objectKey, recordId: z.guid(), createdAt: z.iso.datetime({ offset: true }) })
export type Reference = z.infer<typeof reference>
const favorites = z.object({ items: reference.array(), nextCursor: z.string().optional() })
const receipt = z.object({ id: z.guid(), readAt: z.iso.datetime({ offset: true }).optional() })
const notice = z.discriminatedUnion('category', [
  reference.extend({ ...receipt.shape, commentId: z.guid().optional(), category: z.enum(categories) }),
  receipt.extend({ category: z.literal('webhook_disabled'), webhookId: z.guid(), webhookLabel: z.string(),
    createdAt: z.iso.datetime({ offset: true }) }),
])
const inbox = favorites.extend({ items: notice.array(), unread: z.int().nonnegative() })

const pages = {
  ...quiet, initialPageParam: undefined as string | undefined, staleTime: 15000,
  getNextPageParam: (page: { nextCursor?: string }) => page.nextCursor || undefined,
}

export function useFavorites() {
  const subject = useSubject()
  return useInfiniteQuery({
    ...pages, queryKey: ['crm', 'favorites', subject],
    queryFn: async ({ signal, pageParam }) => {
      const cursor = pageParam ? '&before=' + encodeURIComponent(pageParam) : ''
      return favorites.parse(await request('favorites?limit=100' + cursor, { method: 'GET' }, signal))
    },
  })
}

export function useStar(csrfToken: string) {
  const client = useQueryClient()
  const subject = useSubject()
  return useMutation({
    ...quiet,
    mutationFn: ({ object, id, selected }: { object: string; id: string; selected: boolean }) =>
      request('records/' + object + '/' + id + '/favorite', { method: selected ? 'PUT' : 'DELETE', csrfToken }),
    onSettled: () => client.invalidateQueries({ queryKey: ['crm', 'favorites', subject] }),
  })
}

// Only the latest page is retained by the shell. Closing the popover can
// release all the pages the user loaded while browsing their history.
export function useInboxHead(enabled: boolean, live = false) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled, queryKey: ['crm', 'notifications', subject, 'summary'],
    refetchInterval: enabled && !live ? 15000 : false,
    queryFn: async ({ signal }) => inbox.parse(await request('notifications?limit=20', { method: 'GET' }, signal)),
  })
}

export function useInbox(csrfToken: string, category: string) {
  const subject = useSubject()
  const client = useQueryClient()
  const query = category ? '?category=' + category : ''
  const key = ['crm', 'notifications', subject]
  const summary = useInboxHead(false)
  const read = useInfiniteQuery({
    ...pages, queryKey: [...key, category],
    queryFn: async ({ signal, pageParam }) => {
      const cursor = pageParam ? (query ? '&' : '?') + 'before=' + encodeURIComponent(pageParam) : ''
      return inbox.parse(await request('notifications' + query + cursor, { method: 'GET' }, signal))
    },
  })
  // The shell summary drives refreshes of any visible history. Reuse
  // the popover's own cursor chain only while it is actually open.
  const { dataUpdatedAt, isFetching, refetch } = read
  const refreshed = useRef(summary.dataUpdatedAt)
  useEffect(() => {
    if (refreshed.current === summary.dataUpdatedAt) return
    refreshed.current = summary.dataUpdatedAt
    if (!isFetching && summary.dataUpdatedAt > dataUpdatedAt) void refetch()
  }, [summary.dataUpdatedAt, dataUpdatedAt, isFetching, refetch])
  const acknowledge = useMutation({
    ...quiet,
    mutationFn: (command: { id: string; operation: 'read' | 'dismiss' } | { operation: 'read-all' }) => {
      // Read-all takes its category in the URL. A body is invalid for every inbox action.
      const path = command.operation === 'read-all' ? 'read-all' + query : command.id + '/' + command.operation
      return request('notifications/' + path, { method: 'POST', csrfToken })
    },
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  })
  return { read, acknowledge }
}
