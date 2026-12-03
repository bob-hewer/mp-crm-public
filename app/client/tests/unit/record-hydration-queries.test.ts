// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { defineComponent, h, ref, watch } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import { RecordsApi } from '@core/records/records-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import type { IHttpClient, RequestOptions, ResponseDecoder } from '@core/http/i-http-client';
import type { RecordEnvelope } from '@core/records/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import {
  recordHydration,
  recordHydrationCovered,
  recordQueryOptions,
  useRecord,
  useObject,
  useLayout,
} from '@core/records/use-record-queries';
import { commitRecord } from '@core/records/record-cache';
import { useRecordList } from '@core/records/use-record-list';
import RecordWorkspace from '@core/records/views/RecordWorkspace.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import { fieldsPort, metadataPort, recordsPort, relationsPort } from '@core/runtime/ports';
import {
  provideRelationPreviews,
  useRelationPreviews,
} from '@core/relations/use-relation-previews';
import { field, inactivePreferencePorts, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_object: string, key: string) => key,
    timeZone: ref('UTC'),
    locale: ref('ru'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn() }) }));

const root: RecordEnvelope = {
  objectKey: 'WorkItem',
  id: crypto.randomUUID(),
  version: 1,
  values: { name: 'Root' },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
};
const metadata = object([
  field(),
  field('payments', 'relation_many'),
  field('contacts', 'relation_many'),
]);
metadata.relations = ['payments', 'contacts'].map((key) => ({
  sourceObject: metadata.key,
  key,
  field: key,
  kind: 'many_to_many',
  direction: 'forward',
  relatedObjects: ['Payment'],
  cardinality: 'many',
}));
const layout: LayoutDocument = {
  entity: metadata.key,
  kind: 'detail',
  formatVersion: 4,
  main: {
    id: 'main',
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    children: [
      { id: 'payment', kind: 'field', field: 'payments', x: 0, y: 0, width: 12, height: 1 },
    ],
  },
  tabs: [
    {
      id: 'details',
      widgets: [
        { id: 'contact', kind: 'field', field: 'contacts', x: 0, y: 0, width: 12, height: 1 },
      ],
    },
  ],
  startTab: 'details',
};
const context = { metadata, layout, visibleSections: [] as string[] };
const key = ['records', root.objectKey, 'one', root.id];
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));
function apiFixture(get = vi.fn(async () => root)) {
  const reads = vi.fn();
  const http: IHttpClient = {
    async request<T>(
      path: string,
      decoder: ResponseDecoder<T>,
      options?: RequestOptions,
    ): Promise<T> {
      reads(path, options);
      if (path.includes('/metadata/')) throw new Error('unexpected metadata wire');
      return decoder.parse(await get());
    },
  };
  const api = new RecordsApi(http);
  const metadataApi = new MetadataApi(http);
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  cache.setQueryData(['metadata', 'object', metadata.key], metadata);
  cache.setQueryData(['metadata', 'layout', metadata.key, 'detail'], layout);
  cleanup.push(() => cache.clear());
  return { api, metadataApi, cache, reads };
}
it.each([false, true])(
  'publishes the canonical detail structure with metadata and keeps the old endpoint fallback (embedded: %s)',
  async (embedded) => {
    const reads = vi.fn();
    const http: IHttpClient = {
      async request<T>(path: string, decoder: ResponseDecoder<T>): Promise<T> {
        reads(path);
        return decoder.parse(
          path.startsWith('/api/metadata/')
            ? { ...metadata, ...(embedded ? { detailLayout: layout } : {}) }
            : layout,
        );
      },
    };
    const api = new MetadataApi(http);
    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    cleanup.push(() => cache.clear());
    const structuresAtMetadata: unknown[] = [];
    const Probe = defineComponent({
      setup() {
        const descriptor = useObject(metadata.key);
        const structure = useLayout(metadata.key, 'detail', () => Boolean(descriptor.data.value));
        watch(
          descriptor.data,
          (value) => {
            if (value)
              structuresAtMetadata.push(
                cache.getQueryData(['metadata', 'layout', value.key, 'detail']),
              );
          },
          { flush: 'sync' },
        );
        return () => h('div', { 'data-layout-ready': Boolean(structure.data.value) });
      },
    });
    const wrapper = mount(Probe, {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [metadataPort as symbol]: api },
      },
    });
    cleanup.push(() => wrapper.unmount());
    await flushPromises();
    expect(wrapper.attributes('data-layout-ready')).toBe('true');
    expect(structuresAtMetadata).toEqual([embedded ? layout : undefined]);
    expect(reads.mock.calls.map(([path]) => path)).toEqual([
      `/api/metadata/objects/${metadata.key}`,
      ...(embedded ? [] : [`/api/layouts/${metadata.key}/detail`]),
    ]);
    expect(
      cache.getQueryCache().findAll({ queryKey: ['metadata', 'layout', metadata.key, 'detail'] }),
    ).toHaveLength(1);
  },
);
it('seeds missing structure from current cached metadata and preserves an independently newer layout', async () => {
  const { cache, metadataApi } = apiFixture();
  const embedded = { ...metadata, detailLayout: layout };
  cache.setQueryData(['metadata', 'object', metadata.key], embedded);
  cache.removeQueries({ queryKey: ['metadata', 'layout'] });
  const wire = vi.spyOn(metadataApi, 'layout');
  const Probe = defineComponent({
    setup() {
      const descriptor = useObject(metadata.key);
      const structure = useLayout(metadata.key, 'detail', () => Boolean(descriptor.data.value));
      return () => h('div', { 'data-layout-ready': Boolean(structure.data.value) });
    },
  });
  const plugin: [typeof VueQueryPlugin, { queryClient: QueryClient }] = [
    VueQueryPlugin,
    { queryClient: cache },
  ];
  const options = {
    global: {
      plugins: [plugin],
      provide: { [metadataPort as symbol]: metadataApi },
    },
  };
  const first = mount(Probe, options);
  expect(first.attributes('data-layout-ready')).toBe('true');
  expect(cache.getQueryData(['metadata', 'layout', metadata.key, 'detail'])).toEqual(layout);
  first.unmount();
  const newer = { ...layout, startTab: 'newer', tabs: [{ id: 'newer', widgets: [] }] };
  cache.setQueryData(['metadata', 'layout', metadata.key, 'detail'], newer);
  const second = mount(Probe, options);
  await flushPromises();
  expect(cache.getQueryData(['metadata', 'layout', metadata.key, 'detail'])).toEqual(newer);
  expect(wire).not.toHaveBeenCalled();
  second.unmount();
});
it('replaces published structure together with a freshly authorized metadata revision', async () => {
  const { cache, metadataApi } = apiFixture();
  const updated = { ...layout, startTab: 'updated', tabs: [{ id: 'updated', widgets: [] }] };
  const descriptor = {
    ...metadata,
    modelRevision: 'new-model',
    policyRevision: 2,
    detailLayout: updated,
  };
  vi.spyOn(metadataApi, 'object').mockResolvedValue(descriptor);
  const seen: unknown[] = [];
  let refresh!: () => Promise<unknown>;
  const Probe = defineComponent({
    setup() {
      const metadataQuery = useObject(metadata.key);
      refresh = () => metadataQuery.refetch();
      watch(
        metadataQuery.data,
        (value) => {
          if (value?.modelRevision === 'new-model')
            seen.push(cache.getQueryData(['metadata', 'layout', metadata.key, 'detail']));
        },
        { flush: 'sync' },
      );
      return () => h('div');
    },
  });
  const wrapper = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [metadataPort as symbol]: metadataApi },
    },
  });
  cleanup.push(() => wrapper.unmount());
  await refresh();
  await flushPromises();
  expect(seen).toEqual([updated]);
  expect(cache.getQueryData(['metadata', 'object', metadata.key])).toEqual(descriptor);
});
it('reuses embedded detail structure for a cold direct card prefetch without a layout request', async () => {
  const { cache, api, metadataApi, reads } = apiFixture();
  cache.removeQueries({ queryKey: ['metadata'] });
  vi.spyOn(metadataApi, 'object').mockResolvedValue({ ...metadata, detailLayout: layout });
  const layoutRead = vi.spyOn(metadataApi, 'layout');
  await cache.fetchQuery(recordQueryOptions(cache, api, metadataApi, root.objectKey, root.id));
  expect(layoutRead).not.toHaveBeenCalled();
  expect(reads).toHaveBeenCalledOnce();
  expect(cache.getQueryData(['metadata', 'layout', metadata.key, 'detail'])).toEqual(layout);
});
it('opens a cold direct card immediately and renders its exact embedded main structure before values', async () => {
  let receiveMetadata!: (value: unknown) => void;
  let receiveRecord!: (value: unknown) => void;
  const pendingMetadata = new Promise((resolve) => {
    receiveMetadata = resolve;
  });
  const pendingRecord = new Promise((resolve) => {
    receiveRecord = resolve;
  });
  const reads = vi.fn();
  const http: IHttpClient = {
    async request<T>(path: string, decoder: ResponseDecoder<T>): Promise<T> {
      reads(path);
      if (path.startsWith('/api/metadata/')) return decoder.parse(await pendingMetadata);
      if (path.startsWith('/api/records/')) return decoder.parse(await pendingRecord);
      throw new Error(`Unexpected wire: ${path}`);
    },
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  cleanup.push(() => cache.clear());
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div/>' } }],
  });
  await router.push('/');
  const wrapper = mount(RecordWorkspace, {
    props: { objectKey: root.objectKey, recordId: root.id },
    global: {
      plugins: [createPinia(), router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: new RecordsApi(http),
        [metadataPort as symbol]: new MetadataApi(http),
        [relationsPort as symbol]: {},
        [fieldsPort as symbol]: runtime,
        ...inactivePreferencePorts(cache),
      },
      stubs: {
        RecordDraftScope: { template: '<div><slot :conflicts="[]"/></div>' },
        RecordCardHeader: true,
        RecordActionBar: true,
        RecordCollaboration: true,
        RecordField: true,
        RelationField: true,
        RelatedViewWidget: true,
        WidgetSurface: {
          template:
            '<div class="widget-surface"><div class="widget-surface__content"><slot :expanded="false"/></div></div>',
        },
        UTooltip: true,
        UButton: true,
        LoadingState: true,
        ErrorState: true,
        ConfirmDialog: true,
        UnsavedChangesDialog: true,
      },
    },
  });
  cleanup.push(() => wrapper.unmount());
  expect(wrapper.find('.record-workspace-skeleton').exists()).toBe(true);
  await flushPromises();
  expect(reads.mock.calls.map(([path]) => path)).toEqual([`/api/metadata/objects/${metadata.key}`]);
  receiveMetadata({ ...metadata, detailLayout: layout });
  await flushPromises();
  expect(wrapper.find('.record-workspace-skeleton').exists()).toBe(true);
  expect(wrapper.get('.record-main-details [data-skeleton-field="payments"]').text()).toBe(
    'payments',
  );
  expect(wrapper.find('.record-workspace-skeleton .record-workspace-heading').exists()).toBe(true);
  expect(reads.mock.calls.some(([path]) => path.startsWith('/api/layouts/'))).toBe(false);
  receiveRecord({ ...root, relationPreviews: { payments: null, contacts: null } });
  await flushPromises();
  expect(wrapper.find('.record-workspace-skeleton').exists()).toBe(false);
  expect(reads.mock.calls.filter(([path]) => path.startsWith('/api/records/'))).toHaveLength(1);
});
it('hydrates main fields plus every expanded section and ignores the saved start tab', () => {
  expect(recordHydration(context)).toEqual({ fields: ['payments'], limit: 50 });
  expect(recordHydration({ ...context, visibleSections: ['details'] })).toEqual({
    fields: ['payments', 'contacts'],
    limit: 50,
  });
  expect(recordHydration({ metadata, layout })).toEqual({
    fields: ['payments'],
    limit: 50,
  });
});
it('hydrates the union of open rendered sections and retains covered data when one collapses', async () => {
  const descriptor = object([
    field(),
    field('payments', 'relation_many'),
    field('contacts', 'relation_many'),
    field('vendors', 'relation_many'),
  ]);
  descriptor.relations = ['payments', 'contacts', 'vendors'].map((key) => ({
    ...metadata.relations[0]!,
    key,
    field: key,
  }));
  const document: LayoutDocument = {
    ...layout,
    tabs: [
      ...layout.tabs!,
      {
        id: 'vendors',
        title: 'Vendors',
        widgets: [
          { id: 'vendor', kind: 'field', field: 'vendors', x: 0, y: 0, width: 12, height: 1 },
        ],
      },
    ],
  };
  const responses: RecordEnvelope[] = [
    { ...root, relationPreviews: { payments: null } },
    { ...root, relationPreviews: { payments: null, contacts: null } },
    { ...root, relationPreviews: { payments: null, contacts: null, vendors: null } },
  ];
  const { cache, api, metadataApi, reads } = apiFixture(
    vi.fn(
      async () =>
        responses.shift() ?? { ...root, relationPreviews: { payments: null, vendors: null } },
    ),
  );
  const Probe = defineComponent({
    setup() {
      const visibleSections = ref<string[]>([]);
      useRecord(root.objectKey, root.id, () => ({
        metadata: descriptor,
        layout: document,
        visibleSections: visibleSections.value,
      }));
      return () =>
        h(LayoutRenderer, {
          layout: document,
          fields: descriptor.fields,
          objectKey: descriptor.key,
          'onVisible-sections': (ids: string[]) => (visibleSections.value = ids),
        });
    },
  });
  const wrapper = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordsPort as symbol]: api, [metadataPort as symbol]: metadataApi },
      stubs: {
        AppIcon: true,
        WidgetSurface: { template: '<div><slot :expanded="false" /></div>' },
      },
    },
  });
  cleanup.push(() => wrapper.unmount());
  const hydrated = () =>
    reads.mock.calls.map(([path]) => {
      const url = new URL(path, 'http://example.local');
      return JSON.parse(url.searchParams.get('hydrateRelations')!).fields;
    });

  await flushPromises();
  expect(hydrated()).toEqual([['payments']]);
  await wrapper.get('[data-card-section="details"]').trigger('click');
  await flushPromises();
  expect(hydrated()).toEqual([['payments'], ['payments', 'contacts']]);
  await wrapper.get('[data-card-section="vendors"]').trigger('click');
  await flushPromises();
  expect(hydrated()).toEqual([
    ['payments'],
    ['payments', 'contacts'],
    ['payments', 'contacts', 'vendors'],
  ]);
  await wrapper.get('[data-card-section="details"]').trigger('click');
  await flushPromises();
  expect(reads).toHaveBeenCalledTimes(3);
  expect(wrapper.get('[data-card-section="vendors"]').attributes('aria-expanded')).toBe('true');
  expect(cache.getQueryData<RecordEnvelope>(key)?.relationPreviews?.contacts).toBeNull();
  await cache.invalidateQueries({ queryKey: key });
  await flushPromises();
  expect(hydrated().at(-1)).toEqual(['payments', 'vendors']);
});
it.each([
  { key: 'WorkItem', fields: ['payments', 'contacts'] },
  { key: 'Task', fields: ['payments'] },
  { key: 'Tag', fields: ['payments'] },
])('hydrates related-view summaries only for inline CRM cards ($key)', ({ key, fields }) => {
  const related: LayoutDocument = {
    ...layout,
    entity: key,
    tabs: [
      {
        id: 'details',
        widgets: [
          {
            id: 'contact-view',
            kind: 'relation',
            field: 'contacts',
            view: { views: ['table'] },
            x: 0,
            y: 0,
            width: 12,
            height: 1,
          },
        ],
      },
    ],
  };
  expect(
    recordHydration({
      metadata: { ...metadata, key },
      layout: related,
      visibleSections: ['details'],
    }),
  ).toEqual({ fields, limit: 50 });
});
it('opt-outs oversized cards without a UI feature limit', () => {
  const many = object(
    Array.from({ length: 51 }, (_, index) => field(`relation${index}`, 'relation_many')),
  );
  many.relations = many.fields.map((row) => ({
    ...metadata.relations[0]!,
    key: row.key,
    field: row.key,
  }));
  const huge: LayoutDocument = {
    entity: many.key,
    kind: 'detail',
    formatVersion: 4,
    left: [],
    tabs: [
      {
        id: 'details',
        widgets: many.fields.map((row, index) => ({
          id: row.key,
          kind: 'field',
          field: row.key,
          x: 0,
          y: index,
          width: 12,
          height: 1,
        })),
      },
    ],
    startTab: 'details',
  };
  expect(
    recordHydration({ metadata: many, layout: huge, visibleSections: ['details'] }),
  ).toBeUndefined();
});
it('marks technical GETs unobserved and preserves optional hydration', async () => {
  const { api, reads } = apiFixture();
  await api.get(root.objectKey, root.id);
  await api.get(root.objectKey, root.id, undefined, { fields: ['payments'], limit: 50 });
  expect(reads.mock.calls[0]?.[0]).toBe(`/api/records/WorkItem/${root.id}?observe=false`);
  const url = new URL(reads.mock.calls[1]![0], 'http://example.local');
  expect(JSON.parse(url.searchParams.get('hydrateRelations')!)).toEqual({
    fields: ['payments'],
    limit: 50,
  });
});
it('deduplicates opening and mounting through one canonical GET and existing layout/metadata Query', async () => {
  const { cache, api, metadataApi, reads } = apiFixture();
  const options = recordQueryOptions(cache, api, metadataApi, root.objectKey, root.id);
  await Promise.all([cache.prefetchQuery(options), cache.fetchQuery(options)]);
  expect(reads).toHaveBeenCalledOnce();
  const url = new URL(reads.mock.calls[0]![0], 'http://example.local');
  expect(JSON.parse(url.searchParams.get('hydrateRelations')!)).toEqual({
    fields: ['payments'],
    limit: 50,
  });
  expect(cache.getQueryCache().findAll({ queryKey: key })).toHaveLength(1);
});
it.each([false, true])(
  'hydrates initial main fields and observes the mounted card after optional prefetch (prefetch: %s)',
  async (prefetched) => {
    const { cache, api, metadataApi, reads } = apiFixture(
      vi.fn(async () => ({ ...root, relationPreviews: { payments: null, contacts: null } })),
    );
    cache.removeQueries({ queryKey: ['metadata'] });
    vi.spyOn(metadataApi, 'object').mockResolvedValue(metadata);
    let finishLayout!: (value: LayoutDocument) => void;
    const pendingLayout = new Promise<LayoutDocument>((resolve) => {
      finishLayout = resolve;
    });
    vi.spyOn(metadataApi, 'layout').mockReturnValue(pendingLayout);
    const prefetching = prefetched
      ? cache.prefetchQuery(recordQueryOptions(cache, api, metadataApi, root.objectKey, root.id))
      : Promise.resolve();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<div/>' } }],
    });
    await router.push('/');
    const wrapper = mount(RecordWorkspace, {
      props: { objectKey: root.objectKey, recordId: root.id },
      global: {
        plugins: [createPinia(), router, [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [recordsPort as symbol]: api,
          [metadataPort as symbol]: metadataApi,
          [relationsPort as symbol]: {},
          [fieldsPort as symbol]: runtime,
          ...inactivePreferencePorts(cache),
        },
        stubs: {
          RecordDraftScope: { template: '<div><slot :conflicts="[]"/></div>' },
          LayoutRenderer: true,
          RecordField: true,
          RecordCardHeader: true,
          RecordActionBar: true,
          RecordCollaboration: true,
          UTooltip: true,
          UButton: true,
          UDropdownMenu: true,
          LoadingState: true,
          ErrorState: true,
          ConfirmDialog: true,
          UnsavedChangesDialog: true,
        },
      },
    });
    cleanup.push(() => wrapper.unmount());
    await flushPromises();
    expect(reads).not.toHaveBeenCalled();
    expect(wrapper.find('.record-workspace-skeleton').exists()).toBe(true);
    finishLayout(layout);
    await prefetching;
    await flushPromises();
    await expect.poll(() => wrapper.find('.record-workspace-skeleton').exists()).toBe(false);
    expect(reads).toHaveBeenCalledTimes(prefetched ? 2 : 1);
    expect(wrapper.find('.record-workspace-skeleton').exists()).toBe(false);
    const url = new URL(reads.mock.calls[0]![0], 'http://example.local');
    expect(JSON.parse(url.searchParams.get('hydrateRelations')!)).toEqual({
      fields: ['payments'],
      limit: 50,
    });
    await flushPromises();
    expect(reads).toHaveBeenCalledTimes(prefetched ? 2 : 1);
  },
);
it('does not overwrite a newer committed WSS projection with an older HTTP response', async () => {
  let finish!: (value: RecordEnvelope) => void;
  const response = new Promise<RecordEnvelope>((resolve) => {
    finish = resolve;
  });
  const { cache, api, metadataApi } = apiFixture(vi.fn(() => response));
  cache.setQueryData(key, root);
  const reading = cache.fetchQuery({
    ...recordQueryOptions(cache, api, metadataApi, root.objectKey, root.id),
    staleTime: 0,
  });
  await flushPromises();
  commitRecord(cache, { ...root, version: 2, values: { name: 'Committed' } }, { relations: {} });
  finish(root);
  await reading;
  expect(cache.getQueryData<RecordEnvelope>(key)?.values.name).toBe('Committed');
});
it('paints cached details while observing the opening and removes revoked scalar/title/image fields', async () => {
  const descriptor = object([field(), field('summary'), field('image', 'image')]);
  const { cache, api, metadataApi, reads } = apiFixture();
  cache.setQueryData(['metadata', 'object', descriptor.key], descriptor);
  cache.setQueryData(key, {
    ...root,
    values: { name: 'Secret title', summary: 'Secret summary', image: {} },
    relationPreviews: {},
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div/>' } }],
  });
  await router.push('/');
  const wrapper = mount(RecordWorkspace, {
    props: { objectKey: root.objectKey, recordId: root.id },
    global: {
      plugins: [createPinia(), router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: api,
        [metadataPort as symbol]: metadataApi,
        [relationsPort as symbol]: {},
        [fieldsPort as symbol]: runtime,
        ...inactivePreferencePorts(cache),
      },
      stubs: {
        RecordDraftScope: { template: '<div><slot :conflicts="[]"/></div>' },
        LayoutRenderer: {
          props: ['fields'],
          template:
            '<div><slot name="title"/><slot name="image"/><output>{{ fields.map(field => field.key).join() }}</output></div>',
        },
        RecordField: { props: ['field'], template: '<div :data-visible-field="field.key"/>' },
        RecordCardHeader: { template: '<header><slot/></header>' },
        RecordActionBar: true,
        RecordCollaboration: true,
        UTooltip: true,
        UButton: true,
        LoadingState: true,
        ErrorState: true,
        ConfirmDialog: true,
        UnsavedChangesDialog: true,
      },
    },
  });
  cleanup.push(() => wrapper.unmount());
  expect(wrapper.find('.record-workspace-skeleton').exists()).toBe(true);
  await flushPromises();
  await expect.poll(() => wrapper.find('.record-workspace-skeleton').exists()).toBe(false);
  expect(reads).toHaveBeenCalledOnce();
  expect(wrapper.find('[data-visible-field="name"]').exists()).toBe(true);
  expect(wrapper.find('[data-visible-field="image"]').exists()).toBe(true);
  expect(wrapper.get('output').text()).toBe('summary');
  expect(wrapper.findAllComponents({ name: 'RecordActionBar' })).toHaveLength(1);
  cache.setQueryData(['metadata', 'object', descriptor.key], {
    ...descriptor,
    policyRevision: descriptor.policyRevision + 1,
    fields: descriptor.fields.map((field) => ({ ...field, api: { ...field.api, read: false } })),
  });
  await flushPromises();
  expect(wrapper.find('[data-visible-field="name"]').exists()).toBe(false);
  expect(wrapper.find('[data-visible-field="image"]').exists()).toBe(false);
  expect(wrapper.get('output').text()).toBe('');
  expect(wrapper.text()).not.toContain('Secret title');
  expect(wrapper.get('h1').text()).toBe(root.id);
});
it('counts null as covered and rejects wrong version/policy/model coverage', () => {
  const hydration = { fields: ['payments'], limit: 50 };
  expect(
    recordHydrationCovered({ ...root, relationPreviews: { payments: null } }, context, hydration),
  ).toBe(true);
  expect(recordHydrationCovered(root, context, hydration)).toBe(false);
  const preview = {
    items: [],
    total: 0,
    complete: true,
    atVersion: root.version,
    policyRevision: metadata.policyRevision,
    modelRevision: metadata.modelRevision,
    dependencies: ['Payment'],
  };
  expect(
    recordHydrationCovered(
      { ...root, relationPreviews: { payments: preview } },
      context,
      hydration,
    ),
  ).toBe(true);
  for (const invalid of [
    { atVersion: 2 },
    { policyRevision: 2 },
    { modelRevision: 'other' },
    { displayOnly: true },
  ])
    expect(
      recordHydrationCovered(
        { ...root, relationPreviews: { payments: { ...preview, ...invalid } } },
        context,
        hydration,
      ),
    ).toBe(false);
});
it('bounds legacy coverage retries, reads a newly expanded section once, and leaves WSS clear to the invalidation owner', async () => {
  const { cache, api, metadataApi, reads } = apiFixture();
  cache.setQueryData(key, root);
  const selected = ref(context);
  const Probe = defineComponent({
    setup() {
      const result = useRecord(root.objectKey, root.id, selected);
      return () => h('div', String(result.isFetching.value));
    },
  });
  const wrapper = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordsPort as symbol]: api, [metadataPort as symbol]: metadataApi },
    },
  });
  cleanup.push(() => wrapper.unmount());
  await flushPromises();
  expect(reads).toHaveBeenCalledOnce();
  commitRecord(
    cache,
    { ...root, version: 2, relationPreviews: {} },
    { relations: { WorkItem: [root.id] } },
  );
  await flushPromises();
  expect(reads).toHaveBeenCalledOnce();
  selected.value = { ...context, visibleSections: ['details'] };
  await flushPromises();
  expect(reads).toHaveBeenCalledTimes(2);
  await flushPromises();
  expect(reads).toHaveBeenCalledTimes(2);
});
it.each(['none', 'complete', 'in-flight'])(
  'observes each card opening once and leaves refreshes unobserved (prefetch: %s)',
  async (prefetch) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { cache, api, metadataApi, reads } = apiFixture(
      vi.fn(async () => {
        if (prefetch === 'in-flight') await gate;
        return root;
      }),
    );
    const pending =
      prefetch === 'none'
        ? Promise.resolve()
        : cache.prefetchQuery(recordQueryOptions(cache, api, metadataApi, root.objectKey, root.id));
    if (prefetch === 'complete') await pending;
    const Probe = defineComponent({
      setup() {
        const query = useRecord(root.objectKey, root.id, () => context);
        return () => h('div', String(query.isFetching.value));
      },
    });
    const options = {
      global: {
        plugins: [
          [VueQueryPlugin, { queryClient: cache }] as [
            typeof VueQueryPlugin,
            { queryClient: QueryClient },
          ],
        ],
        provide: { [recordsPort as symbol]: api, [metadataPort as symbol]: metadataApi },
      },
    };
    const first = mount(Probe, options);
    release();
    await pending;
    await flushPromises();
    const observed = () =>
      reads.mock.calls.filter(
        ([path]) => new URL(path, 'http://test').searchParams.get('observe') === 'true',
      );
    expect(observed()).toHaveLength(1);
    const before = reads.mock.calls.length;
    await cache.invalidateQueries({ queryKey: key });
    await flushPromises();
    expect(reads.mock.calls.length).toBeGreaterThan(before);
    expect(observed()).toHaveLength(1);
    first.unmount();
    const reopened = mount(Probe, options);
    cleanup.push(() => reopened.unmount());
    await flushPromises();
    expect(observed()).toHaveLength(2);
  },
);
it.each([
  ['same-model', 'same-payload', 'Newer table title'],
  ['other-model', 'same-payload', 'Root'],
  ['same-model', 'other-payload', 'Root'],
])(
  'reconciles a committed table row only with matching projection proof (%s, %s)',
  async (modelRevision, payloadRevision, expected) => {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const previousPage = {
      items: [root],
      total: 1,
      policyRevision: 1,
      modelRevision,
      payloadRevision,
      layout: {
        formatVersion: 3 as const,
        entity: metadata.key,
        kind: 'list' as const,
        blocks: [],
      },
    };
    cache.setQueryData(['records', metadata.key, 'page', { offset: 50 }], previousPage);
    let finish!: () => void;
    const old = new Promise<{
      items: RecordEnvelope[];
      total: number;
      policyRevision: number;
      modelRevision: string;
      payloadRevision: string;
      layout: LayoutDocument;
    }>((resolve) => {
      finish = () =>
        resolve({
          items: [root],
          total: 1,
          policyRevision: 1,
          modelRevision: 'same-model',
          payloadRevision: 'same-payload',
          layout: { formatVersion: 3, entity: metadata.key, kind: 'list', blocks: [] },
        });
    });
    const page = vi.fn(() => old);
    const Probe = defineComponent({
      setup() {
        const result = useRecordList(metadata.key, true, metadata);
        return () => h('div', String(result.page.data.value?.items[0]?.values.name));
      },
    });
    const wrapper = mount(Probe, {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: { page } },
      },
    });
    cleanup.push(() => {
      wrapper.unmount();
      cache.clear();
    });
    await flushPromises();
    commitRecord(
      cache,
      { ...root, version: 2, values: { name: 'Newer table title' } },
      { relations: {} },
    );
    finish();
    await flushPromises();
    expect(wrapper.text()).toBe(expected);
    expect(page).toHaveBeenCalledOnce();
  },
);
it('keeps all legacy table batches after >50 opt-out despite same-version card hydration, without changing the card', async () => {
  const huge = object(
    Array.from({ length: 51 }, (_, index) => field(`relation${index}`, 'relation_many')),
  );
  huge.relations = huge.fields.map((row) => ({
    ...metadata.relations[0]!,
    key: row.key,
    field: row.key,
  }));
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const card = {
    ...root,
    relationPreviews: {
      relation0: {
        items: [],
        total: 0,
        complete: true,
        atVersion: root.version,
        policyRevision: huge.policyRevision,
        modelRevision: huge.modelRevision,
        dependencies: ['Payment'],
      },
    },
  };
  cache.setQueryData(key, card);
  const page = vi.fn(async () => ({
    items: [root],
    total: 1,
    policyRevision: 1,
    layout: { formatVersion: 3, entity: huge.key, kind: 'list', blocks: [] },
  }));
  const previews = vi.fn(async () => ({ [root.id]: { items: [], total: 0, policyRevision: 1 } }));
  const Child = defineComponent({
    setup() {
      const read = useRelationPreviews()!;
      return () => h('div', String(read(root.id, 'relation50').page?.total));
    },
  });
  const Probe = defineComponent({
    setup() {
      const result = useRecordList(huge.key, true, huge, () => undefined);
      provideRelationPreviews(
        () => huge,
        () => result.page.data.value?.items ?? [],
        () => huge.fields.map((row) => row.key),
      );
      return () => h(Child);
    },
  });
  const wrapper = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordsPort as symbol]: { page }, [relationsPort as symbol]: { previews } },
    },
  });
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  expect(page).toHaveBeenCalledOnce();
  expect(previews).toHaveBeenCalledTimes(51);
  expect(wrapper.text()).toBe('0');
  expect(cache.getQueryData(key)).toEqual(card);
});
