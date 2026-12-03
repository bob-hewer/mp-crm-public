import '../../src/styles/main.css';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import WorkflowNodeConfig from '@platform/automations/views/WorkflowNodeConfig.vue';
import { field, object } from '../unit/fixtures';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RecordsApi } from '@core/records/records-api';
import { workflowActorsPort } from '@platform/automations/ports';
import type { WorkflowNode } from '@platform/automations/application/graph';
import type { IHttpClient } from '@core/http/i-http-client';

const userId = '00000000-0000-4000-8000-000000000001';
const metadata = object([
  field('name', 'short_text', { labelKey: 'name' }),
  field('price', 'decimal'),
  field('quantity', 'integer'),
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
const kind = new URLSearchParams(location.search).get('kind') ?? 'approval';
const node = ref<WorkflowNode>({
  id: 'current',
  kind: kind === 'read' ? 'read' : kind === 'http' ? 'http' : 'approval',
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
      : kind === 'read'
        ? {
            objectKey: 'WorkItem',
            recordId: { $ref: 'input.recordId' },
            filters: [{ field: 'quantity', op: 'eq', value: 5 }],
            limit: 50,
            offset: 0,
          }
        : { title: 'Заказ {{ trigger.name }}', description: '', assigneeId: null, fields: [] },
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
            h(WorkflowNodeConfig, {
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
