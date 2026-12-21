import { useQueries } from '@tanstack/react-query'
import type { RecordRow } from '../records'
import { quiet, readCapabilities } from './runtime'
import type { Schema } from './schema'

export function useBoardRights(schema: Schema | undefined, rows: RecordRow[], csrfToken: string) {
  const pages = []
  if (schema) for (let index = 0; index < rows.length; index += 200) pages.push({ items: rows.slice(index, index + 200) })
  const { rights, grants } = usePageRights(schema, pages, csrfToken)
  const checking = rights.some(page => page.isFetching)
  return {
    rights, grants,
    access(row: RecordRow): 'checking' | 'granted' | 'denied' {
      const grant = grants.get(row.id)
      if (grant?.version !== row.version) return checking ? 'checking' : 'denied'
      return grant.actions.includes('update') ? 'granted' : 'denied'
    },
  }
}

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
  const grants = new Map<string, Awaited<ReturnType<typeof readCapabilities>>[number]>()
  for (const [index, page] of rights.entries()) {
    // The last occurrence supplies the displayed row. Its capability request
    // can still be pending or omit the ID, even when the version is unchanged.
    for (const row of pages[index].items) grants.delete(row.id)
    if (!page.isError) for (const grant of page.data ?? []) grants.set(grant.id, grant)
  }
  return { rights, grants }
}
