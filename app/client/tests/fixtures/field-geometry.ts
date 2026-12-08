import '../../src/styles/main.css';
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createRouter, createMemoryHistory } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';
import {
  metadataPort,
  relationsPort,
  recordsPort,
  recordCreationViewPort,
} from '@core/runtime/ports';
import { RecordsApi } from '@core/records/records-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RelationsApi } from '@core/relations/relations-api';
import type { IHttpClient } from '@core/http/i-http-client';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { LayoutDraftPreview } from '@platform/configuration/application/layout-draft-preview';
import { layoutEditorPort } from '@core/runtime/ports';
import LayoutEditorActions from '@platform/configuration/views/LayoutEditorActions.vue';
import EmptyTaskBoard from './EmptyTaskBoard.vue';
import FieldGeometry from './FieldGeometry.vue';
import { configurationPort } from '@platform/configuration/ports';
import { authoringFixture } from './configuration-authoring';

const editableCurrency = new URLSearchParams(location.search).get('currency');
const metadata = object([
  field('name', 'short_text', { required: true }),
  field('status', 'enum', {
    config: { options: [{ key: 'paid', label: 'Paid', color: '#c58016' }] },
  }),
  field('allDay', 'boolean'),
  field('start', 'datetime'),
  field('end', 'datetime'),
  field('duration', 'duration'),
  field('items', 'relation_many'),
  field('total', 'currency', {
    computed: !editableCurrency,
    uiEditable: !!editableCurrency,
    writable: !!editableCurrency,
    config: { currency: editableCurrency ?? 'RUB', precision: 2 },
  }),
  field('strings', 'string_array'),
  field('assignee', 'relation'),
  field('notes', 'long_text'),
  field('urls', 'multi_url'),
  field('body', 'rich_text'),
]);
const emptyBoard = new URLSearchParams(location.search).has('emptyBoard');
if (emptyBoard) {
  metadata.key = 'Task';
  metadata.titleField = 'name';
  metadata.actions.create = true;
  metadata.valuesSchemas.create.properties = { name: {}, lists: {} };
}
metadata.modelRevision = 'a'.repeat(64);
metadata.relations = ['items', 'assignee'].map((key) => ({
  key,
  field: key,
  sourceObject: metadata.key,
  direction: 'forward',
  relatedObjects: ['Contact'],
  kind: key === 'items' ? 'many_to_many' : 'many_to_one',
  cardinality: key === 'items' ? 'many' : 'one',
}));
const record: RecordEnvelope = {
  objectKey: metadata.key,
  id: '00000000-0000-4000-8000-000000000001',
  version: 1,
  createdBy: '00000000-0000-4000-8000-000000000010',
  updatedBy: '00000000-0000-4000-8000-000000000010',
  createdAt: '2026-09-20T14:00:00Z',
  updatedAt: '2026-09-20T16:00:00Z',
  deletedAt: null,
  values: {
    name: 'Stable text',
    status: 'paid',
    allDay: false,
    start: '2026-09-20T14:00:00Z',
    end: '2026-09-20T16:00:00Z',
    duration: 7200,
    total: editableCurrency ? '0' : '10000',
    strings: ['First', 'Second'],
    notes: 'First line\nSecond line',
    urls: ['https://example.com/first', 'https://example.com/second'],
    body: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Saved note' }] }],
    },
  },
};
const layout: LayoutDocument = {
  formatVersion: 2,
  entity: metadata.key,
  kind: 'detail',
  sidebar: ['$createdAt', '$createdBy', '$updatedAt', '$updatedBy'],
  blocks: [
    {
      key: 'main',
      rows: [
        ['name', 'status', 'allDay', 'duration'],
        ['start', 'end'],
        ['items', 'total'],
        ['strings', 'assignee'],
        ['notes', 'urls'],
        ['body'],
      ].map((keys, index) => ({
        key: `r${index}`,
        columns: keys.map((key) => ({ key, fields: [key] })),
      })),
    },
  ],
};
if (emptyBoard) metadata.detailLayout = layout;
const contact = { ...object([field('name'), field('recordImage', 'image')]), key: 'Contact' };
const photoId = '00000000-0000-4000-8000-000000000022';
const candidatePhoto = {
  original: photoId,
  crop: { x: 0, y: 0, size: 1 },
  variants: { 64: photoId, 128: photoId, 256: photoId, 1024: photoId },
};
// All record/relation traffic stays in this in-memory fixture.
const http: IHttpClient = {
  async request(path, decoder, options) {
    const albumId = '00000000-0000-4000-8000-000000000021';
    if (emptyBoard && path === '/api/metadata/objects/Album')
      return decoder.parse({
        ...contact,
        key: 'Album',
        objectId: albumId,
        ui: { ...contact.ui, tasksEnabled: true },
      });
    if (emptyBoard && path.startsWith('/api/task-planning/lists/') && path.endsWith('/boards')) {
      const stored = sessionStorage.getItem(path);
      const catalog = stored
        ? JSON.parse(stored)
        : {
            revision: 0,
            typesRevision: 0,
            canConfigure: true,
            boards: [],
            autoScheduleParents: false,
            crmOptions: path.includes(albumId) ? { subtaskDepth: 4, manualBooking: null } : null,
            types: [
              {
                id: 'task',
                name: 'Task',
                isMilestone: false,
                resourceModes: { person: 'none', place: 'none', equipment: 'none' },
              },
            ],
          };
      if (options?.method === 'PUT') {
        const change = options.body as { autoScheduleParents: boolean };
        catalog.autoScheduleParents = change.autoScheduleParents;
        catalog.revision++;
        sessionStorage.setItem(path, JSON.stringify(catalog));
      }
      return decoder.parse(catalog);
    }

    if (emptyBoard && path.startsWith('/api/records/Task') && options?.method === 'POST')
      sessionStorage.setItem('fixture-task-request', path);
    if (options?.method === 'PATCH' && path === '/api/records/WorkItem/' + record.id) {
      const patch = options.body as { expectedVersion: number; values: RecordEnvelope['values'] };
      sessionStorage.setItem('geometry-last-patch', JSON.stringify(patch));
      return decoder.parse({
        ...record,
        version: patch.expectedVersion + 1,
        values: { ...record.values, ...patch.values },
      });
    }
    if (path === '/api/field-values/snapshot') {
      const request = options?.body as { fieldKey: string; expectedVersion: number };
      const ids = ['00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];
      return decoder.parse({
        ...request,
        atVersion: request.expectedVersion,
        value: request.fieldKey === 'assignee' ? ids[0] : ids,
      });
    }
    if (path === '/api/records/User/labels')
      return decoder.parse({ items: [{ id: record.createdBy, label: 'Local Admin' }] });
    if (path === '/api/records/Contact/labels')
      return decoder.parse({
        items: [1, 2].map((index) => ({
          id: `00000000-0000-4000-8000-00000000000${index + 1}`,
          label: `Contact ${index}`,
        })),
      });
    if (path.endsWith('/preview')) return decoder.parse({ values: record.values });
    if (path.endsWith('/candidates')) {
      return decoder.parse({
        items: [
          {
            ...record,
            objectKey: 'Contact',
            id: '00000000-0000-4000-8000-000000000004',
            values: {
              name: 'Contact 3',
              ...(new URLSearchParams(location.search).has('relationPhoto') && {
                recordImage: candidatePhoto,
              }),
            },
          },
        ],
        total: 1,
        policyRevision: 1,
      });
    }
    if (options?.method && options.method !== 'GET' && !path.endsWith('/query')) {
      throw new Error('Geometry fixture does not persist records');
    }
    if (path.includes('/metadata/')) return decoder.parse(contact);
    const items = [1, 2].slice(0, path.includes('assignee') ? 1 : 2).map((index) => ({
      ...record,
      objectKey: 'Contact',
      id: `00000000-0000-4000-8000-00000000000${index + 1}`,
      values: { name: `Contact ${index}` },
    }));
    return decoder.parse({ items, total: items.length, policyRevision: 1 });
  },
};
const runtime = createRuntime();
const configuration = authoringFixture(metadata, layout);
const app = emptyBoard
  ? createApp(EmptyTaskBoard, { metadata })
  : createApp(FieldGeometry, {
      metadata,
      record,
      layout: configuration.layout,
      requests: configuration.requests,
    });
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.provide(metadataPort, new MetadataApi(http));
app.provide(relationsPort, new RelationsApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(recordCreationViewPort, { resolve: () => undefined });
app.provide(configurationPort, configuration.ports);
if (emptyBoard) {
  const state = configuration.ports.draft;
  const preview = new LayoutDraftPreview(state);
  app.provide(layoutEditorPort, {
    editing: () => state.layoutEditing.value,
    actions: LayoutEditorActions,
    hasChanges: () => !!state.session.value?.dirty,
    busy: () => state.busy.value,
    metadata: (source) => preview.metadata(source),
    layout: (layout, metadata, list) => preview.layout(layout, metadata, list),
    kanban: (source, metadata) => preview.kanban(source, metadata),
    table: (source, keys, size) => preview.table(source, keys, size),
  });
}
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      {
        name: 'records',
        path: '/records/:objectKey',
        component: { template: '<div />' },
      },
      {
        name: 'record-detail',
        path: '/records/:objectKey/:recordId',
        component: { template: '<div />' },
      },
    ],
  }),
);
app.use(ui);
app.mount('#geometry');
