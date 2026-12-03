// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { computed, defineComponent, h, ref } from 'vue';
import { createMemoryHistory, createRouter, RouterView, useRoute } from 'vue-router';
import { QueryClient, QueryObserver, VueQueryPlugin } from '@tanstack/vue-query';
import { useRecordsWorkspace } from '@core/records/use-records-workspace';
import { useRecordList } from '@core/records/use-record-list';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import { recordsPort } from '@core/runtime/ports';
import { workspaceIdentity } from '@core/routing/routes';
import { sameRecordProjection } from '@core/routing/routes';
import { invalidateRecords } from '@core/query/invalidation';
import { ApiError, blocksCachedData } from '@core/http/errors';
import { field, object } from './fixtures';

vi.mock('@core/preferences/use-preferences', () => {
  const values = ref({ records: {} });
  return {
    usePreferences: () => ({
      values,
      data: ref({ version: 0, values: values.value }),
      error: ref(undefined),
      writer: {
        error: ref(undefined),
        saving: ref(false),
        patch: vi.fn((patch: { records?: Record<string, unknown> }) => {
          values.value = { records: { ...values.value.records, ...patch.records } };
        }),
        retry: vi.fn(async () => undefined),
      },
      api: {
        save: vi.fn().mockResolvedValue({ version: 1, values: values.value }),
      },
    }),
  };
});
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ user: ref({ id: 'actor' }) }),
}));
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
  localStorage.clear();
  vi.useRealTimers();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const layout = {
  formatVersion: 3,
  entity: 'WorkItem',
  kind: 'list',
  blocks: [],
};
const page = { items: [], total: 100, policyRevision: 1, layout };

it('retains workspace and dirty card across view navigation, but guards object departure', async () => {
  const metadata = object();
  metadata.ui.recordOpenMode = 'side_panel';
  metadata.ui.recordViews.kanban = {
    enabled: true,
    statusField: 'status',
    createInOptions: [],
  };
  const api = { page: vi.fn().mockResolvedValue(page) };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  let workspace!: ReturnType<typeof useRecordsWorkspace>;
  let leaving!: ReturnType<typeof useUnsavedChanges>;
  let mounts = 0;
  const screen = defineComponent({
    setup() {
      mounts++;
      const route = useRoute();
      workspace = useRecordsWorkspace(
        computed(() => String(route.params['objectKey'])),
        metadata,
      );
      leaving = useUnsavedChanges({
        dirty: () => workspace.sideDirty.value,
        busy: () => false,
        save: async () => true,
        sameSession: sameRecordProjection,
      });
      return () => h('div', workspace.selectedView.value);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/records/:objectKey', name: 'records', component: screen },
      {
        path: '/records/:objectKey/:recordId',
        name: 'record-detail',
        component: screen,
      },
    ],
  });
  await router.push('/records/WorkItem');
  const wrapper = mount(
    defineComponent({
      render: () =>
        h(
          RouterView,
          {},
          {
            default: ({
              Component,
              route,
            }: {
              Component: object;
              route: ReturnType<typeof useRoute>;
            }) => h(Component, { key: workspaceIdentity(route) }),
          },
        ),
    }),
    {
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: api },
      },
    },
  );
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  workspace.toggleRecord({ id: 'selected-one', version: 7 });
  workspace.toggleRecord({ id: 'selected-two', version: 2 });
  // Background row updates or selecting the page again must not silently advance
  // the version the user chose for a destructive operation.
  const refreshed = {
    id: 'selected-one',
    version: 8,
    objectKey: 'WorkItem',
    values: {},
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  workspace.selectPage([refreshed], true);
  expect(workspace.selectedRecords.value).toEqual([
    { id: 'selected-one', expectedVersion: 7 },
    { id: 'selected-two', expectedVersion: 2 },
  ]);
  workspace.toggleRecord(refreshed);
  workspace.toggleRecord(refreshed);
  expect(workspace.selectedRecords.value).toContainEqual({
    id: 'selected-one',
    expectedVersion: 8,
  });
  workspace.list.offset.value = 50;
  workspace.list.sortField.value = 'name';
  workspace.panelRecordId.value = 'draft-record';
  await flushPromises();
  expect(router.currentRoute.value.query['record']).toBe('draft-record');
  workspace.sideDirty.value = true;
  workspace.setFull(true);
  await flushPromises();
  expect(router.currentRoute.value.params['recordId']).toBe('draft-record');
  expect(workspace.full.value).toBe(true);
  expect(mounts).toBe(1);
  expect(leaving.open.value).toBe(false);
  workspace.setFull(false);
  await flushPromises();
  expect(workspace.panelRecordId.value).toBe('draft-record');
  expect(mounts).toBe(1);
  workspace.selectedView.value = 'kanban';
  await flushPromises();
  expect(router.currentRoute.value.query['view']).toBe('kanban');
  expect(mounts).toBe(1);
  expect(leaving.open.value).toBe(false);
  expect(workspace.panelRecordId.value).toBe('draft-record');
  await invalidateRecords(cache);
  const calls = api.page.mock.calls.length;
  await router.replace({
    query: { ...router.currentRoute.value.query, view: 'table' },
  });
  await flushPromises();
  expect(workspace.list.offset.value).toBe(50);
  expect(workspace.selectedRecords.value).toHaveLength(2);
  expect(workspace.list.sortField.value).toBe('name');
  expect(api.page.mock.calls.length).toBe(calls + 1);
  const departure = router.push('/records/Another');
  await flushPromises();
  expect(leaving.open.value).toBe(true);
  leaving.cancel();
  await departure;
  expect(mounts).toBe(1);
  workspace.sideDirty.value = false;
  await router.push('/records/Another');
  await flushPromises();
  expect(mounts).toBe(2);
  expect(workspace.panelRecordId.value).toBeUndefined();
  expect(workspace.selectedRecords.value).toEqual([]);
  expect(workspace.list.offset.value).toBe(0);
  await router.back();
  await flushPromises();
  expect(workspace.list.offset.value).toBe(50);
  expect(workspace.selectedRecords.value).toHaveLength(2);
});

