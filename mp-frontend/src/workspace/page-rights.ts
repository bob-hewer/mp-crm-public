import { useQueries } from '@tanstack/react-query'
import { useState } from 'react'
import type { RecordRow } from '../records'
import { quiet, readCapabilities, useSubject } from './runtime'
import type { Schema } from './schema'

type Page = { items: Pick<RecordRow, 'id' | 'version'>[] }
type BoardScope = { subject?: string; acl?: number; backlogAcl?: number }

// A continuation can insert rows before every other column. Keep the original
// request boundaries so those cards never lose access while new grants load.
function boardPages(previous: Page[], rows: RecordRow[]) {
  const remaining = new Map(rows.map(row => [row.id, row.version]))
  const pages = previous.filter(page => page.items.every(row => remaining.get(row.id) === row.version))
  for (const page of pages) for (const row of page.items) remaining.delete(row.id)
  if (!remaining.size && pages.length === previous.length) return previous
  let batch: Page | undefined
  for (const [id, version] of remaining) {
    if (!batch || batch.items.length === 200) {
      batch = { items: [] }
      pages.push(batch)
    }
    batch.items.push({ id, version })
  }
  return pages
}

export function useBoardRights(schema: Schema | undefined, rows: RecordRow[], csrfToken: string, acl?: number, backlogAcl?: number) {
  const [previous, remember] = useState<Page[]>([])
  const pages = boardPages(previous, schema ? rows : [])
  if (previous !== pages) remember(pages)
  const subject = useSubject()
  const { rights, grants } = usePageRights(schema, pages, csrfToken, { subject, acl, backlogAcl })
  const checking = new Set(rights.flatMap((page, index) => page.isFetching ? pages[index].items.map(row => row.id) : []))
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
  const rights = useQueries({ queries: schema ? pages.map(({ items }) => {
    const ids = items.map(row => row.id)
    return {
      ...quiet, enabled: ids.length > 0,
      queryKey: ['crm', 'rights', schema.object, schema.revision, ids, items.map(row => row.version), ...board ? [board] : []],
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
