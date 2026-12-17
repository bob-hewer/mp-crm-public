import { useInfiniteQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { recordRow, request } from '../records'
import { quiet } from './runtime'

const trashPage = z.object({ items: recordRow.extend({ deletedAt: z.string() }).array() })

export function useTrashPage(object: string, first: number, limit: number, enabled = true) {
  return useInfiniteQuery({
    ...quiet, enabled, queryKey: ['crm', 'trash', object, first, limit], initialPageParam: first,
    queryFn: async ({ signal, pageParam }) => trashPage.parse(
      await request('records/' + object + '/trash?limit=' + limit + '&offset=' + pageParam, { method: 'GET' }, signal)).items,
    getNextPageParam: (rows, _, start) => rows.length === limit ? start + limit : undefined,
  })
}
