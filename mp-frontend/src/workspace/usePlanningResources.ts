import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { getRecord, queryRecords, RecordRequestError, type RecordRow } from '../records'
import { quiet } from './runtime'
import { isWipOnly, sectionIdOf, useResourceSections } from './useResourceSections'

// A saved selection can include items beyond the first page. Fetch only
// those IDs, using the current user's read grants and today's versions.
async function restore(ids: string[], signal: AbortSignal) {
  const rows: RecordRow[] = []
  for (let offset = 0; offset < ids.length; offset += 5) {
    await Promise.all(ids.slice(offset, offset + 5).map(async id => {
      try {
        rows.push(await getRecord('PlanningResource', id, { includeAvatar: false, includeCover: false }, signal))
      } catch (error) {
        if (!(error instanceof RecordRequestError && [403, 404].includes(error.status))) throw error
      }
    }))
  }
  return rows
}

export function useSelectedResources(ids: string[], enabled = true) {
  return useQuery({
    ...quiet, queryKey: ['crm', 'planning', 'selected', ids], enabled: enabled && !!ids.length,
    queryFn: ({ signal }) => restore(ids, signal),
  })
}

export type ResourceScope = { category: RecordRow; resources: RecordRow[]; refresh?: () => void }

export function usePlanningResources(csrfToken: string, selection?: string[], scope?: ResourceScope) {
  const resources = useInfiniteQuery({
    ...quiet, enabled: !scope, queryKey: ['crm', 'planning', 'resources'], initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => queryRecords('PlanningResource',
      { includeAvatar: false, includeCover: false, cursor: pageParam, limit: 200 }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const listed = scope ? scope.resources.filter(row => sectionIdOf(row) === scope.category.id)
    : resources.isError ? [] : resources.data?.pages.flatMap(page => page.items) ?? []
  const byId = new Map<string, RecordRow>(listed.map(row => [row.id, row]))
  const missing = scope ? [] : [...new Set(selection)].filter(id => !byId.has(id))
  const additional = useSelectedResources(missing, resources.isSuccess)
  if (!scope && resources.isSuccess && additional.isSuccess) for (const row of additional.data) byId.set(row.id, row)
  const rows = [...byId.values()]
  const linked = !scope && rows.some(sectionIdOf)
  const request = useResourceSections(csrfToken, linked)
  const sections = scope ? new Map([[scope.category.id, scope.category]]) : request.data
  for (const row of rows) if (row.bookingRestricted) byId.delete(row.id)
  const inaccessible = selection?.some(id => !byId.has(id))
  for (const row of rows) if (isWipOnly(row, sections)) byId.delete(row.id)
  const defaults = listed.filter(row => byId.has(row.id) &&
    (scope || row.ruleStates?.showInCalendar?.visible === false || row.values.showInCalendar !== false))
  const picked = selection ? [...new Set(selection)] : defaults.slice(0, scope ? 100 : 1).map(row => row.id)
  const loading = !scope && (resources.isPending || !!missing.length && resources.isSuccess && additional.isPending || linked && request.isPending)
  const ids = picked.filter(id => byId.has(id))
  const selected = ids.map(id => byId.get(id)!)
  const pendingReview = !loading && ids.length !== picked.length
  const skippedWip = rows.some(row => !row.bookingRestricted && !byId.has(row.id) && picked.includes(row.id))
  function reload() {
    if (scope) return scope.refresh?.()
    void resources.refetch()
    if (linked) void request.refetch()
    if (missing.length) void additional.refetch()
  }
  return { resources, additional, loading, selected, ids, byId, pendingReview, sections, reload, skippedWip, inaccessible }
}
