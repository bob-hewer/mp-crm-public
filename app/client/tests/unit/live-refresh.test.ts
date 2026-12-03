import { expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/vue-query';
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
