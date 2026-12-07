import { expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/vue-query';
import { invalidateRecords } from '@core/query/invalidation';
import {
  conditionDependenciesAffected,
  recordsAffected,
  recordQueryObjects,
  queryObjectsAffected,
  recordQueryOwnedBy,
} from '@core/query/record-scopes';

it.each([
  'upper(ref("currentRecord.values.contact\\u002ename"))',
  { source: '{{ coalesce(ref("currentRecord.values.contact\\u002ename"), "none") }}', version: 2 },
])(
  'invalidates an empty filtered page when a related expression source changes (%j)',
  async (source) => {
    const cache = new QueryClient();
    const queryKey = [
      'records',
      'Task',
      'page',
      {
        filters: [
          {
            field: 'name',
            op: 'eq',
            value: { $expr: source },
          },
        ],
      },
    ];
    const queryFn = vi.fn(async () => ({ items: [] }));
    const query = new QueryObserver(cache, { queryKey, queryFn, staleTime: Infinity });
    const unwatch = query.subscribe(() => {});
    try {
      await query.refetch();
      queryFn.mockClear();
      await invalidateRecords(cache, { Contact: ['new-name'] }, {});
      expect(queryFn).toHaveBeenCalledOnce();
      const literal = ['records', 'Task', 'page', { $expr: '"currentRecord.values.contact.name"' }];
      expect(conditionDependenciesAffected(literal, undefined, { Contact: null })).toBe(false);
    } finally {
      unwatch();
      cache.clear();
    }
  },
);

it('distinguishes source-owned reads from lists and external relation dependencies', () => {
  const source = { objectKey: 'Task', recordId: 'removed' };
  const descriptor = { relatedObjects: ['Project'] };
  const owned = [
    ['records', 'Task', 'one', 'removed'],
    ['records', 'Task', 'changes', 'removed', 1],
    ['records', 'Task', 'pipeline', 'removed'],
    ['records', 'authors', 'Task', 'removed'],
    ...['comments', 'feed', 'attachments', 'relations'].map((kind) => [
      'records',
      'Task',
      'removed',
      kind,
    ]),
    ...['relation', 'relation-candidates', 'candidates'].map((kind) => [
      'records',
      kind,
      { anchor: source, descriptor },
    ]),
  ];
  for (const key of owned) expect(recordQueryOwnedBy(key, 'Task', 'removed')).toBe(true);
  const external = [
    ['records', 'Task', 'page'],
    ['records', 'Task', 'trash'],
    ['records', 'Task', 'one', 'other'],
    ['records', 'Other', 'one', 'removed'],
    ['records', 'relation-labels', [source]],
    [
      'records',
      'relation',
      { anchor: { objectKey: 'Project', recordId: 'p' }, descriptor: { relatedObjects: ['Task'] } },
    ],
    ['records', 'relation-previews', descriptor, [source, { ...source, recordId: 'other' }]],
    ['creation-title', 'Task', 'removed'],
  ];
  for (const key of external) expect(recordQueryOwnedBy(key, 'Task', 'removed')).toBe(false);
});

it.each([1, 10, 100])('does not traverse rows of %i unrelated cached pages', async (pages) => {
  const cache = new QueryClient();
  const visit = vi.fn(() =>
    Array.from({ length: 20 }, (_, id) => ({ id: String(id), objectKey: 'Contact' })),
  );
  for (let page = 0; page < pages; page++) {
    const key = ['records', 'Contact', 'page', page];
    cache.setQueryData(key, {
      get items() {
        return visit();
      },
    });
    const query = cache.getQueryCache().find({ queryKey: key })!;
    queryObjectsAffected(query, { Contact: null });
  }
  visit.mockClear();
  await invalidateRecords(cache, { Unrelated: ['one'] }, {});
  expect(visit).not.toHaveBeenCalled();
  cache.clear();
});

it('reuses dependency discovery and replaces it when query coverage changes', () => {
  const cache = new QueryClient();
  const key = ['records', 'Project', 'page'];
  const items = vi.fn(() => [
    {
      id: 'p',
      objectKey: 'Project',
      relationPreviews: { tasks: { dependencies: ['Task'], items: [] } },
    },
  ]);
  cache.setQueryData(key, {
    get items() {
      return items();
    },
  });
  const query = cache.getQueryCache().find({ queryKey: key })!;
  expect(queryObjectsAffected(query, { Task: null })).toBe(true);
  const reads = items.mock.calls.length;
  for (let i = 0; i < 100; i++)
    expect(queryObjectsAffected(query, { Unrelated: null })).toBe(false);
  expect(items).toHaveBeenCalledTimes(reads);
  cache.setQueryData(key, {
    items: [
      {
        id: 'p',
        objectKey: 'Project',
        relationPreviews: { users: { dependencies: ['User'], items: [] } },
      },
    ],
  });
  expect(queryObjectsAffected(query, { Task: null })).toBe(false);
  expect(queryObjectsAffected(query, { User: null })).toBe(true);
  cache.clear();
});

it('does not publish data updates for unchanged query payloads', async () => {
  const cache = new QueryClient();
  const key = ['records', 'Contact', 'page'];
  cache.setQueryData(key, { items: [{ id: 'contact', objectKey: 'Contact', values: {} }] });
  const before = cache.getQueryState(key);
  const changed = vi.fn();
  const stop = cache.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.query.queryKey === key) changed();
  });
  await invalidateRecords(cache, { Task: ['task'] }, {});
  expect(cache.getQueryState(key)).toBe(before);
  expect(changed).not.toHaveBeenCalled();
  stop();
  cache.clear();
});

