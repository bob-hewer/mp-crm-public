import type { QueryClient, Query } from '@tanstack/vue-query';
import {
  recordsAffected,
  queryObjectsAffected,
  recordQueryOwnedBy,
  type RecordScopes,
} from './record-scopes';
import { keys } from './keys';
import { conditionDependenciesAffected } from './record-scopes';
import { clearRecordRelationPreviews } from '@core/records/record-cache';
import { invalidateCommitted } from './commit-invalidation';
import { selectionUnchanged, type CommittedFields } from './selection-refresh';
import { projectQueryData } from './project-query-data';
import { refreshLiveQueries } from './live-refresh';

/** These resources are invalidated by commits/configuration events and reconnect. */
export function configureLiveQueries(cache: QueryClient): void {
  for (const key of ['records', 'metadata', 'record-actions', 'navigation', 'resources'])
    cache.setQueryDefaults([key], { staleTime: Infinity, refetchOnWindowFocus: false });
}

interface RecordRemoval {
  objectKey: string;
  id: string;
}
const removing = new WeakMap<QueryClient, Set<RecordRemoval>>();

function removalPending(cache: QueryClient, query: Query): boolean {
  return [...(removing.get(cache) ?? [])].some((record) =>
    recordQueryOwnedBy(query.queryKey, record.objectKey, record.id),
  );
}

/** Fence only this command's addressed reads; collection invalidation stays live. */
export async function withRecordRemoval(
  cache: QueryClient,
  record: RecordRemoval,
  command: () => Promise<unknown>,
): Promise<void> {
  const pending = removing.get(cache) ?? new Set<RecordRemoval>();
  const intent = { objectKey: record.objectKey, id: record.id };
  removing.set(cache, pending);
  pending.add(intent);
  const filters = {
    queryKey: keys.records,
    predicate: (query: Query) => recordQueryOwnedBy(query.queryKey, record.objectKey, record.id),
  };
  let committed = false;
  try {
    await cache.cancelQueries(filters);
    await command();
    await cache.cancelQueries(filters);
    // Observers retain their last display until navigation unmounts the card;
    // neither HTTP nor a delayed live notice can refetch its retired resources.
    cache.removeQueries(filters);
    committed = true;
  } finally {
    pending.delete(intent);
    if (!pending.size) removing.delete(cache);
    if (!committed) void invalidateRecords(cache, { [record.objectKey]: [record.id] });
  }
}

/** Capture before a projection clears stale decoration and its dependency declaration. */
export function captureRecordQueryDependencies(
  cache: QueryClient,
  scopes: RecordScopes,
): ReadonlySet<string> {
  return new Set(
    cache
      .getQueryCache()
      .findAll({ queryKey: keys.records })
      .filter(
        (query) =>
          queryObjectsAffected(query, scopes) &&
          conditionDependenciesAffected(query.queryKey, query.state.data, scopes),
      )
      .map((query) => query.queryHash),
  );
}

export function invalidateRecords(
  cache: QueryClient,
  scopes?: RecordScopes,
  relations?: RecordScopes,
  captured: ReadonlySet<string> = new Set(),
  commitIds?: readonly string[],
  change?: CommittedFields,
  options: { preserveRelationDisplay?: boolean } = {},
): Promise<void> {
  return invalidateCommitted(cache, scopes, relations, commitIds, (remaining, edges) =>
    refreshRecords(
      cache,
      remaining,
      edges,
      captured,
      change,
      options.preserveRelationDisplay !== false,
    ),
  );
}

function refreshRecords(
  cache: QueryClient,
  scopes: RecordScopes | undefined,
  relations: RecordScopes | undefined,
  captured: ReadonlySet<string>,
  change: CommittedFields | undefined,
  preserveDisplay: boolean,
): Promise<void> {
  const capturedQueries = new Set(captured);
  if (scopes)
    for (const hash of captureRecordQueryDependencies(cache, scopes)) capturedQueries.add(hash);
  projectQueryData(
    cache,
    {
      queryKey: keys.records,
      predicate: (query: Query) =>
        (!preserveDisplay || !removalPending(cache, query)) &&
        (scopes === undefined || queryObjectsAffected(query, scopes)),
    },
    (current) => {
      const next = clearRecordRelationPreviews(current, scopes, relations, preserveDisplay);
      // Returning the same value still publishes a Query success update. Bail out
      // so unrelated commits do not wake observers or rebuild live interests.
      return next === current ? undefined : next;
    },
  );
  const affectedQuery = (query: Query) =>
    !removalPending(cache, query) &&
    (scopes === undefined ||
      capturedQueries.has(query.queryHash) ||
      (recordsAffected(query.queryKey, scopes, relations) &&
        !selectionUnchanged(query, scopes, relations, change)) ||
      (queryObjectsAffected(query, scopes) &&
        conditionDependenciesAffected(query.queryKey, query.state.data, scopes)));
  const purge = preserveDisplay
    ? undefined
    : () =>
        projectQueryData(cache, { queryKey: keys.records, predicate: affectedQuery }, (current) => {
          const next = clearRecordRelationPreviews(current, scopes, relations, false);
          return next === current ? undefined : next;
        });
  return Promise.all([
    refreshLiveQueries(cache, { queryKey: keys.records, predicate: affectedQuery }, purge),
    refreshLiveQueries(cache, { queryKey: keys.operations }),
  ]).then(() => undefined);
}
export async function invalidateConfiguration(cache: QueryClient): Promise<void> {
  await Promise.all([
    cache.invalidateQueries({ queryKey: keys.metadata }),
    cache.invalidateQueries({ queryKey: keys.configuration }),
    cache.invalidateQueries({ queryKey: keys.navigation }),
    cache.invalidateQueries({ queryKey: ['translations'] }),
    invalidateRecords(cache, undefined, undefined, new Set(), undefined, undefined, {
      preserveRelationDisplay: false,
    }),
  ]);
}
