import { useQueries } from '@tanstack/react-query'
import { RecordRequestError, request, type RecordRow } from '../records'
import { capabilities, quiet } from './runtime'
import type { Schema } from './schema'

// Keep grants tied to the versions of the rows shown on each page. The
// capabilities endpoint accepts at most one page of 200 IDs per request.
export function useTaskRights(schema: Schema | undefined, pages: { items: RecordRow[] }[], csrfToken: string) {
  const rights = useQueries({ queries: schema ? pages.map(({ items }) => {
    const ids = items.map(row => row.id)
    return {
      ...quiet, enabled: ids.length > 0, queryKey: ['crm', 'rights', schema.object, schema.revision, ids, items.map(row => row.version)],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const result = capabilities.parse(await request('records/' + schema.object + '/capabilities', {
          method: 'POST', csrfToken, body: { ids },
        }, signal))
        if (result.revision !== schema.revision) throw new RecordRequestError(409)
        return result.items
      },
    }
  }) : [] })
  const grants = new Map(rights.flatMap(page => page.isError ? [] : page.data ?? []).map(row => [row.id, row]))
  return { rights, grants }
}
