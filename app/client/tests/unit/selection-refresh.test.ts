import { expect, it } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { selectionUnchanged, type CommittedFields } from '@core/query/selection-refresh';
import { invalidateRecords } from '@core/query/invalidation';

const change: CommittedFields = {
  objectKey: 'Task',
  id: 'a',
  fields: ['description'],
  modelRevision: 'model',
  policyRevision: 3,
};
const proof = {
  modelRevision: 'model',
  policyRevision: 3,
  selectionDependencies: ['status', 'amount'],
};

it('keeps table and board coverage for unrelated committed fields only', async () => {
  const cache = new QueryClient();
  const table = ['records', 'Task', 'page'];
  const board = ['records', 'Task', 'kanban-board'];
  cache.setQueryData(table, { ...proof, items: [] });
  cache.setQueryData(board, { ...proof, pages: [{ ...proof, items: [] }] });
  await invalidateRecords(cache, { Task: ['a'] }, {}, new Set(), undefined, change);
  expect(cache.getQueryState(table)?.isInvalidated).toBe(false);
  expect(cache.getQueryState(board)?.isInvalidated).toBe(false);
  await invalidateRecords(cache, { Task: ['a'] }, {}, new Set(), undefined, {
    ...change,
    fields: ['amount'],
  });
  expect(cache.getQueryState(table)?.isInvalidated).toBe(true);
  expect(cache.getQueryState(board)?.isInvalidated).toBe(true);
  cache.clear();
});

it.each([
  { selectionDependencies: null },
  { selectionDependencies: undefined },
  { modelRevision: 'other' },
  { policyRevision: 4 },
])('fails closed for incomplete or stale proof %j', (override) => {
  const cache = new QueryClient();
  const key = ['records', 'Task', 'page'];
  cache.setQueryData(key, { ...proof, ...override, items: [] });
  const query = cache.getQueryCache().find({ queryKey: key })!;
  expect(selectionUnchanged(query, { Task: ['a'] }, {}, change)).toBe(false);
  cache.clear();
});

it('keeps external, relation, mixed IDs and calendar invalidations conservative', () => {
  const cache = new QueryClient();
  const key = ['records', 'Task', 'page'];
  cache.setQueryData(key, { ...proof, items: [] });
  const query = cache.getQueryCache().find({ queryKey: key })!;
  expect(selectionUnchanged(query, { Task: ['a'] }, {}, undefined)).toBe(false);
  expect(selectionUnchanged(query, { Task: ['a'] }, { Task: ['a'] }, change)).toBe(false);
  expect(selectionUnchanged(query, { Task: ['a', 'b'] }, {}, change)).toBe(false);
  expect(selectionUnchanged(query, { Task: null }, {}, change)).toBe(false);
  cache.setQueryData(['records', 'Task', 'calendar'], { ...proof, events: [] });
  expect(
    selectionUnchanged(
      cache.getQueryCache().find({ queryKey: ['records', 'Task', 'calendar'] })!,
      { Task: ['a'] },
      {},
      change,
    ),
  ).toBe(false);
  cache.clear();
});
