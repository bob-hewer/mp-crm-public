import { useContext } from 'react'
import { useQueries } from '@tanstack/react-query'
import { RecordRequestError, type RecordRow } from '../records'
import { quiet, readCapabilities, RightsRevision, rightsKey, useSubject } from './runtime'
import type { Schema } from './schema'

type Page = { items: Pick<RecordRow, 'id' | 'version'>[] }
type BoardScope = { subject?: string; acl?: number; backlogAcl?: number }

export function useBoardRights(schema: Schema | undefined, rows: RecordRow[], csrfToken: string, acl?: number, backlogAcl?: number) {
  const pages = [{ items: rows }]
  const subject = useSubject()
  const { rights, grants, rowsByQuery } = usePageRights(schema, pages, csrfToken, { subject, acl, backlogAcl })
  const checking = new Set(rights.flatMap((page, index) => page.isFetching || page.isError && !(page.error instanceof RecordRequestError && page.error.status === 403) ? [rowsByQuery[index].id] : []))
  return {
    rights, grants,
    access(row: RecordRow): 'checking' | 'granted' | 'denied' {
      const grant = grants.get(row.id)
      if (grant?.version !== row.version) return checking.has(row.id) ? 'checking' : 'denied'
      return grant.actions.includes('update') ? 'granted' : 'denied'
    },
  }
}

// Keep grants tied to the versions of the rows shown on each page. The
// capabilities endpoint accepts at most one page of 200 IDs per request.
export function usePageRights(schema: Schema | undefined, pages: Page[], csrfToken: string, board?: BoardScope) {
  const subject = useSubject()
  const acl = useContext(RightsRevision)
  const unique = new Map<string, Page['items'][number]>()
  if (schema) for (const page of pages) for (const row of page.items) unique.set(row.id, row)
  const rowsByQuery = [...unique.values()]
  // Query observers share individual decisions with editors. Only the rows
  // that actually need fetching join this turn's transport batches.
  let batch: { ids: string[]; result: ReturnType<typeof readCapabilities> } | undefined
  const rights = useQueries({ queries: schema ? rowsByQuery.map(({ id, version }) => ({
    ...quiet, staleTime: Infinity,
    queryKey: rightsKey(subject, acl, schema, [id], [version], false, board),
    queryFn: async () => {
      if (!batch || batch.ids.length === 200) {
        const ids: string[] = []
        batch = { ids, result: Promise.resolve().then(() => {
          if (batch?.ids === ids) batch = undefined
          return readCapabilities({ schema, csrfToken }, ids)
        }) }
      }
      batch.ids.push(id)
      const items = await batch.result
      return items.filter(item => item.id === id)
    },
  })) : [] })
  const grants = new Map<string, Awaited<ReturnType<typeof readCapabilities>>[number]>()
  for (const page of rights) {
    if (!page.isError) for (const grant of page.data ?? []) grants.set(grant.id, grant)
  }
  return { rights, grants, rowsByQuery }
}
