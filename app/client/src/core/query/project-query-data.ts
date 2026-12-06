import {
  notifyManager,
  type Query,
  type QueryClient,
  type QueryFilters,
} from '@tanstack/vue-query';

/** Project values without certifying cached selection membership as newly read. */
export function projectQueryData(
  cache: QueryClient,
  filters: QueryFilters,
  project: (current: unknown, query: Query) => unknown,
): void {
  notifyManager.batch(() => {
    for (const query of cache.getQueryCache().findAll(filters))
      projectCachedQuery(cache, query, project);
  });
}

export function projectCachedQuery(
  cache: QueryClient,
  query: Query,
  project: (current: unknown, query: Query) => unknown,
): void {
  const { data, isInvalidated, dataUpdatedAt } = query.state;
  const next = project(data, query);
  if (next === undefined || next === data) return;
  cache.setQueryData(query.queryKey, next, { updatedAt: dataUpdatedAt });
  if (isInvalidated) query.invalidate();
}