it('subscribes and invalidates preview dependencies in all infinite-query pages', async () => {
  const cache = new QueryClient();
  const key = ['records', 'Project', 'kanban', 'active'];
  const data = {
    pages: [
      { items: [] },
      {
        items: [
          {
            id: 'p',
            objectKey: 'Project',
            relationPreviews: {
              tasks: { dependencies: ['Task'], items: [], total: 0 },
            },
          },
        ],
      },
    ],
    pageParams: [0, 50],
  };
  cache.setQueryData(key, data);
  expect(recordQueryObjects(key, data)).toEqual(new Set(['Project', 'Task']));
  await invalidateRecords(cache, { Task: ['new-target'] }, {});
  expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
  expect(cache.getQueryData<typeof data>(key)?.pages[1]?.items[0]?.relationPreviews).toEqual({
    tasks: { dependencies: ['Task'], items: [], total: 0, displayOnly: true },
  });
  cache.clear();
});

it('invalidates the changed detail, all its object views and dependencies without touching unrelated data or actions', async () => {
  const cache = new QueryClient();
  const affected = [
    ['records', 'Task', 'one', 'a'],
    ['records', 'Task', 'changes', 'a', 1],
    ['records', 'Task', 'page', { search: 'outside the current page' }],
    ['records', 'Task', 'kanban'],
    ['records', 'Task', 'calendar'],
    ['records', 'relation-labels', [{ objectKey: 'Task', recordId: 'a' }]],
    [
      'records',
      'relation',
      { anchor: { objectKey: 'Project', recordId: 'p' }, descriptor: { relatedObjects: ['Task'] } },
    ],
  ];
  const untouched = [
    ['records', 'Task', 'one', 'b'],
    ['records', 'Contact', 'page'],
    ['records', 'relation-labels', [{ objectKey: 'User', recordId: 'u' }]],
    ['metadata', 'object', 'Task'],
    ['record-actions', 'Task'],
  ];
  for (const key of [...affected, ...untouched]) cache.setQueryData(key, {});
  await invalidateRecords(cache, { Task: ['a'] });
  for (const key of affected)
    expect(cache.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
  for (const key of untouched)
    expect(cache.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(false);
  cache.clear();
});

const address = {
  anchor: { objectKey: 'Project', recordId: 'p' },
  descriptor: { relatedObjects: ['Task'] },
};
const relationKey = ['records', 'relation', address];
const previewKey = ['records', 'relation-previews', address.descriptor, [address.anchor], 'Task'];
it('keeps untouched memberships while refreshing source data and candidate filter context', async () => {
  const cache = new QueryClient();
  const untouched = [relationKey, previewKey];
  const affected = [
    ['records', 'Project', 'one', 'p'],
    ['records', 'relation-candidates', address],
  ];
  for (const key of [...untouched, ...affected]) cache.setQueryData(key, {});
  await invalidateRecords(cache, { Project: ['p'] }, {});
  for (const key of untouched) expect(cache.getQueryState(key)?.isInvalidated).toBe(false);
  for (const key of affected) expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
  cache.clear();
});
it.each(['rename', 'archive', 'restore', 'delete'])(
  'refreshes related target projections for %s even when the anchor is absent from membership scopes',
  async () => {
    const cache = new QueryClient();
    const keys = [
      relationKey,
      previewKey,
      ['records', 'relation-labels', [{ objectKey: 'Task', recordId: 'a' }]],
    ];
    for (const key of keys) cache.setQueryData(key, {});
    await invalidateRecords(cache, { Task: ['a'] }, {});
    for (const key of keys) expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
    cache.clear();
  },
);
it('accepts both endpoint scopes and restricted object-wide scopes, with a conservative old-frame fallback', async () => {
  expect(recordsAffected(relationKey, { Project: ['p'] }, {})).toBe(false);
  expect(recordsAffected(relationKey, { Project: ['p'] })).toBe(true);
  expect(recordsAffected(relationKey, { Project: ['p'] }, { Project: ['p'], Task: ['a'] })).toBe(
    true,
  );
  expect(recordsAffected(previewKey, { Project: null }, { Project: null })).toBe(true);
  const cache = new QueryClient();
  const dependencyKey = [
    'records',
    'Other',
    'page',
    { filter: { $field: 'related.amount', $object: 'Project' } },
  ];
  cache.setQueryData(dependencyKey, {});
  await invalidateRecords(cache, { Project: null }, {});
  expect(cache.getQueryState(dependencyKey)?.isInvalidated).toBe(true);
  cache.clear();
});
it('replaces an affected initial read racing a live event without restarting an untouched relation read', async () => {
  const cache = new QueryClient();
  let finishOld!: (value: string) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishOld = resolve;
        }),
    )
    .mockResolvedValue('committed');
  const relationRead = vi.fn(() => new Promise<string>(() => {}));
  const row = new QueryObserver(cache, {
    queryKey: ['records', 'Project', 'one', 'p'],
    queryFn: read,
    staleTime: Infinity,
  });
  const relation = new QueryObserver(cache, {
    queryKey: relationKey,
    queryFn: relationRead,
    staleTime: Infinity,
  });
  const stopRow = row.subscribe(() => {});
  const stopRelation = relation.subscribe(() => {});
  expect(read).toHaveBeenCalledOnce();
  await invalidateRecords(cache, { Project: ['p'] }, {});
  expect(read).toHaveBeenCalledTimes(2);
  expect(relationRead).toHaveBeenCalledOnce();
  expect(row.getCurrentResult().data).toBe('committed');
  finishOld('stale');
  await Promise.resolve();
  expect(row.getCurrentResult().data).toBe('committed');
  stopRow();
  stopRelation();
  cache.clear();
});