it('restores selected views through browser history and rejects a disabled deep link', async () => {
  const metadata = ref(object());
  metadata.value.ui.recordViews.kanban = {
    enabled: true,
    statusField: 'status',
    createInOptions: [],
  };
  metadata.value.ui.recordViews.calendar = {
    enabled: true,
    startField: 'start',
    defaultView: 'week',
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let workspace!: ReturnType<typeof useRecordsWorkspace>;
  const screen = defineComponent({
    setup() {
      workspace = useRecordsWorkspace(ref('WorkItem'), metadata);
      return () => h('div', workspace.selectedView.value);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/records/:objectKey', component: screen }],
  });
  await router.push('/records/WorkItem?view=table');
  const wrapper = mount(screen, {
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: { page: vi.fn().mockResolvedValue(page) },
      },
    },
  });
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  workspace.selectedView.value = 'kanban';
  await flushPromises();
  workspace.selectedView.value = 'calendar';
  await flushPromises();
  expect(router.currentRoute.value.query['view']).toBe('calendar');
  router.back();
  await flushPromises();
  expect(workspace.selectedView.value).toBe('kanban');
  router.back();
  await flushPromises();
  expect(workspace.selectedView.value).toBe('table');
  metadata.value.ui.recordViews.calendar = { enabled: false };
  await router.push('/records/WorkItem?view=calendar');
  await flushPromises();
  expect(workspace.selectedView.value).toBe('table');
});

it('includes relation columns from the real workspace layout and allows toggling them', async () => {
  const metadata = object([
    field('name'),
    field('single', 'relation'),
    field('many', 'relation_many'),
  ]);
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let workspace!: ReturnType<typeof useRecordsWorkspace>;
  const screen = defineComponent({
    setup() {
      workspace = useRecordsWorkspace(ref('WorkItem'), metadata);
      return () => h('div');
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: screen }],
  });
  await router.push('/');
  const wrapper = mount(screen, {
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: { page: vi.fn().mockResolvedValue(page) },
      },
    },
  });
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  const relationLayout = {
    formatVersion: 3 as const,
    entity: 'WorkItem',
    kind: 'list' as const,
    fields: ['name', 'single', 'many'],
  };
  expect(workspace.visibleColumns(relationLayout)).toEqual(['single', 'many']);
  workspace.toggleColumn('many', relationLayout);
  expect(workspace.visibleColumns(relationLayout)).toEqual(['single']);
  workspace.toggleColumn('many', relationLayout);
  expect(workspace.visibleColumns(relationLayout)).toEqual(['single', 'many']);
});

