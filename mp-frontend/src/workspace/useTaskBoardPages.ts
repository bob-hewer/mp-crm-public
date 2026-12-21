import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext } from 'react'
import { z } from 'zod'
import { RecordRequestError, request, taskPage } from '../records'
import { displayProjection } from './display-path'
import { listAccessLost } from './ListViewport'
import { PreferencesContext } from './preferences'
import { quiet, useSubject, type Screen } from './runtime'
import type { WeekStart } from './task-lists'

const boardPage = taskPage.extend({
  acl: z.int().optional(),
  columns: z.array(z.object({
    id: z.string(), label: z.string().optional(), occupied: z.boolean().optional(),
    total: z.int().nonnegative(), nextOffset: z.int().nonnegative().optional(), revision: z.string(),
  })).default([]),
})
type Board = z.infer<typeof boardPage>
type Column = Board['columns'][number]
type Read = (signal: AbortSignal, column?: Column) => Promise<Board>

function append(current: Board, column: Column, page: Board): Board {
  if (page.acl !== current.acl) throw new RecordRequestError(403)
  const [next] = page.columns
  const ids = new Set(current.items.map(row => row.id))
  if (page.columns.length !== 1 || next.id !== column.id || next.total !== column.total || next.revision !== column.revision ||
    !page.items.length || (next.nextOffset ?? next.total) !== column.nextOffset! + page.items.length) throw new RecordRequestError(409)
  for (const row of page.items) {
    if (ids.has(row.id)) throw new RecordRequestError(409)
    ids.add(row.id)
  }
  return { ...current, items: [...current.items, ...page.items],
    columns: current.columns.map(item => item.id === column.id ? next : item) }
}

// A live update may have changed the membership and order of several
// columns. Replace their prefixes together so the view never shrinks to
// the first page while the remaining rows are being refreshed.
async function readPrefixes(read: Read, signal: AbortSignal, previous?: Board) {
  let board = await read(signal)
  if (!previous || previous.acl !== board.acl) return board
  const depths = new Map(previous.columns.map(column => [column.id, column]))
  for (let column of board.columns) {
    const old = depths.get(column.id)
    if (!old) continue
    const depth = (old.nextOffset ?? old.total) + Number(column.total > old.total)
    while (column.nextOffset !== undefined && column.nextOffset < depth) {
      const page = await read(signal, column)
      board = append(board, column, page)
      column = page.columns[0]
    }
  }
  return board
}

export function useTaskBoardPages({ scope, weekStart, csrfToken, schema }: Screen & { scope: string; weekStart: WeekStart },
  boardId: string | undefined, enabled: boolean, groupBy: string, extra: string[]) {
  const client = useQueryClient()
  const subject = useSubject()
  const { timeZone } = useContext(PreferencesContext)
  const selection = scope.startsWith('crm-') ? { scope: 'crm', object: scope.slice(4) } :
    z.guid().safeParse(scope).success ? { scope: 'list', id: scope } : { scope }
  const dates = groupBy === 'deadline' ? { timeZone, weekStart, deadlineWeek: true } :
    scope === 'week' || scope === 'today' || groupBy === 'start' ? { timeZone, ...(scope === 'week' && { weekStart }) } : {}
  const fields = [...new Set(['name', 'position', 'status', ...(boardId ? ['stage'] : []), ...extra])].filter(key => schema.fields[key])
  const filter = { ...selection, ...dates, boardId, groupBy, ...displayProjection(fields, schema), limit: 30 }
  const queryKey = ['crm', 'task-workspace', subject, scope, 'board', schema.revision, filter]
  const read: Read = async (signal, column) => boardPage.parse(await request('tasks/query', {
    method: 'POST', csrfToken, body: { ...filter, column: column?.id, offset: column?.nextOffset ?? 0,
      includeTotal: boardId === 'none' || undefined },
  }, signal))
  const result = useQuery({
    ...quiet, queryKey, enabled,
    queryFn: ({ signal }) => readPrefixes(read, signal, client.getQueryData<Board>(queryKey)),
  })
  const current = enabled && !listAccessLost(result.error) ? result.data : undefined
  const remaining = current?.columns.filter(column => column.nextOffset !== undefined) ?? []
  const requests = useQueries({ queries: remaining.map(column => ({
    ...quiet, enabled: false, queryKey: [...queryKey, current?.acl, column.id, column.revision, column.nextOffset],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const page = await read(signal, column)
      const board = client.getQueryData<Board>(queryKey)
      if (!board || !board.columns.includes(column)) throw new RecordRequestError(409)
      append(board, column, page)
      return page
    },
  })) })
  const pages = new Map(remaining.map((column, index) => {
    const request = requests[index]
    async function load() {
      const { data, error } = await request.refetch({ cancelRefetch: false })
      const latest = client.getQueryData<Board>(queryKey)
      if (!latest || !latest.columns.includes(column) || client.isFetching({ queryKey, exact: true })) return
      if (error) {
        if (listAccessLost(error)) {
          void client.resetQueries({ queryKey, exact: true })
        } else if (error instanceof RecordRequestError && error.status === 409) void result.refetch()
        return
      }
      if (!data) return
      try {
        client.setQueryData(queryKey, append(latest, column, data))
      } catch {
        // A different continuation could have completed in the meantime.
        void result.refetch()
      }
    }
    return [column.id, { load, error: request.error, pending: request.isFetching || result.isFetching }]
  }))
  return { result, pages, current, columns: new Map(current?.columns.map(column => [column.id, column])) }
}
