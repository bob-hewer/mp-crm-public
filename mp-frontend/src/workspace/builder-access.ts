import { useInfiniteQuery } from '@tanstack/react-query'
import { queryRecords } from '../records'
import { quiet, useSubject } from './runtime'

export function useRoleOptions(csrfToken: string, enabled = true) {
  const subject = useSubject()
  const roles = useInfiniteQuery({
    ...quiet, enabled, queryKey: ['crm', 'builder-roles', subject], initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => queryRecords('Role', {
      fields: ['name'], limit: 200, cursor: pageParam, includeAvatar: false, includeCover: false,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const names = Object.fromEntries(roles.data?.pages.flatMap(page =>
    page.items.map(row => [row.id, typeof row.values.name === 'string' ? row.values.name : row.id])) ?? [])
  return { roles, names }
}