it('keeps a previous page only within the same object and debounces shared search', async () => {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const next = deferred<typeof page>();
  const api = {
    page: vi.fn().mockResolvedValueOnce(page).mockReturnValue(next.promise),
  };
  const key = ref('WorkItem');
  let list!: ReturnType<typeof useRecordList>;
  const wrapper = mount(
    defineComponent({
      setup() {
        list = useRecordList(key);
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: api },
      },
    },
  );
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  list.offset.value = 50;
  await flushPromises();
  expect(list.page.data.value).toEqual(page);
  expect(list.page.isPlaceholderData.value).toBe(true);
  key.value = 'Another';
  await flushPromises();
  expect(list.page.data.value).toBeUndefined();
  vi.useFakeTimers();
  list.searchInput.value = '  needle  ';
  await flushPromises();
  await vi.advanceTimersByTimeAsync(250);
  expect(list.search.value).toBe('needle');
  expect(list.offset.value).toBe(0);
  expect(api.page.mock.calls.at(-1)?.[1]).toMatchObject({
    search: 'needle',
    offset: 0,
  });
  next.resolve(page);
});

it('resets pagination when the page size changes and restores the size with list context', async () => {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const api = { page: vi.fn().mockResolvedValue(page) };
  let list!: ReturnType<typeof useRecordList>;
  const wrapper = mount(
    defineComponent({
      setup() {
        list = useRecordList('WorkItem');
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: api },
      },
    },
  );
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  list.offset.value = 100;
  list.setLimit(20);
  await flushPromises();
  expect(api.page.mock.calls.at(-1)?.[1]).toMatchObject({
    offset: 0,
    limit: 20,
  });
  list.offset.value = 40;
  const context = list.snapshot();
  list.setLimit(100);
  list.restore(context);
  await flushPromises();
  expect(api.page.mock.calls.at(-1)?.[1]).toMatchObject({
    offset: 40,
    limit: 20,
  });
  list.setLimit(15);
  list.setLimit(200);
  expect(list.limit.value).toBe(20);
  expect(list.offset.value).toBe(40);
  list.restore({ ...context, limit: 200 });
  await flushPromises();
  expect(api.page.mock.calls.at(-1)?.[1]).toMatchObject({ offset: 0, limit: 100 });
});

it('coalesces notifications and performs a trailing read for mutations arriving during refresh', async () => {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  cleanup.push(() => cache.clear());
  const first = deferred<number>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(2);
  const query = new QueryObserver(cache, {
    queryKey: ['records', 'WorkItem'],
    queryFn: read,
    initialData: 0,
  });
  const unsubscribe = query.subscribe(() => undefined);
  cleanup.push(unsubscribe);
  const initial = invalidateRecords(cache);
  void invalidateRecords(cache);
  await flushPromises();
  expect(read).toHaveBeenCalledTimes(1);
  const trailing = invalidateRecords(cache);
  first.resolve(1);
  await Promise.all([initial, trailing]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(query.getCurrentResult().data).toBe(2);
});

it('does not allow cached content after forbidden or missing-resource responses', () => {
  expect(blocksCachedData(new ApiError(403, 'AUTHORIZATION_DENIED', 'Forbidden'))).toBe(true);
  expect(blocksCachedData(new ApiError(404, 'NOT_FOUND', 'Missing'))).toBe(true);
  expect(blocksCachedData(new ApiError(503, 'UNAVAILABLE', 'Retry'))).toBe(false);
  expect(blocksCachedData(new TypeError('Network error'))).toBe(false);
});
