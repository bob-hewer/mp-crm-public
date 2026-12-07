import type { QueryClient } from '@tanstack/vue-query';
import type { RecordColorProjection, RecordEnvelope } from '@core/records/contracts';
import { projectCachedQuery } from './project-query-data';

export type ReadTableColors = (
  objectKey: string,
  ids: readonly string[],
) => Promise<readonly RecordColorProjection[]>;

interface ColorPage {
  items: readonly RecordEnvelope[];
  selectionDependencies?: readonly string[] | null;
}

export async function refreshTableColors(
  cache: QueryClient,
  object: string,
  read: ReadTableColors,
  isCurrent: () => boolean,
) {
  const queryCache = cache.getQueryCache();
  const tables = () =>
    queryCache.findAll({
      queryKey: ['records', object],
      predicate: ({ queryKey }) => queryKey[2] === 'page' || queryKey[2] === 'widget-table',
    });
  // Reads that predate this notice may still deliver the old colors. Let them
  // finish so their rows receive the same patch as the other cached pages.
  await Promise.allSettled(
    tables().flatMap((query) =>
      query.state.fetchStatus === 'fetching' && query.promise ? [query.promise] : [],
    ),
  );
  if (!isCurrent()) return;
  const targets = tables().map((query) => ({
    query,
    page: query.state.data as ColorPage | undefined,
  }));
  const ids = [
    ...new Set(
      targets.flatMap(({ page }) => {
        return page?.items?.filter((row) => row.objectKey === object).map((row) => row.id) ?? [];
      }),
    ),
  ];
  const batches: Promise<readonly RecordColorProjection[]>[] = [];
  for (let offset = 0; offset < ids.length; offset += 100)
    batches.push(read(object, ids.slice(offset, offset + 100)));
  if (!batches.length) return;
  const results = await Promise.all(batches);
  if (!isCurrent()) return;
  const colors = new Map(results.flat().map((entry) => [entry.id, entry]));
  for (const { query, page } of targets) {
    // A replacement page loaded after the commit already owns its current colors.
    if (queryCache.get(query.queryHash) !== query || query.state.data !== page || !page?.items)
      continue;
    let changed = false;
    const items = page.items.map((row) => {
      const color = colors.get(row.id);
      if (row.objectKey !== object || color?.version !== row.version) return row;
      const presentationColor = color.presentationColor ?? undefined;
      const presentationRules = color.presentationRules?.length
        ? color.presentationRules
        : undefined;
      if (
        presentationColor === row.presentationColor &&
        JSON.stringify(presentationRules) === JSON.stringify(row.presentationRules)
      )
        return row;
      changed = true;
      return { ...row, presentationColor, presentationRules };
    });
    // A new condition may depend on fields absent from the previous proof.
    const selectionDependencies = Array.isArray(page.selectionDependencies)
      ? null
      : page.selectionDependencies;
    if (changed || selectionDependencies !== page.selectionDependencies)
      projectCachedQuery(cache, query, () => ({ ...page, items, selectionDependencies }));
  }
}
