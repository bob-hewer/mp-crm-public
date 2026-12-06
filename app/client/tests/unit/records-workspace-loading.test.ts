// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { useRecordsWorkspace } from '@core/records/use-records-workspace';
import type { Filter } from '@core/records/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { initialAppearance } from '@core/preferences/contracts';
import { preferencesPort, recordsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ authenticated: ref(true), user: ref({ id: 'actor' }) }),
}));

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));

const savedPreferences = {
  version: 1,
  values: {
    ...initialAppearance,
    records: { WorkItem: { sort: { field: 'name', direction: 'desc' as const } } },
  },
};
const page = {
  items: [],
  total: 0,
  policyRevision: 1,
  layout: { formatVersion: 3, entity: 'WorkItem', kind: 'list', blocks: [] },
};

async function screen(
  ready: 'preferences' | 'metadata' | 'both',
  descriptor = object(),
  columns?: string[],
  filters?: Filter[],
) {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  let resolvePreferences!: (value: typeof savedPreferences) => void;
  const preferences = new Promise<typeof savedPreferences>((resolve) => {
    resolvePreferences = resolve;
  });
  if (ready !== 'metadata')
    cache.setQueryData(
      ['preferences'],
      columns
        ? {
            ...savedPreferences,
            values: {
              ...savedPreferences.values,
              records: {
                WorkItem: {
                  ...savedPreferences.values.records.WorkItem,
                  columns,
                },
              },
            },
          }
        : savedPreferences,
    );
  const metadata = ref<ObjectDescriptor | undefined>(
    ready === 'preferences' ? undefined : descriptor,
  );
  const api = { page: vi.fn().mockResolvedValue(page) };
  const probe = defineComponent({
    setup() {
      const workspace = useRecordsWorkspace('WorkItem', metadata);
      if (filters) workspace.list.applyFilters(filters);
      return () => h('div');
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/records/WorkItem', component: probe }],
  });
  await router.push('/records/WorkItem');
  const mountScreen = () =>
    mount(probe, {
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [recordsPort as symbol]: api,
          [preferencesPort as symbol]: { get: vi.fn().mockReturnValue(preferences) },
        },
      },
    });
  let wrapper = mountScreen();
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  return {
    api,
    metadata,
    resolvePreferences,
    cache,
    async remount() {
      wrapper.unmount();
      wrapper = mountScreen();
      await flushPromises();
    },
  };
}

it.each(['preferences', 'metadata', 'both'] as const)(
  'starts the list once with validated saved sort when %s is initially ready',
  async (ready) => {
    const { api, metadata, resolvePreferences } = await screen(ready);
    if (ready !== 'both') expect(api.page).not.toHaveBeenCalled();
    if (ready === 'preferences') metadata.value = object();
    if (ready === 'metadata') resolvePreferences(savedPreferences);
    await flushPromises();
    expect(api.page).toHaveBeenCalledTimes(1);
    expect(api.page.mock.calls[0]?.[1]).toEqual({
      offset: 0,
      limit: 50,
      filters: [],
      sortField: 'name',
      sortDirection: 'desc',
      hydrateRelations: { limit: 2 },
    });
  },
);

it('falls back to one unsorted query only after metadata rejects the saved sort', async () => {
  const { api, metadata } = await screen('preferences');
  expect(api.page).not.toHaveBeenCalled();
  metadata.value = object([field('name', 'short_text', { sortable: false })]);
  await flushPromises();
  expect(api.page).toHaveBeenCalledTimes(1);
  expect(api.page.mock.calls[0]?.[1]).toEqual({
    offset: 0,
    limit: 50,
    filters: [],
    hydrateRelations: { limit: 2 },
  });
});
it('uses table published defaults on the first request without an extra layout HTTP or request rewrite', async () => {
  const { api } = await screen('both');
  await flushPromises();
  await flushPromises();
  expect(api.page).toHaveBeenCalledOnce();
  expect(api.page.mock.calls[0]?.[1].hydrateRelations).toEqual({ limit: 2 });
});
it('reuses the filtered page after the published layout is cached', async () => {
  const filters: Filter[] = [{ field: 'name', op: 'eq', value: 'Demo record' }];
  const { api, remount } = await screen('both', object(), undefined, filters);
  expect(api.page).toHaveBeenCalledOnce();
  expect(api.page.mock.calls[0]?.[1]).toMatchObject({ filters, hydrateRelations: { limit: 2 } });

  await remount();

  expect(api.page).toHaveBeenCalledOnce();
});

it.each([undefined, ['relation0']] as const)(
  'opt-outs potential >50 relations unless visible preferences are bounded (%s)',
  async (columns) => {
    const descriptor = object([
      field(),
      ...Array.from({ length: 51 }, (_, index) => field(`relation${index}`, 'relation_many')),
    ]);
    descriptor.relations = descriptor.fields.slice(1).map((row) => ({
      sourceObject: descriptor.key,
      key: row.key,
      field: row.key,
      kind: 'many_to_many',
      direction: 'forward',
      relatedObjects: ['Target'],
      cardinality: 'many',
    }));
    const { api } = await screen('both', descriptor, columns ? [...columns] : undefined);
    expect(api.page).toHaveBeenCalledOnce();
    expect(api.page.mock.calls[0]?.[1].hydrateRelations).toEqual(
      columns ? { fields: ['relation0'], limit: 2 } : undefined,
    );
  },
);
