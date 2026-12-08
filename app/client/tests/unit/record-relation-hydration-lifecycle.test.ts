// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { createPinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { IHttpClient, ResponseDecoder } from '@core/http/i-http-client';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { MetadataApi } from '@core/metadata/metadata-api';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import { RecordsApi } from '@core/records/records-api';
import {
  relationHydrationSchema,
  type RecordEnvelope,
  type RelationHydration,
} from '@core/records/contracts';
import RecordWorkspace from '@core/records/views/RecordWorkspace.vue';
import {
  fieldsPort,
  filterBuilderViewPort,
  metadataPort,
  recordCreationViewPort,
  recordsPort,
  relationsPort,
} from '@core/runtime/ports';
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
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<div><input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)"/><slot/><slot name="trailing"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot/></button>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({ default: { template: '<select/>' } }));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open', 'content'],
    emits: ['update:open'],
    template: '<div v-if="open"><slot name="body"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({ default: { template: '<div><slot/></div>' } }));

const cleanup: (() => void)[] = [];
afterEach(() =>
  cleanup
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose()),
);

async function openCard(
  placements: { key: string; kind: LayoutWidget['kind'] }[],
  writable = true,
) {
  const metadata = object([
    field(),
    ...placements.map(({ key }) =>
      field(key, 'relation_many', {
        api: { read: true, write: writable },
        uiEditable: writable,
        inlineEditable: writable,
      }),
    ),
  ]);
  metadata.relations = placements.map(({ key }) => ({
    sourceObject: metadata.key,
    key,
    field: key,
    kind: 'many_to_many',
    direction: 'forward',
    relatedObjects: ['Target'],
    cardinality: 'many',
  }));
  const layout: LayoutDocument = {
    entity: metadata.key,
    kind: 'detail',
    formatVersion: 4,
    left: [],
    startTab: placements[0]!.key,
    tabs: placements.map(({ key, kind }) => ({
      id: key,
      widgets: [
        {
          id: `widget-${key}`,
          kind,
          field: key,
          x: 0,
          y: 0,
          width: 12,
          height: 1,
          ...(kind === 'relation'
            ? { view: { views: ['table' as const] }, miniTable: { display: 'tags' as const } }
            : {}),
        },
      ],
    })),
  };
  const root: RecordEnvelope = {
    objectKey: metadata.key,
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'Record' },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  const targets = new Map(
    placements.map(({ key }) => [
      key,
      {
        ...root,
        objectKey: 'Target',
        id: crypto.randomUUID(),
        values: {},
        referenceLabel: `Original ${key}`,
        referenceReadable: true,
        referencePresentation: { open: null, hasImage: false },
      },
    ]),
  );
  const requests: RelationHydration[] = [];
  const http: IHttpClient = {
    async request<T>(path: string, decoder: ResponseDecoder<T>): Promise<T> {
      const url = new URL(path, 'http://example.local');
      if (url.pathname === '/api/metadata/objects/Target')
        return decoder.parse({ ...object(), key: 'Target' });
      if (url.pathname !== `/api/records/${root.objectKey}/${root.id}`)
        throw new Error(`Unexpected read: ${path}`);
      const hydration = relationHydrationSchema.parse(
        JSON.parse(url.searchParams.get('hydrateRelations') ?? '{}'),
      );
      requests.push(hydration);
      return decoder.parse({
        ...root,
        relationPreviews: Object.fromEntries(
          (hydration.fields ?? []).map((key) => [
            key,
            {
              items: [targets.get(key)!],
              total: 1,
              complete: true,
              atVersion: root.version,
              policyRevision: metadata.policyRevision,
              modelRevision: metadata.modelRevision,
              dependencies: ['Target'],
            },
          ]),
        ),
      });
    },
  };
  const query = vi.fn(async () => ({ items: [], total: 0, policyRevision: 1 }));
  const previews = vi.fn(async () => ({}));
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureLiveQueries(cache);
  cache.setQueryData(['metadata', 'object', metadata.key], metadata);
  cache.setQueryData(['metadata', 'layout', metadata.key, 'detail'], layout);
  cleanup.push(() => cache.clear());
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div/>' } }],
  });
  await router.push('/');
  const wrapper = mount(RecordWorkspace, {
    attachTo: document.body,
    props: { objectKey: root.objectKey, recordId: root.id },
    global: {
      plugins: [createPinia(), router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: new RecordsApi(http),
        [metadataPort as symbol]: new MetadataApi(http),
        [relationsPort as symbol]: { query, previews },
        [fieldsPort as symbol]: runtime,
        [filterBuilderViewPort as symbol]: { template: '<div/>' },
        [recordCreationViewPort as symbol]: { resolve: () => undefined },
        ...inactivePreferencePorts(cache),
      },
      stubs: {
        RecordDraftScope: { template: '<div><slot :conflicts="[]"/></div>' },
        RecordField: true,
        RecordCardHeader: true,
        RecordActionBar: true,
        RecordCollaboration: true,
        WidgetSurface: { template: '<div><slot :expanded="false"/></div>' },
        AppIcon: true,
        CopyValueButton: true,
        ClearValueButton: true,
        UTooltip: { template: '<span><slot /></span>' },
        UDropdownMenu: true,
        ConfirmDialog: true,
        UnsavedChangesDialog: true,
      },
    },
  });
  cleanup.push(() => wrapper.unmount());
  await flushPromises();
  await expect.poll(() => wrapper.find('.record-workspace-skeleton').exists()).toBe(false);
  return {
    wrapper,
    requests,
    query,
    previews,
    async rename(key: string) {
      const previous = targets.get(key)!;
      targets.set(key, {
        ...previous,
        version: previous.version + 1,
        referenceLabel: `Renamed ${key}`,
      });
      await invalidateRecords(cache, { Target: [previous.id] });
      await flushPromises();
    },
  };
}

