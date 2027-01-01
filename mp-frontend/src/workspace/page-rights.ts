import { RecordRequestError, type RecordRow } from '../records'
import { type readCapabilities, useCapabilityQueries } from './runtime'
import type { Schema } from './schema'

type Page = { items: Pick<RecordRow, 'id' | 'version'>[] }
type BoardScope = { acl?: number; backlogAcl?: number }

export function useBoardRights(schema: Schema | undefined, rows: RecordRow[], csrfToken: string, acl?: number, backlogAcl?: number) {
  return usePageRights(schema, [{ items: rows }], csrfToken, { acl, backlogAcl })
}

// Keep grants tied to the versions of the rows shown on each page. The
// capabilities endpoint accepts at most one page of 200 IDs per request.
export function usePageRights(schema: Schema | undefined, pages: Page[], csrfToken: string, board?: BoardScope) {
  const unique = new Map<string, Page['items'][number]>()
  if (schema) for (const page of pages) for (const row of page.items) unique.set(row.id, row)
  const rowsByQuery = [...unique.values()]
  const rights = useCapabilityQueries(schema, rowsByQuery, csrfToken, false, board)
  const grants = new Map<string, Awaited<ReturnType<typeof readCapabilities>>[number]>()
  for (const page of rights) {
    if (!page.isError) for (const grant of page.data ?? []) grants.set(grant.id, grant)
  }
  const checking = new Set(rights.flatMap((page, index) => page.isFetching || page.isError && !(page.error instanceof RecordRequestError && page.error.status === 403) ? [rowsByQuery[index].id] : []))
  return {
    rights, grants, rowsByQuery,
    access(row: RecordRow): 'checking' | 'granted' | 'denied' {
      const grant = grants.get(row.id)
      if (grant?.version !== row.version) return checking.has(row.id) ? 'checking' : 'denied'
      return grant.actions.includes('update') ? 'granted' : 'denied'
    },
  }
}
