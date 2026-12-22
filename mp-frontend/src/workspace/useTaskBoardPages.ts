import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext } from 'react'
import { z } from 'zod'
import { RecordRequestError, request, taskPage } from '../records'
import { boardContinuations } from './board-continuation'
import type { Criteria } from './board-model'
import { displayProjection } from './display-path'
import { listAccessLost } from './ListViewport'
import type { galleryImage, ViewSettings } from './record-view-settings'
import { PreferencesContext } from './preferences'
import { quiet, useSubject, type Screen } from './runtime'
import type { WeekStart } from './task-lists'

const boardPage = taskPage.extend({
  acl: z.int().optional(),
  columns: z.array(z.object({
    id: z.string(), label: z.string().optional(), occupied: z.boolean().optional(),
    aggregate: z.union([z.string(), z.int().nonnegative()]).optional(),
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

export function useTaskBoardPages({ scope, weekStart, csrfToken, schema, criteria }: Screen & { scope: string; weekStart: WeekStart; criteria: Criteria },
  boardId: string | undefined, enabled: boolean, groupBy: string, extra: string[], measure?: NonNullable<ViewSettings['boardTotal']>,
  image?: ReturnType<typeof galleryImage>, sort?: Readonly<ViewSettings['sort']>, { collapsed = false }: { collapsed?: boolean } = {}) {
  const client = useQueryClient()
  const subject = useSubject()
  const { timeZone } = useContext(PreferencesContext)
  const selection = scope.startsWith('crm-') ? { scope: 'crm', object: scope.slice(4) } :
    z.guid().safeParse(scope).success ? { scope: 'list', id: scope } : { scope }
  const dates = groupBy === 'deadline' ? { timeZone, weekStart, deadlineWeek: true } :
    scope === 'week' || scope === 'today' || groupBy === 'start' ? { timeZone, ...(scope === 'week' && { weekStart }) } : {}
  const thumbnail = image && schema.fields[image.field] ? image : undefined
  const fields = [...new Set(['name', 'position', 'status', ...(boardId ? ['stage'] : []), ...extra,
    ...(thumbnail ? [thumbnail.field] : [])])].filter(key => schema.fields[key])
  // Ask for the total in the same scoped selection. Until expansion the
  // backlog needs no card projection, attachments, grants or continuations.
  const source = { ...selection, ...dates, ...criteria, boardId }
  const filter = collapsed ? { ...source, fields: ['status'], limit: 1, includeAvatar: false, includeCover: false } :
    { ...source, groupBy, measure, sort, ...displayProjection(fields, schema),
      includeAvatar: thumbnail?.mode === 'avatar', includeCover: thumbnail?.mode === 'cover', limit: 30 }
  const queryKey = ['crm', 'task-workspace', subject, scope, 'board', schema.revision, filter]
  const read: Read = async (signal, column) => boardPage.parse(await request('tasks/query', {
    method: 'POST', csrfToken, body: { ...filter, column: column?.id, offset: column?.nextOffset ?? 0,
      includeTotal: boardId === 'none' || undefined },
  }, signal))
  const result = useQuery({
    ...quiet, queryKey, enabled,
    queryFn: async ({ signal }) => {
      if (!collapsed) return readPrefixes(read, signal, client.getQueryData<Board>(queryKey))
      const { total, acl } = await read(signal)
      return { total, acl, items: [], columns: [] }
    },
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
  const continuation = boardContinuations(client, queryKey, result)
  const pages = new Map(remaining.map((column, index) => [column.id, continuation(requests[index], {
    current: board => board.columns.includes(column),
    append: (board, page) => append(board, column, page),
  })]))
  return { result, pages, current, columns: new Map(current?.columns.map(column => [column.id, column])) }
}
