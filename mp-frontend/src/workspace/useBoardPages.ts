import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { RecordRequestError } from '../records'
import { readBoard, type BoardPage, type BoardRequest, type Lane } from './board-model'
import { quiet, type Screen } from './runtime'

// A cursor tracks a position. A concurrent move can put a card
// we already show into the next page, even when the column count is unchanged.
function extend(board: BoardPage, next: BoardPage, indices: number[]): BoardPage {
  if (next.scope.acl !== board.scope.acl) throw new RecordRequestError(403)
  if (next.boardVersion !== board.boardVersion) throw new RecordRequestError(409)
  const seen = new Set(board.columns.flatMap(column => column.items.map(row => row.id)))
  const columns = [...board.columns]
  for (const [index, page] of next.columns.entries()) {
    const lane = indices[index]
    const previous = columns[lane]
    if (previous.total !== page.total || previous.nextCursor === page.nextCursor || !page.items.length) throw new RecordRequestError(409)
    for (const row of page.items) {
      if (seen.has(row.id)) throw new RecordRequestError(409)
      seen.add(row.id)
    }
    columns[lane] = { ...page, items: [...previous.items, ...page.items] }
  }
  return { ...board, columns }
}

// Refresh the loaded prefixes in one cache update. The old cursors may no
// longer exist after an edit, a live update or a change of manual order.
async function readWindow(screen: Screen, base: BoardRequest, groups: Lane[], signal: AbortSignal, previous?: BoardPage) {
  let board = await readBoard(screen, base, groups.map(({ value }) => ({ value })), signal)
  if (!previous || previous.scope.acl !== board.scope.acl) return board
  // A drop after the last loaded card can increase a full prefix by one.
  const depths = previous.columns.map((column, index) =>
    column.items.length + Number(board.columns[index].total > column.total))
  for (;;) {
    const indices = board.columns.flatMap((column, i) => column.nextCursor && column.items.length < depths[i] ? [i] : [])
    if (!indices.length) return board
    const requested = indices.map(i => ({ value: groups[i].value, cursor: board.columns[i].nextCursor }))
    board = extend(board, await readBoard(screen, base, requested, signal), indices)
  }
}

export function useBoardPages(screen: Screen, base: BoardRequest, groups: Lane[]) {
  const client = useQueryClient()
  const queryKey = ['crm', 'kanban', base.object, screen.schema.revision, base, groups.map(group => group.value)]
  const result = useQuery({
    ...quiet, queryKey,
    queryFn: ({ signal }) => readWindow(screen, base, groups, signal, client.getQueryData<BoardPage>(queryKey)),
  })
  const current = result.data
  const remaining = current?.columns.flatMap((column, index) =>
    column.nextCursor ? [{ index, cursor: column.nextCursor }] : []) ?? []
  // Only the column viewport starts a continuation. A retry reuses just its
  // own cursor. Unmounting the view cancels all outstanding reads.
  const requests = useQueries({ queries: remaining.map(({ index, cursor }) => ({
    ...quiet, enabled: false,
    queryKey: [...queryKey, current?.scope.acl, current?.boardVersion, index, cursor],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const next = await readBoard(screen, base, [{ value: groups[index].value, cursor }], signal)
      const board = client.getQueryData<BoardPage>(queryKey)
      if (!board || board.columns[index].nextCursor !== cursor) throw new RecordRequestError(409)
      return extend(board, next, [index]).columns[index]
    },
  })) })
  const pages = new Map(remaining.map(({ index }, i) => {
    const request = requests[i]
    async function load() {
      const response = await request.refetch({ cancelRefetch: false })
      const latest = client.getQueryData<BoardPage>(queryKey)
      // Another column may have advanced independently. Only replace this
      // prefix if it still belongs to the exact selection that requested it.
      if (!latest || !current || latest.scope.acl !== current.scope.acl || latest.boardVersion !== current.boardVersion ||
        latest.columns[index] !== current.columns[index] || client.isFetching({ queryKey, exact: true })) return
      if (response.error) {
        if (response.error instanceof RecordRequestError) {
          const { status } = response.error
          // Never expose the old totals while waiting for a new ACL snapshot.
          if ([401, 403, 404].includes(status)) void client.resetQueries({ queryKey, exact: true })
          else if (status === 400 || status === 409) void result.refetch()
        }
        return
      }
      if (!response.data) return
      const columns = [...latest.columns]
      columns[index] = response.data
      client.setQueryData(queryKey, { ...latest, columns })
    }
    return [index, { load, error: request.error, pending: result.isFetching || request.isFetching }]
  }))
  return { result, pages }
}
