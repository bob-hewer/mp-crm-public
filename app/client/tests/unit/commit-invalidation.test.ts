import { expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { invalidateCommitted } from '@core/query/commit-invalidation';

it.each(['HTTP first', 'WSS first'])('joins exact committed scope work: %s', async () => {
  const cache = new QueryClient();
  let finish!: () => void;
  const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
  const first = invalidateCommitted(cache, { Task: ['a'] }, {}, ['commit'], run);
  const duplicate = invalidateCommitted(cache, { Task: ['a'] }, {}, ['commit'], run);
  expect(run).toHaveBeenCalledTimes(1);
  finish();
  await Promise.all([first, duplicate]);
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['commit'], run);
  expect(run).toHaveBeenCalledTimes(1);
});

it('keeps inverse IDs, relation membership and late worker commits', async () => {
  const cache = new QueryClient();
  const run = vi.fn(async () => {});
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['commit'], run);
  await invalidateCommitted(cache, { Task: ['a', 'b'] }, { Task: ['a'] }, ['commit'], run);
  expect(run).toHaveBeenLastCalledWith({ Task: ['b'] }, { Task: ['a'] });
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['worker'], run);
  expect(run).toHaveBeenLastCalledWith({ Task: ['a'] }, {});
  expect(run).toHaveBeenCalledTimes(3);
});

it('never deduplicates coarse, absent or mixed commit proof', async () => {
  const cache = new QueryClient();
  const run = vi.fn(async () => {});
  for (let index = 0; index < 2; index++) {
    await invalidateCommitted(cache, { Task: null }, {}, ['commit'], run);
    await invalidateCommitted(cache, { Task: ['a'] }, undefined, ['commit'], run);
    await invalidateCommitted(cache, { Task: ['a'] }, {}, ['one', 'two'], run);
    await invalidateCommitted(cache, { Task: ['a'] }, {}, undefined, run);
  }
  expect(run).toHaveBeenCalledTimes(8);
});

it('retries failed coverage and safely evicts old receipts', async () => {
  const cache = new QueryClient();
  const run = vi.fn(async () => {});
  run.mockRejectedValueOnce(new Error('offline'));
  await expect(invalidateCommitted(cache, { Task: ['a'] }, {}, ['old'], run)).rejects.toThrow();
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['old'], run);
  for (let index = 0; index < 256; index++)
    await invalidateCommitted(cache, { Task: ['a'] }, {}, [`commit-${index}`], run);
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['old'], run);
  expect(run).toHaveBeenCalledTimes(259);
});

it('does not reuse receipts across cache or authorization epochs', async () => {
  const cache = new QueryClient();
  const run = vi.fn(async () => {});
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['commit'], run);
  cache.setQueryData(['identity'], { id: 'another-actor' });
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['commit'], run);
  cache.clear();
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['commit'], run);
  await invalidateCommitted(cache, undefined, undefined, undefined, run);
  await invalidateCommitted(cache, { Task: ['a'] }, {}, ['commit'], run);
  expect(run).toHaveBeenCalledTimes(5);
});
