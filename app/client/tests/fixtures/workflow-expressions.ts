import '../../src/styles/main.css';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import FilterBuilderEditor from '@core/filters/FilterBuilderEditor.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import WorkflowNodeConfig from '@platform/automations/views/WorkflowNodeConfig.vue';
import { field, object } from '../unit/fixtures';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import type { Filter } from '@core/records/contracts';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RecordsApi } from '@core/records/records-api';
import { workflowActorsPort } from '@platform/automations/ports';
import type { WorkflowNode } from '@platform/automations/application/graph';
import type { IHttpClient } from '@core/http/i-http-client';

const userId = '00000000-0000-4000-8000-000000000001';
const metadata = object([
  field('name', 'short_text', {
    labelKey: 'name',
    filterOperators: ['eq', 'contains', 'is_null'],
  }),
  field('price', 'decimal'),
  field('notes', 'long_text'),
  field('phone', 'phone'),
  field('suggested', 'short_text', { config: { options: [{ key: 'city', label: 'City' }] } }),
  field('quantity', 'integer'),
  field('startsAt', 'datetime'),
  field('duration', 'duration'),
  field('status', 'enum', {
    config: {
      options: [
        { key: 'open', label: 'В работе' },
        { key: 'closed', label: 'Закрыто' },
      ],
    },
  }),
]);
const objects = [
  metadata,
  { ...object([field('displayName')]), key: 'User', titleField: 'displayName' },
  { ...object(), key: 'Company' },
];
const sources: WorkflowNode[] = [
  {
    id: 'read-user',
    kind: 'read',
    label: 'Найти пользователя',
    position: { x: 0, y: 0 },
    config: { objectKey: 'User', recordId: userId },
  },
  {
    id: 'read-company',
    kind: 'read',
    label: 'Найти компанию',
    position: { x: 0, y: 0 },
    config: { objectKey: 'Company', recordId: userId },
  },
  {
    id: 'load-json',
    kind: 'http',
    label: 'Получить JSON',
    position: { x: 0, y: 0 },
    config: { url: 'https://example.invalid/source', method: 'GET' },
  },
];
const fixtureOptions = new URLSearchParams(location.search);
const kind = fixtureOptions.get('kind') ?? 'approval';
const scalarFilters: Filter<unknown>[] = [
  { field: 'status', op: 'eq', value: 'open' },
  { field: 'notes', op: 'eq', value: 'Text' },
  { field: 'phone', op: 'eq', value: 'legacy' },
  { field: 'startsAt', op: 'eq', value: '2026-12-07T10:00:00Z' },
];
const standaloneFilters = ref<Filter<unknown>[]>(
  fixtureOptions.has('scalar')
    ? scalarFilters
    : [
        { field: 'name', op: 'contains', value: 'Сделка' },
        { field: 'startsAt', op: 'eq', value: '2026-12-07T10:00:00Z' },
        { field: 'quantity', op: 'in', value: [5, 10] },
        { field: 'duration', op: 'eq', value: 3600 },
        { field: 'status', op: 'in', value: ['open'] },
      ],
);
const node = ref<WorkflowNode>({
  id: 'current',
  kind:
    kind === 'read' || kind === 'create' || kind === 'http' || kind === 'form' ? kind : 'approval',
  label: 'Настройка шага',
  position: { x: 0, y: 0 },
  config:
    kind === 'http'
      ? {
          url: 'https://example.invalid/orders',
          method: 'POST',
          headerEntries: [],
          bodyEntries: [],
        }
      : kind === 'create'
        ? {
            objectKey: 'WorkItem',
            values: {
              price: '12.30',
              suggested: 'City',
              notes: 'Text',
              status: 'open',
              phone: '+12025550123',
              startsAt: '2026-12-07T10:00:00Z',
            },
          }
        : kind === 'read'
          ? {
              objectKey: 'WorkItem',
              recordId: { $ref: 'input.recordId' },
              filters: fixtureOptions.has('preset')
                ? [{ field: 'startsAt', op: 'eq', value: '2026-12-07T10:00:00Z' }]
                : [{ field: 'quantity', op: 'eq', value: 5 }],
              limit: 50,
              offset: 0,
            }
          : {
              title: 'Заказ {{ trigger.name }}',
              description: '',
              assigneeId: null,
              fields:
                kind === 'form'
                  ? [
                      {
                        key: 'name',
                        label: { $template: 'Имя {{ trigger.name }}' },
                        kind: 'short_text',
                      },
                      {
                        key: 'lines',
                        label: 'Строки',
                        kind: 'collection',
                        columns: [
                          {
                            key: { $expr: '"amount"' },
                            label: 'Сумма',
                            kind: 'decimal',
                          },
                        ],
                      },
                    ]
                  : [],
            },
});
const invalid = ref(false);
const revision = ref(0);
const http: IHttpClient = {
  async request(path, decoder) {
    if (path === '/api/metadata/objects')
      return decoder.parse({ objects, administrator: true, policyRevision: 1 });
    const descriptor = objects.find((item) => path === `/api/metadata/objects/${item.key}`);
    if (descriptor) return decoder.parse(descriptor);
    if (path.endsWith('/labels')) return decoder.parse({ items: [] });
    throw new Error(`Unexpected workflow fixture request: ${path}`);
  },
};
const actor = {
  id: userId,
  objectKey: 'User',
  version: 1,
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  values: { displayName: 'Исполнитель теста' },
};
const runtime = createRuntime();
const app = createApp({
  render: () =>
    h(UApp, null, {
      default: () =>
        h('main', { class: 'mx-auto max-w-3xl p-6 space-y-5' }, [
          h(
            'h1',
            { class: 'text-xl font-semibold' },
            kind === 'http' ? 'HTTP-запрос' : kind === 'read' ? 'Получить записи' : 'Согласование',
          ),
          h('section', { class: 'rounded-xl border border-default bg-default p-5' }, [
            kind === 'filters'
              ? h(FilterBuilderEditor, {
                  metadata,
                  modelValue: standaloneFilters.value,
                  'onUpdate:modelValue': (filters: Filter<unknown>[]) => {
                    standaloneFilters.value = filters;
                  },
                })
              : h(WorkflowNodeConfig, {
                  key: revision.value,
                  node: node.value,
                  sources,
                  objects,
                  nested: false,
                  trigger: { kind: 'create', object_key: 'WorkItem', config: {} },
                  onChange: (config: Record<string, unknown>) => {
                    node.value = { ...node.value, config };
                  },
                  onInvalid: (value: boolean) => {
                    invalid.value = value;
                  },
                }),
          ]),
          h(
            UButton,
            {
              disabled: invalid.value,
              onClick: () => {
                node.value = JSON.parse(JSON.stringify(node.value)) as WorkflowNode;
                revision.value++;
              },
            },
            () => 'Перечитать конфигурацию',
          ),
          h('output', { id: 'validity' }, invalid.value ? 'invalid' : 'valid'),
          h('details', [
            h('summary', 'Конфигурация фикстуры'),
            h('pre', { id: 'configuration' }, JSON.stringify(node.value.config)),
          ]),
        ]),
    }),
});
runtime.install(app);
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(workflowActorsPort, { list: async () => [actor], get: async () => actor });
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  }),
);
app.use(ui);
app.mount('#workflow-expressions');
