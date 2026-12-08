// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { RecordsApi } from '@core/records/records-api';
import RecordPicker from '@core/ui/RecordPicker.vue';
import WorkflowRecordPicker from '@platform/automations/views/WorkflowRecordPicker.vue';
import { object } from './fixtures';

vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({
    data: ref(object()),
    isPending: ref(false),
    error: ref(undefined),
    refetch: vi.fn(),
  }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ entity: (key: string) => key, t: (key: string) => key }),
}));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
const notices = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));

const row = {
  objectKey: 'WorkItem',
  id: '5d2191d4-dfae-464d-a80f-5349013a3b95',
  version: 2,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-10-16T10:00:00Z',
  updatedAt: '2026-10-16T11:00:00Z',
  deletedAt: '2026-10-16T11:00:00Z',
  purgeAt: '2027-01-24T11:00:00Z',
  values: { name: 'Restore candidate' },
};
let view: VueWrapper | undefined;
let cache: QueryClient | undefined;
let router: ReturnType<typeof createRouter> | undefined;
afterEach(() => {
  view?.unmount();
  cache?.clear();
  router?.options.history.destroy();
  notices.error.mockClear();
});

function render(
  scope: 'active' | 'trash',
  modelValue: unknown = undefined,
  objects = ['WorkItem'],
  multiple = false,
) {
  const paths: string[] = [];
  const api = new RecordsApi({
    async request(path, decoder) {
      paths.push(path);
      if (path.endsWith('/labels'))
        return decoder.parse({ items: [{ id: row.id, label: `Label ${path.split('/')[3]}` }] });
      if (path.endsWith(`/trash/${row.id}`)) return decoder.parse(row);
      return decoder.parse({
        items: [scope === 'trash' ? row : { ...row, deletedAt: null }],
        total: 1,
        policyRevision: 1,
      });
    },
  });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<span />' } }],
  });
  void router.push('/');
  view = mount(WorkflowRecordPicker, {
    props: { objects, multiple, modelValue, scope },
    attachTo: document.body,
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: { object: async () => object() },
        [recordsPort as symbol]: api,
      },
    },
  });
  return { view, paths };
}

it.each(['active', 'trash'] as const)(
  'queries only the selected %s visibility through the shared picker',
  async (scope) => {
    const { view, paths } = render(scope);
    await view.getComponent(RecordPicker).get('button').trigger('click');
    await flushPromises();
    const path = `/api/records/WorkItem/${scope === 'trash' ? 'trash/query' : 'query'}`;
    expect(paths).toEqual([path]);
    const candidate = new DOMWrapper(document.body)
      .findAll('button')
      .find((button) => button.text() === 'Restore candidate');
    expect(candidate).toBeDefined();
    await candidate!.trigger('click');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([row.id]);
  },
);

it('hydrates an already selected trashed target through its authorized trash endpoint', async () => {
  const { view, paths } = render('trash', row.id);
  await flushPromises();
  expect(paths).toEqual([`/api/records/WorkItem/trash/${row.id}`]);
  expect(
    view.getComponent(RecordPicker).get<HTMLInputElement>('input[role="combobox"]').element.value,
  ).toBe('Restore candidate');
  expect(view.getComponent(RecordPicker).props('scope')).toBe('trash');
});

it('keeps references with the same record ID in one native tag field across object types', async () => {
  const values = ['WorkItem', 'OtherItem'].map((objectKey) => ({ objectKey, recordId: row.id }));
  const { view } = render('active', values, ['WorkItem', 'OtherItem'], true);
  await flushPromises();
  const labels = view.findAll('[data-slot=itemText]');
  expect(labels.map((label) => label.text())).toEqual(['Label WorkItem', 'Label OtherItem']);
  await view.findAll('[data-slot=itemDelete]')[0]!.trigger('click');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([[values[1]]]);
});
