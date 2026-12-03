import { QueryClient } from '@tanstack/vue-query';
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
