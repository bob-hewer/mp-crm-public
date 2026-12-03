import type { QueryClient } from '@tanstack/vue-query';
import type { RecordScopes } from './record-scopes';

interface Receipt {
  records: RecordScopes;
  relations: RecordScopes;
  done: Promise<void>;
}
const receipts = new WeakMap<QueryClient, Map<string, Receipt>>();

function remaining(incoming: RecordScopes, handled: RecordScopes): RecordScopes {
  const result: RecordScopes = {};
  for (const [object, ids] of Object.entries(incoming)) {
    if (ids === null) result[object] = null;
    else {
      const known = new Set(handled[object] ?? []);
      const missing = ids.filter((id) => !known.has(id));
      if (missing.length) result[object] = missing;
    }
  }
  return result;
}

function remember(target: RecordScopes, scopes: RecordScopes): void {
  for (const [object, ids] of Object.entries(scopes))
    if (ids !== null) target[object] = [...new Set([...(target[object] ?? []), ...ids])];
}

/** Deduplicate only exact IDs covered by one proven committed transaction. */
export function invalidateCommitted(
  cache: QueryClient,
  scopes: RecordScopes | undefined,
  relations: RecordScopes | undefined,
  commitIds: readonly string[] | undefined,
  run: (records: RecordScopes | undefined, relations: RecordScopes | undefined) => Promise<void>,
): Promise<void> {
  const id = commitIds?.length === 1 ? commitIds[0] : undefined;
  if (scopes === undefined) receipts.get(cache)?.clear();
  if (!id || scopes === undefined || relations === undefined) return run(scopes, relations);
  let ledger = receipts.get(cache);
  if (!ledger) {
    ledger = new Map<string, Receipt>();
    receipts.set(cache, ledger);
    const owned = ledger;
    cache.getQueryCache().subscribe((event) => {
      // A receipt from another cache/authentication epoch proves no coverage.
      if (
        event.type === 'removed' ||
        (event.type === 'updated' &&
          event.action.type === 'success' &&
          ['identity', 'metadata'].includes(String(event.query.queryKey[0])))
      )
        owned.clear();
    });
  }
  const entry = ledger.get(id) ?? { records: {}, relations: {}, done: Promise.resolve() };
  const records = remaining(scopes, entry.records);
  const edges = remaining(relations, entry.relations);
  if (!Object.keys(records).length && !Object.keys(edges).length) return entry.done;
  remember(entry.records, records);
  remember(entry.relations, edges);
  ledger.delete(id);
  ledger.set(id, entry);
  while (ledger.size > 256) ledger.delete(ledger.keys().next().value!);
  // Oversized receipts lose optimization, never correctness or freshness.
  const size = [...Object.values(entry.records), ...Object.values(entry.relations)].reduce(
    (total, ids) => total + (ids?.length ?? 0),
    0,
  );
  if (size > 2000) ledger.delete(id);
  entry.done = Promise.all([entry.done, run(records, edges)])
    .then(() => undefined)
    .catch((error: unknown) => {
      if (ledger.get(id) === entry) ledger.delete(id);
      throw error;
    });
  return entry.done;
}
