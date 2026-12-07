import { QueryClient, QueryObserver } from '@tanstack/vue-query';
import { expect, it } from 'vitest';
import { presentationFilters, refreshPresentation } from '@core/query/presentation-invalidation';

it('invalidates only the affected layout, its card descriptor and cached variants', async () => {
  const cache = new QueryClient();
  const affected = [
    ['metadata', 'object', 'Invoice'],
    ['metadata', 'layout', 'Invoice', 'detail', 'default'],
    ['metadata', 'layout', 'Invoice', 'compact'],
  ];
  const unrelated = [
    ['metadata', 'object', 'User'],
    ['metadata', 'layout', 'Invoice', 'kanban'],
    ['records', 'one', 'Invoice', 'first'],
    ['navigation'],
  ];
  for (const key of [...affected, ...unrelated]) cache.setQueryData(key, {});
  await refreshPresentation(cache, presentationFilters(['objects/Invoice/layouts/detail.json'])!);
  for (const key of affected) expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
  for (const key of unrelated) expect(cache.getQueryState(key)?.isInvalidated).toBe(false);
  expect(presentationFilters(['objects/Invoice/fields.json'])).toBeUndefined();
  cache.clear();
});

it('refreshes only table projections whose published list layout changed', async () => {
  const cache = new QueryClient();
  const automatic = ['records', 'Invoice', 'page', { hydrateRelations: { limit: 2 } }];
  const affected = [
    ['metadata', 'layout', 'Invoice', 'list'],
    ['records', 'Invoice', 'page', { hydrateRelations: { limit: 2, fields: ['owner'] } }],
    ['records', 'Invoice', 'widget-table'],
  ];
  const unrelated = [
    ['records', 'Quote', 'page'],
    ['records', 'Invoice', 'one', 'first'],
    ['records', 'Invoice', 'board'],
    ['metadata', 'layout', 'Invoice', 'detail'],
  ];
  for (const key of [automatic, ...affected, ...unrelated])
    cache.setQueryData(key, { layout: 'previous' });
  const observer = new QueryObserver(cache, {
    queryKey: automatic,
    queryFn: async () => ({ layout: 'published' }),
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  try {
    await refreshPresentation(cache, presentationFilters(['objects/Invoice/layouts/list.json'])!);
    expect(observer.getCurrentResult().data).toEqual({ layout: 'published' });
    for (const key of affected) expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
    for (const key of unrelated) expect(cache.getQueryState(key)?.isInvalidated).toBe(false);
  } finally {
    stop();
    cache.clear();
  }
});
