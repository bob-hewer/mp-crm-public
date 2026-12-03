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
    for (const query of cache.getQueryCache().findAll(filters)) {
      const next = project(query.state.data, query);
      if (next === undefined || next === query.state.data) continue;
      const { isInvalidated, dataUpdatedAt } = query.state;
      cache.setQueryData(query.queryKey, next, { updatedAt: dataUpdatedAt });
      if (isInvalidated) query.invalidate();
    }
  });
}