it.each([true, false])(
  'hydrates an expanded cold CRM related-view summary before editing or opening its modal (writable: %s)',
  async (writable) => {
    const { wrapper, requests, query, previews } = await openCard(
      [{ key: 'contacts', kind: 'relation' }],
      writable,
    );
    expect(
      wrapper
        .get('[data-card-section="contacts"] .record-section-heading[aria-expanded]')
        .attributes('aria-expanded'),
    ).toBe('false');
    expect(requests).toEqual([{ fields: [], limit: 50 }]);
    const heading = wrapper.get<HTMLButtonElement>(
      '[data-card-section="contacts"] .record-section-heading[aria-expanded]',
    );
    heading.element.click();
    await expect.poll(() => heading.attributes('aria-expanded')).toBe('true');
    await expect
      .poll(() => wrapper.get('[data-widget-id="widget-contacts"]').text())
      .toContain('Original contacts');
    expect(requests).toEqual([
      { fields: [], limit: 50 },
      { fields: ['contacts'], limit: 50 },
    ]);
    expect(query).not.toHaveBeenCalled();
    expect(previews).not.toHaveBeenCalled();
  },
);

it('refreshes every open CRM section and stops requesting a collapsed section', async () => {
  const { wrapper, requests, query, previews, rename } = await openCard([
    { key: 'payments', kind: 'field' },
    { key: 'contacts', kind: 'field' },
  ]);
  await wrapper
    .get('[data-card-section="payments"] .record-section-heading[aria-expanded]')
    .trigger('click');
  await wrapper
    .get('[data-card-section="contacts"] .record-section-heading[aria-expanded]')
    .trigger('click');
  await flushPromises();
  expect(
    wrapper
      .get('[data-card-section="payments"] .record-section-heading[aria-expanded]')
      .attributes('aria-expanded'),
  ).toBe('true');
  expect(
    wrapper
      .get('[data-card-section="contacts"] .record-section-heading[aria-expanded]')
      .attributes('aria-expanded'),
  ).toBe('true');
  await rename('payments');
  const displayed = (field: string) =>
    wrapper.get<HTMLInputElement>(`[data-widget-id="widget-${field}"] input`).element.value;
  await expect.poll(() => displayed('payments')).toContain('Renamed payments');
  expect(displayed('contacts')).toBe('Original contacts');
  expect(requests.at(-1)).toEqual({ fields: ['payments', 'contacts'], limit: 50 });
  await wrapper
    .get('[data-card-section="payments"] .record-section-heading[aria-expanded]')
    .trigger('click');
  await rename('contacts');
  await expect.poll(() => displayed('contacts')).toContain('Renamed contacts');
  expect(requests.at(-1)).toEqual({ fields: ['contacts'], limit: 50 });
  expect(query).not.toHaveBeenCalled();
  expect(previews).not.toHaveBeenCalled();
});
