import '../../src/styles/main.css';
import { createApp, defineComponent, h, ref } from 'vue';
import { createRouter, createMemoryHistory } from 'vue-router';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createPinia } from 'pinia';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordField from '@core/records/views/RecordField.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import RelationField from '@core/relations/views/RelationField.vue';
import { RecordsApi } from '@core/records/records-api';
import { RelationsApi } from '@core/relations/relations-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { recordsPort, relationsPort, metadataPort } from '@core/runtime/ports';
import type { IHttpClient } from '@core/http/i-http-client';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import { field, object } from '../unit/fixtures';
const runtime = createRuntime();
const editing = ref(false);
const id = '00000000-0000-4000-8000-000000000001';
const descriptor = object([
  field('name', 'short_text', { computed: true, uiEditable: false }),
  field('firstName'),
  field('lastName'),
  field('middleName'),
  field('assignee', 'relation'),
  field('$createdBy', 'short_text', {
    uiEditable: false,
    writable: false,
    editability: 'read_only',
  }),
  field('$createdAt', 'datetime', { uiEditable: false, writable: false, editability: 'read_only' }),
]);
descriptor.relations = [
  {
    sourceObject: 'WorkItem',
    key: 'assignee',
    field: 'assignee',
    kind: 'many_to_one',
    direction: 'forward',
    relatedObjects: ['User'],
    cardinality: 'one',
  },
];
const user = {
  ...object([field('displayName')]),
  key: 'User',
  persistence: 'system' as const,
  titleField: 'displayName',
};
const record: RecordEnvelope = {
  objectKey: 'WorkItem',
  id,
  version: 1,
  createdBy: id,
  updatedBy: id,
  createdAt: '2026-09-28T15:40:00Z',
  updatedAt: '2026-09-28T15:40:00Z',
  deletedAt: null,
  values: { name: 'Алексей Соколов', firstName: 'Алексей', lastName: 'Соколов', middleName: null },
};
const person: RecordEnvelope = {
  ...record,
  objectKey: 'User',
  values: { displayName: 'Алексей Соколов' },
};
const layout: LayoutDocument = {
  formatVersion: 3,
  entity: 'WorkItem',
  kind: 'detail',
  blocks: [
    {
      key: 'main',
      rows: [
        {
          key: 'a',
          columns: [
            { key: 'a', fields: ['name'] },
            { key: 'b', fields: ['firstName'] },
          ],
        },
        {
          key: 'b',
          columns: [
            { key: 'a', fields: ['lastName'] },
            { key: 'b', fields: ['middleName'] },
          ],
        },
      ],
    },
  ],
  sidebar: ['assignee', '$createdBy', '$createdAt'],
};
const http: IHttpClient = {
  async request(path, decoder) {
    if (path.endsWith('/labels'))
      return decoder.parse({ items: [{ id, label: 'Алексей Соколов' }] });
    if (path.includes('/metadata/objects/')) return decoder.parse(user);
    if (path.endsWith('/query'))
      return decoder.parse({ items: [person], total: 1, policyRevision: 1 });
    throw new Error(`Unexpected fixture request ${path}`);
  },
};
const app = createApp(
  defineComponent({
    setup: () => () =>
      h(
        UApp,
        {},
        {
          default: () =>
            h('main', { class: 'page page--wide' }, [
              h('h1', 'Алексей Соколов'),
              h(
                'button',
                { id: 'toggle-edit', onClick: () => (editing.value = !editing.value) },
                editing.value ? 'Отмена' : 'Редактировать',
              ),
              editing.value
                ? h(RecordForm, {
                    descriptor,
                    original: record.values,
                    record,
                    layout,
                    externalActions: true,
                  })
                : h(
                    LayoutRenderer,
                    { layout, fields: descriptor.fields, objectKey: descriptor.key },
                    {
                      default: ({ field: f }: { field: FieldDescriptor }) =>
                        f.type === 'relation'
                          ? h(RelationField, { metadata: descriptor, record, fieldKey: f.key })
                          : h(RecordField, { metadata: descriptor, record, field: f }),
                    },
                  ),
            ]),
        },
      ),
  }),
);
runtime.install(app);
app.provide(recordsPort, new RecordsApi(http));
app.provide(relationsPort, new RelationsApi(http));
app.provide(metadataPort, new MetadataApi(http));
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/users/:userId', name: 'user-detail', component: { render: () => null } },
      { path: '/:pathMatch(.*)*', component: { render: () => null } },
    ],
  }),
);
app.use(ui);
app.mount('#app');