it('refreshes calendar list placements after moves and linked target changes', async () => {
  const key = ['records', 'Task', 'task-list-locations', ['a'], ['TaskList', 'Project']];
  const cache = new QueryClient();
  cache.setQueryData(key, {});
  await invalidateRecords(cache, { Task: ['b'] });
  expect(cache.getQueryState(key)?.isInvalidated).toBe(false);
  await invalidateRecords(cache, { Task: ['a'] });
  expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
  cache.setQueryData(key, {});
  await invalidateRecords(cache, { Project: ['p'] });
  expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
  cache.clear();
});

it('supports object-wide restricted scopes, inverse relations and scoped bursts', async () => {
  expect(recordsAffected(['records', 'Task', 'one', 'unknown'], { Task: null })).toBe(true);
  expect(
    recordsAffected(['records', 'Project', 'p', 'relations', 'tasks', 'reverse', 'Task'], {
      Task: ['a'],
    }),
  ).toBe(true);
  const cache = new QueryClient();
  for (const id of ['a', 'b', 'c']) cache.setQueryData(['records', 'Task', 'one', id], {});
  await Promise.all([
    invalidateRecords(cache, { Task: ['a'] }),
    invalidateRecords(cache, { Task: ['b'] }),
  ]);
  expect(cache.getQueryState(['records', 'Task', 'one', 'a'])?.isInvalidated).toBe(true);
  expect(cache.getQueryState(['records', 'Task', 'one', 'b'])?.isInvalidated).toBe(true);
  expect(cache.getQueryState(['records', 'Task', 'one', 'c'])?.isInvalidated).toBe(false);
  cache.clear();
});
