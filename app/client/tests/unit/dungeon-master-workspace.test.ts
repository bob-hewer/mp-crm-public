// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { hashKey, QueryClient, QueryObserver, VueQueryPlugin } from '@tanstack/vue-query';
import { useRecordsWorkspace } from '@core/records/use-records-workspace';
import { useDungeonMaster } from '@core/records/use-dungeon-master';
import { boardQueryOptions } from '@core/presentation/kanban/board-query';
import {
  calendarQueryOptions,
  defaultCalendarRange,
} from '@core/presentation/calendar/calendar-query';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import { initialAppearance, type Preferences } from '@core/preferences/contracts';
import {
  fieldsPort,
  metadataPort,
  preferencesPort,
  presentationsPort,
  recordsPort,
} from '@core/runtime/ports';
import { field, object } from './fixtures';
import type { PresentationsApi } from '@core/presentation/presentations-api';
import type { PayloadSnapshot } from '@core/presentation/payload-reuse';
import type { TableRecordQuery } from '@core/records/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';

vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ authenticated: ref(true), user: ref({ id: 'actor' }) }),
}));
const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 16),
  );
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
});
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function screen(
  view: 'table' | 'kanban' | 'calendar',
  count = 1,
  queryKeyHashFn?: typeof hashKey,
) {
  const metadata = object([
    field('name'),
    field('status', 'enum'),
    field('start', 'datetime'),
    field('end', 'datetime'),
  ]);
  metadata.ui.recordViews.kanban = { enabled: true, statusField: 'status', createInOptions: [] };
  metadata.ui.recordViews.calendar = {
    enabled: true,
    startField: 'start',
    endField: 'end',
    defaultView: 'week',
  };
  const row = {
    objectKey: metadata.key,
    id: crypto.randomUUID(),
    version: 1,
    createdBy: null,
    updatedBy: null,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    values: {
      name: 'Known',
      status: 'one',
      start: '2026-10-05T09:00:00Z',
      end: '2026-10-05T10:00:00Z',
    },
  };
  const rows = Array.from({ length: count }, (_, index) =>
    index === 0 ? row : { ...row, id: crypto.randomUUID() },
  );
  const proof = {
    policyRevision: metadata.policyRevision,
    modelRevision: metadata.modelRevision,
    payloadRevision: 'payload',
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, queryKeyHashFn } } });
  configureLiveQueries(cache);
  cache.setQueryData(['session'], { authenticated: true, user: { id: 'actor' } });
  cache.setQueryData(['metadata', 'object', metadata.key], metadata);
  cache.setQueryData(['preferences'], {
    version: 1,
    values: {
      ...initialAppearance,
      records: { WorkItem: { sort: { field: 'name', direction: 'desc' } } },
    },
  });
  const calls: string[] = [];
  const layout = vi.fn(async (_key: string, kind: 'detail' | 'list' | 'kanban') => {
    calls.push(`layout:${kind}`);
    return { formatVersion: 3 as const, entity: metadata.key, kind, fields: ['name'] };
  });
  const columns = {
    objectKey: metadata.key,
    statusField: 'status',
    boardRevision: 1,
    ...proof,
    columns: [
      {
        kind: 'option' as const,
        optionKey: 'one',
        label: 'One',
        count,
        canCreate: false,
        canDrop: true,
      },
    ],
  };
  const api = new (class {
    board = vi.fn<PresentationsApi['board']>(
      async (
        _key: string,
        _filters: unknown,
        _signal?: AbortSignal,
        _search?: string,
        _sort?: unknown,
        _reuse?: PayloadSnapshot,
      ) => {
        calls.push('board');
        return {
          ...columns,
          pages: [
            {
              ...proof,
              boardRevision: 1,
              optionKey: 'one',
              offset: 0,
              hasMore: rows.length > 50,
              items: rows.slice(0, 50),
            },
          ],
        };
      },
    );
    columns = vi.fn<PresentationsApi['columns']>(async () => {
      calls.push('columns');
      return columns;
    });
    calendar = vi.fn<PresentationsApi['calendar']>(
      async (..._arguments: Parameters<PresentationsApi['calendar']>) => {
        calls.push('calendar');
        return {
          ...proof,
          timeZone: 'Europe/Moscow',
          defaultView: 'week',
          events: rows.map((record) => ({
            recordId: record.id,
            recordVersion: 1,
            title: 'Known',
            start: record.values.start,
            endExclusive: record.values.end,
            allDay: false,
            values: record.values,
          })),
        };
      },
    );
  })();
  const page = vi.fn(
    async (
      _key: string,
      _request: TableRecordQuery,
      _signal?: AbortSignal,
      _reuse?: PayloadSnapshot,
    ) => {
      calls.push('table');
      return {
        ...proof,
        items: rows.slice(0, 50),
        total: rows.length,
        layout: {
          formatVersion: 3 as const,
          entity: metadata.key,
          kind: 'list' as const,
          fields: ['name'],
        },
      };
    },
  );
  let workspace!: ReturnType<typeof useRecordsWorkspace>;
  const zone = ref('Europe/Moscow');
  const probe = defineComponent({
    setup() {
      const descriptor = ref<ObjectDescriptor>();
      workspace = useRecordsWorkspace(metadata.key, descriptor);
      workspace.list.restore({
        searchInput: 'Known',
        search: 'Known',
        filters: [{ field: 'name', op: 'contains', value: 'Known' }],
        offset: 0,
      });
      descriptor.value = metadata;
      const preparation = useDungeonMaster(descriptor, workspace, zone);
      return () =>
        h(
          'div',
          {
            'data-active-shell': true,
            'data-painted': String(preparation.firstResultPainted.value),
          },
          workspace.selectedView.value,
        );
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/records/WorkItem', component: probe }],
  });
  await router.push(`/records/WorkItem?view=${view}`);
  const wrapper = mount(probe, {
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: { layout },
        [presentationsPort as symbol]: api,
        [recordsPort as symbol]: { page },
        [preferencesPort as symbol]: {
          save: vi.fn(async (version: number, values: Preferences) => ({
            version: version + 1,
            values,
          })),
        },
        [fieldsPort as symbol]: { preload: vi.fn() },
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  if (view === 'kanban') {
    const options = boardQueryOptions(
      api,
      metadata.key,
      workspace.list.filters.value,
      workspace.list.search.value,
      undefined,
      cache,
    );
    const active = new QueryObserver(cache, {
      queryKey: options.queryKey,
      queryFn: options.queryFn,
      staleTime: Infinity,
    });
    const stop = active.subscribe(() => {});
    cleanups.push(() => {
      stop();
      active.destroy();
    });
  } else if (view === 'calendar') {
    const options = calendarQueryOptions(
      cache,
      api,
      metadata.key,
      defaultCalendarRange('week', zone.value),
      workspace.list.filters.value,
      workspace.list.search.value,
    );
    const active = new QueryObserver(cache, {
      queryKey: options.queryKey,
      queryFn: options.queryFn,
      staleTime: Infinity,
    });
    const stop = active.subscribe(() => {});
    cleanups.push(() => {
      stop();
      active.destroy();
    });
  }
  await flushPromises();
  return { metadata, row, cache, api, page, layout, calls, workspace, router, wrapper, zone };
}

it('prepares independent coverage for 123 records after a table page of 50', async () => {
  const s = await screen('table', 123);
  await vi.advanceTimersByTimeAsync(1000);
  await flushPromises();
  expect(s.page).toHaveBeenCalledOnce();
  await expect(s.page.mock.results[0]!.value).resolves.toMatchObject({ total: 123 });
  const board = await s.api.board.mock.results[0]!.value;
  expect(board.columns[0]!.count).toBe(123);
  expect(board.pages[0]!.items).toHaveLength(50);
  expect(board.pages[0]!.hasMore).toBe(true);
  const calendar: Awaited<ReturnType<PresentationsApi['calendar']>> =
    await s.api.calendar.mock.results[0]!.value;
  expect(calendar.events).toHaveLength(123);
  expect(new Set(calendar.events.map((event) => event.recordId)).size).toBe(123);
  for (const view of ['kanban', 'calendar', 'table']) {
    await s.router.push(`/records/WorkItem?view=${view}`);
    await vi.advanceTimersByTimeAsync(1000);
    await flushPromises();
  }
  expect(s.page).toHaveBeenCalledOnce();
  expect(s.api.board).toHaveBeenCalledOnce();
  expect(s.api.calendar).toHaveBeenCalledOnce();
});

it.each(['table', 'kanban', 'calendar'] as const)(
  'prepares after the %s first paint with shared filters, search, sort and timezone and no switch reload',
  async (selected) => {
    const s = await screen(selected);
    expect(s.wrapper.get('[data-active-shell]').text()).toBe(selected);
    expect(s.wrapper.get('[data-active-shell]').attributes('data-painted')).toBe('false');
    expect(s.calls).toEqual([selected === 'kanban' ? 'board' : selected]);
    await vi.advanceTimersByTimeAsync(1000);
    await flushPromises();
    expect(s.wrapper.get('[data-active-shell]').attributes('data-painted')).toBe('true');
    expect(s.page).toHaveBeenCalledOnce();
    expect(s.api.board).toHaveBeenCalledOnce();
    expect(s.api.calendar).toHaveBeenCalledOnce();
    expect(s.api.columns).toHaveBeenCalledOnce();
    expect(s.calls.indexOf('columns')).toBeLessThan(
      s.calls.indexOf(selected === 'table' ? 'board' : 'table'),
    );
    const table = s.cache.getQueryCache().findAll({ queryKey: ['records', 'WorkItem', 'page'] });
    expect(table.find((query) => query.state.data !== undefined)?.queryKey[3]).toMatchObject({
      filters: [{ field: 'name', op: 'contains', value: 'Known' }],
      search: 'Known',
      sortField: 'name',
      sortDirection: 'desc',
    });
    expect(s.api.calendar.mock.calls[0]?.[1]).toEqual(defaultCalendarRange('week', s.zone.value));
    if (selected !== 'kanban')
      expect(s.api.board.mock.calls[0]?.[5]?.request.items[0]?.id).toBe(s.row.id);
    if (selected === 'table') expect(s.page.mock.calls[0]?.[3]).toBeUndefined();
    else
      expect(s.page.mock.calls[0]?.[3]?.request).toMatchObject({
        policyRevision: s.metadata.policyRevision,
        modelRevision: s.metadata.modelRevision,
        payloadRevision: 'payload',
        items: [
          {
            id: s.row.id,
            version: s.row.version,
            fields: expect.arrayContaining(['name', 'status', 'start', 'end']),
          },
        ],
      });
    for (const view of ['kanban', 'calendar', 'table']) {
      await s.router.push({ query: { view } });
      await flushPromises();
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(s.page).toHaveBeenCalledOnce();
    expect(s.api.board).toHaveBeenCalledOnce();
    expect(s.api.calendar).toHaveBeenCalledOnce();
    const refresh = invalidateRecords(s.cache, { WorkItem: [s.row.id] });
    await vi.advanceTimersByTimeAsync(1000);
    await refresh;
    expect(s.api.board).toHaveBeenCalledTimes(2);
    expect(s.api.calendar).toHaveBeenCalledTimes(2);
    expect(s.page).toHaveBeenCalledTimes(2);
  },
);

it('requires the selected exact filtered key rather than a previously loaded board selection', async () => {
  const s = await screen('kanban');
  // A new selection discards the old plan; its data has not been loaded yet.
  s.workspace.list.applyFilters([{ field: 'name', op: 'eq', value: 'Other' }]);
  await flushPromises();
  await vi.advanceTimersByTimeAsync(1000);
  expect(s.layout).not.toHaveBeenCalled();
  expect(s.page).not.toHaveBeenCalled();
  expect(s.api.calendar).not.toHaveBeenCalled();
});

it('checks only the current selection key during unrelated cache activity before first paint', async () => {
  const hash = vi.fn(hashKey);
  const s = await screen('kanban', 1, hash);
  s.workspace.list.applyFilters([{ field: 'name', op: 'eq', value: 'Other' }]);
  await flushPromises();
  const selected = boardQueryOptions(
    s.api,
    s.metadata.key,
    s.workspace.list.filters.value,
    s.workspace.list.search.value,
    undefined,
    s.cache,
  ).queryKey;
  const selectedHash = hashKey(selected);
  const unrelated = Array.from({ length: 64 }, (_, index) => ['unrelated', index]);
  for (const key of unrelated) s.cache.setQueryData(key, 0);
  hash.mockClear();
  const notifications = unrelated.slice(0, 8);
  for (const key of notifications) s.cache.setQueryData(key, 1);
  expect(
    hash.mock.calls.filter(([key]) => hashKey(key) === selectedHash).length,
  ).toBeLessThanOrEqual(notifications.length);
  await vi.advanceTimersByTimeAsync(64);
  expect(s.wrapper.get('[data-active-shell]').attributes('data-painted')).toBe('false');
  expect(s.layout).not.toHaveBeenCalled();

  const board = await s.api.board.mock.results[0]!.value;
  s.cache.setQueryData(selected, board);
  await s.cache.invalidateQueries({ queryKey: selected, refetchType: 'none' });
  await vi.advanceTimersByTimeAsync(64);
  expect(s.wrapper.get('[data-active-shell]').attributes('data-painted')).toBe('false');
  expect(s.layout).not.toHaveBeenCalled();

  s.cache.setQueryData(selected, board);
  await vi.advanceTimersByTimeAsync(16);
  expect(s.wrapper.get('[data-active-shell]').attributes('data-painted')).toBe('false');
  await vi.advanceTimersByTimeAsync(16);
  expect(s.wrapper.get('[data-active-shell]').attributes('data-painted')).toBe('true');
  await vi.advanceTimersByTimeAsync(1000);
  expect(s.page).toHaveBeenCalledOnce();
  expect(s.api.calendar).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'selects a known view immediately while the navigation guard is pending, then acceptance=%s',
  async (accepted) => {
    const s = await screen('table');
    await vi.advanceTimersByTimeAsync(1000);
    let finish!: (accepted: boolean) => void;
    s.router.beforeEach(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    s.workspace.selectedView.value = 'kanban';
    await flushPromises();
    expect(s.workspace.selectedView.value).toBe('kanban');
    expect(s.wrapper.get('[data-active-shell]').text()).toBe('kanban');
    expect(s.router.currentRoute.value.query['view']).toBe('table');
    finish(accepted);
    await flushPromises();
    expect(s.workspace.selectedView.value).toBe(accepted ? 'kanban' : 'table');
    expect(s.workspace.preferences.values.value.view).toBe(accepted ? 'kanban' : undefined);
  },
);

it('keeps the newest of two quick view selections while older guards settle', async () => {
  const s = await screen('table');
  await vi.advanceTimersByTimeAsync(1000);
  const finishes: (() => void)[] = [];
  s.router.beforeEach(
    () =>
      new Promise<boolean>((resolve) => {
        finishes.push(() => resolve(true));
      }),
  );
  s.workspace.selectedView.value = 'kanban';
  await flushPromises();
  s.workspace.selectedView.value = 'calendar';
  await flushPromises();
  expect(s.workspace.selectedView.value).toBe('calendar');
  finishes[0]!();
  await flushPromises();
  expect(s.workspace.selectedView.value).toBe('calendar');
  expect(s.workspace.preferences.values.value.view).toBeUndefined();
  finishes[1]!();
  await flushPromises();
  expect(s.router.currentRoute.value.query['view']).toBe('calendar');
  expect(s.workspace.preferences.values.value.view).toBe('calendar');
});

it('refreshes a new hidden board member before activation without treating the old table page as complete', async () => {
  const s = await screen('table');
  await vi.advanceTimersByTimeAsync(1000);
  const added = {
    ...s.row,
    id: crypto.randomUUID(),
    values: { ...s.row.values, name: 'New record' },
  };
  const board = s.api.board.mock.results[0];
  if (!board || board.type !== 'return') throw new Error('Initial board response missing');
  const previous: Awaited<ReturnType<PresentationsApi['board']>> = await board.value;
  s.api.board.mockResolvedValue({
    ...previous,
    columns: previous.columns.map((column) => ({ ...column, count: 2 })),
    pages: previous.pages.map((page) => ({ ...page, items: [...page.items, added] })),
  });
  const refreshed = invalidateRecords(s.cache, { WorkItem: [added.id] });
  await vi.advanceTimersByTimeAsync(1000);
  await refreshed;
  const known = s.cache
    .getQueryCache()
    .findAll({ queryKey: ['records', 'WorkItem', 'kanban-board'] })
    .find((query) => query.state.data !== undefined);
  expect(known?.state.data).toMatchObject({ pages: [{ items: [s.row, added] }] });
  await s.router.push({ query: { view: 'kanban' } });
  await flushPromises();
  expect(s.api.board).toHaveBeenCalledTimes(2);
  expect(s.api.board.mock.calls[1]?.[5]?.request.items.some((item) => item.id === added.id)).toBe(
    false,
  );
});

it('retains hidden table relation dependencies so a related object rename refreshes its projection', async () => {
  const s = await screen('kanban');
  await vi.advanceTimersByTimeAsync(1000);
  const query = s.cache
    .getQueryCache()
    .findAll({ queryKey: ['records', 'WorkItem', 'page'] })
    .find((query) => query.state.data !== undefined)!;
  const current = s.cache.getQueryData<Awaited<ReturnType<typeof s.page>>>(query.queryKey)!;
  s.cache.setQueryData(query.queryKey, {
    ...current,
    items: current.items.map((row) => ({
      ...row,
      relationPreviews: {
        owner: {
          items: [],
          total: 0,
          complete: true,
          atVersion: row.version,
          policyRevision: s.metadata.policyRevision,
          modelRevision: s.metadata.modelRevision,
          dependencies: ['User'],
        },
      },
    })),
  });
  const refreshed = invalidateRecords(s.cache, { User: [crypto.randomUUID()] }, {});
  await vi.advanceTimersByTimeAsync(1000);
  await refreshed;
  expect(s.page).toHaveBeenCalledTimes(2);
  await s.router.push({ query: { view: 'table' } });
  await flushPromises();
  expect(s.page).toHaveBeenCalledTimes(2);
});
