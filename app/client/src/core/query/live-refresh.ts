import type { Query, QueryClient, QueryFilters } from '@tanstack/vue-query';

interface Refresh {
  again: boolean;
  before: Set<(query: Query) => void>;
  done: Promise<void>;
}
const refreshing = new WeakMap<Query, Refresh>();

/** Each Query owns its trailing read; an unrelated slow response is no barrier. */
export async function refreshLiveQueries(
  cache: QueryClient,
  filters: QueryFilters,
  before?: (query: Query) => void,
): Promise<void> {
  const queries = cache.getQueryCache().findAll(filters);
  if (!queries.length) {
    await cache.invalidateQueries(filters);
    return;
  }
  await Promise.all(
    queries.map((query) => {
      const existing = refreshing.get(query);
      if (existing) {
        existing.again = true;
        if (before) existing.before.add(before);
        return existing.done;
      }
      const job: Refresh = {
        again: false,
        before: new Set(before ? [before] : []),
        done: Promise.resolve(),
      };
      job.done = Promise.resolve()
        .then(async () => {
          do {
            job.again = false;
            // A removed Query belongs to an obsolete cache/actor generation.
            if (cache.getQueryCache().get(query.queryHash) !== query) return;
            // The cache already resolved this instance. An exact key filter
            // hashes the same request again for every cached query it scans.
            const target: QueryFilters = { predicate: (candidate) => candidate === query };
            await cache.cancelQueries(target);
            if (cache.getQueryCache().get(query.queryHash) !== query) return;
            for (const prepare of job.before) prepare(query);
            job.before.clear();
            await cache.invalidateQueries(target, { cancelRefetch: false });
          } while (job.again);
        })
        .finally(() => refreshing.delete(query));
      refreshing.set(query, job);
      return job.done;
    }),
  );
}
