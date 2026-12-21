import type { QueryClient, QueryKey, UseQueryResult } from '@tanstack/react-query'
import { RecordRequestError } from '../records'
import { listAccessLost } from './ListViewport'

// Only the viewport starts a continuation. Each adapter checks its own
// cursor or offset and applies the response to the latest board, since
// sibling columns can advance independently while the request is in flight.
export function boardContinuations<Board>(client: QueryClient, queryKey: QueryKey, result: UseQueryResult<Board>) {
  const selection = { queryKey, exact: true }
  return function continuation<Page>(request: UseQueryResult<Page>, options: {
    current: (board: Board) => boolean
    append: (board: Board, page: Page) => Board
    invalidCursor?: (error: RecordRequestError) => boolean
  }) {
    async function load() {
      const { data, error } = await request.refetch({ cancelRefetch: false })
      const latest = client.getQueryData<Board>(queryKey)
      if (!latest || !options.current(latest) || client.isFetching(selection)) return
      if (error) {
        // Hide totals and cards immediately when read access changes.
        if (listAccessLost(error)) void client.resetQueries(selection)
        else if (error instanceof RecordRequestError && (error.status === 409 || options.invalidCursor?.(error))) {
          void result.refetch()
        }
        return
      }
      if (!data) return
      try {
        client.setQueryData<Board>(queryKey, options.append(latest, data))
      } catch (conflict) {
        // Another completed column can invalidate a previously checked page.
        if (!(conflict instanceof RecordRequestError)) throw conflict
        if (listAccessLost(conflict)) void client.resetQueries(selection)
        else void result.refetch()
      }
    }
    return { load, error: request.error, pending: result.isFetching || request.isFetching }
  }
}
