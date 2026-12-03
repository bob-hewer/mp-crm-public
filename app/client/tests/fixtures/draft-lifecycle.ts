import '../../src/styles/main.css';
import { createApp, defineComponent, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createRouter, createMemoryHistory, RouterLink, RouterView } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { recordActionsPort } from '@core/records/action-port';
import { RecordsApi } from '@core/records/records-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import type { IHttpClient } from '@core/http/i-http-client';
import type { RecordEnvelope } from '@core/records/contracts';
import RecordWorkspace from '@core/records/views/RecordWorkspace.vue';
import RecordCreate from '@core/records/views/RecordCreate.vue';

const metadata = object([
  field('name', 'short_text', { required: true }),
  field('count', 'integer'),
]);
let record: RecordEnvelope = {
  objectKey: 'WorkItem',
  id: '00000000-0000-4000-8000-000000000001',
  version: 1,
  createdBy: null,
  updatedBy: null,
  createdAt: '',
  updatedAt: '',
  deletedAt: null,
  values: { name: 'Исходное название', count: 5 },
};
// No traffic leaves this in-memory fixture, including saves.
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path.includes('/metadata/objects/')) return decoder.parse(metadata);
    if (path.includes('/layouts/'))
      return decoder.parse({
        formatVersion: 3,
        entity: 'WorkItem',
        kind: path.split('/').at(-1),
        blocks: [
          {
            key: 'main',
            rows: [
              {
                key: 'row',
                columns: [
                  { key: 'name', fields: ['name'] },
                  { key: 'count', fields: ['count'] },
                ],
              },
            ],
          },
        ],
      });
    if (options?.method === 'PATCH' || options?.method === 'POST') {
      const body = options.body as { values: Record<string, unknown> };
      record = {
        ...record,
        version: record.version + 1,
        values: { ...record.values, ...body.values },
      };
    }
    return decoder.parse(record);
  },
};
const runtime = createRuntime();
const card = defineComponent({
  setup() {
    const view = ref<InstanceType<typeof RecordWorkspace>>();
    const closed = ref(false);
    return () =>
      closed.value
        ? h('p', 'Карточка закрыта')
        : h('section', [
            h(
              'button',
              {
                class: 'mb-4 border rounded px-3 py-1',
                onClick: async () => {
                  if (await view.value?.requestLeave()) closed.value = true;
                },
              },
              'Закрыть карточку',
            ),
            h(RecordWorkspace, { ref: view, objectKey: 'WorkItem', recordId: record.id }),
          ]);
  },
});
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', component: card },
    { path: '/other', component: { render: () => h('p', 'Другая страница') } },
    { path: '/create', component: RecordCreate, props: { objectKey: 'WorkItem' } },
  ],
});
const app = createApp(
  defineComponent({
    setup: () => () =>
      h(
        UApp,
        {},
        {
          default: () =>
            h('main', { class: 'max-w-4xl p-8 mx-auto' }, [
              h('nav', { class: 'flex gap-5 mb-8' }, [
                h(RouterLink, { to: '/' }, { default: () => 'Карточка' }),
                h(RouterLink, { to: '/create' }, { default: () => 'Создание' }),
                h(RouterLink, { to: '/other' }, { default: () => 'Другая страница' }),
              ]),
              h(RouterView),
            ]),
        },
      ),
  }),
);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(recordActionsPort, {
  list: async () => ({ items: [] }),
  invoke: async () => {
    throw new Error('No actions in fixture');
  },
});
app.use(router);
app.use(ui);
app.mount('#draft');
