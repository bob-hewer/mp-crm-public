import { expect, it, vi } from 'vitest';
import { hashKey, QueryClient, QueryObserver } from '@tanstack/vue-query';
import { invalidateRecords } from '@core/query/invalidation';

it('does not serialize unrelated objects and retains a trailing read for the changed object', async () => {
  const cache = new QueryClient();
  const taskKey = ['records', 'Task', 'page'];
  const otherKey = ['records', 'Other', 'page'];
  cache.setQueryData(taskKey, { version: 0 });
  cache.setQueryData(otherKey, { version: 0 });
  let finish!: (value: { version: number }) => void;
  const slow = vi.fn(() =>
    slow.mock.calls.length === 1
      ? new Promise<{ version: number }>((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ version: 2 }),
  );
  const task = new QueryObserver(cache, { queryKey: taskKey, queryFn: slow, staleTime: Infinity });
  const other = new QueryObserver(cache, {
    queryKey: otherKey,
    queryFn: async () => ({ version: 1 }),
    staleTime: Infinity,
  });
  const stopTask = task.subscribe(() => {});
  const stopOther = other.subscribe(() => {});
  const first = invalidateRecords(cache, { Task: null });
  await vi.waitFor(() => expect(slow).toHaveBeenCalledOnce());
  const trailing = invalidateRecords(cache, { Task: null });
  await invalidateRecords(cache, { Other: null });
  expect(cache.getQueryData(otherKey)).toEqual({ version: 1 });
  expect(cache.getQueryData(taskKey)).toEqual({ version: 0 });
  finish({ version: 1 });
  await Promise.all([first, trailing]);
  expect(slow).toHaveBeenCalledTimes(2);
  expect(cache.getQueryData(taskKey)).toEqual({ version: 2 });
  stopTask();
  stopOther();
  cache.clear();
});

it('purges configuration refresh projections without rescanning every record query for each entry', async () => {
  const cache = new QueryClient();
  for (let index = 0; index < 12; index++) {
    cache.setQueryData(['records', 'table', 'Task', index], {
      items: [{ objectKey: 'Task', id: String(index), relationPreviews: { owner: null } }],
    });
  }
  const scan = vi.spyOn(cache.getQueryCache(), 'findAll');
  await invalidateRecords(cache, undefined, undefined, new Set(), undefined, undefined, {
    preserveRelationDisplay: false,
  });
  const scansOfRecordFamily = scan.mock.calls.filter(
    ([filter]) => filter?.queryKey?.[0] === 'records' && !filter.exact,
  );
  expect(scansOfRecordFamily.length).toBeLessThanOrEqual(2);
  expect(cache.getQueryData(['records', 'table', 'Task', 0])).toEqual({
    items: [{ objectKey: 'Task', id: '0', relationPreviews: {} }],
  });
  cache.clear();
});

it('refreshes known query instances without rehashing each key against the whole cache', async () => {
  const hash = vi.fn(hashKey);
  const cache = new QueryClient({ defaultOptions: { queries: { queryKeyHashFn: hash } } });
  const keys = Array.from({ length: 12 }, (_, index) => [
    'records',
    'Task',
    'page',
    { filters: [{ field: 'name', op: 'eq', value: String(index) }] },
  ]);
  for (const key of keys) cache.setQueryData(key, { items: [] });
  hash.mockClear();

  await invalidateRecords(cache, { Task: null });

  expect(hash.mock.calls.length).toBe(0);
  expect(keys.map((key) => cache.getQueryState(key)?.isInvalidated)).toEqual(keys.map(() => true));
  cache.clear();
});
