import { useQueries } from '@tanstack/react-query'
import type { RecordRow } from '../records'
import { quiet, readCapabilities } from './runtime'
import type { Schema } from './schema'

// Keep grants tied to the versions of the rows shown on each page. The
// capabilities endpoint accepts at most one page of 200 IDs per request.
export function usePageRights(schema: Schema | undefined, pages: { items: RecordRow[] }[], csrfToken: string) {
  const rights = useQueries({ queries: schema ? pages.map(({ items }) => {
    const ids = items.map(row => row.id)
    return {
      ...quiet, enabled: ids.length > 0, queryKey: ['crm', 'rights', schema.object, schema.revision, ids, items.map(row => row.version)],
      queryFn: ({ signal }: { signal: AbortSignal }) => readCapabilities({ schema, csrfToken }, ids, false, signal),
    }
  }) : [] })
  const grants = new Map(rights.flatMap(page => page.isError ? [] : page.data ?? []).map(row => [row.id, row]))
  return { rights, grants }
}
