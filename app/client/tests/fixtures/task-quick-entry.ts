import '../../src/styles/main.css';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import TaskQuickEntry from '@core/records/views/TaskQuickEntry.vue';
import TaskContextTab from '@core/records/views/TaskContextTab.vue';
import CrmTaskContextTab from '@core/records/views/CrmTaskContextTab.vue';
import CalendarRecordDialog from '@core/records/views/CalendarRecordDialog.vue';
import TaskListBoards from '@platform/tasks/TaskListBoards.vue';
import { z } from 'zod';
import { HttpClient } from '@core/http/http-client';
import { RequestEpoch } from '@core/http/request-epoch';
import type { IHttpClient } from '@core/http/i-http-client';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { RelationDescriptor } from '@core/metadata/contracts';
import { MetadataApi } from '@core/metadata/metadata-api';
import { PresentationsApi } from '@core/presentation/presentations-api';
import { RecordsApi } from '@core/records/records-api';
import { RelationsApi } from '@core/relations/relations-api';
import { metadataPort, presentationsPort, recordsPort, relationsPort } from '@core/runtime/ports';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';

const listId = '20000000-0000-4000-8000-000000000002';
const parentId = '30000000-0000-4000-8000-000000000003';
const rootId = '50000000-0000-4000-8000-000000000005';
const context = { objectKey: 'Project', recordId: '40000000-0000-4000-8000-000000000004' };
const relation: RelationDescriptor = {
  sourceObject: 'Task',
  key: 'parent',
  field: 'subtasks',
  kind: 'one_to_many',
  direction: 'reverse',
  relatedObjects: ['Task'],
  cardinality: 'many',
};
const metadata = object([
  field('name'),
  field('canonicalValue'),
  field('lists', 'relation_many'),
  field('parent', 'relation'),
  field('contexts', 'relation_many'),
]);
metadata.key = 'Task';
metadata.relations = [relation];
const layout: LayoutDocument = {
  formatVersion: 4,
  entity: 'Task',
  kind: 'detail',
  revision: 'published-task-view',
  main: {
    id: 'main',
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 2,
    children: ['name', 'canonicalValue'].map((key, y) => ({
      id: key,
      kind: 'field',
      field: key,
      x: 0,
      y,
      width: 12,
      height: 1,
    })),
  },
  leftWidgets: [],
  tabs: [{ id: 'details', widgets: [] }],
  startTab: 'details',
  taskFieldScopes: { canonicalValue: 'all' },
};
metadata.detailLayout = layout;
const boardId = '60000000-0000-4000-8000-000000000006';
const stageId = '70000000-0000-4000-8000-000000000007';
const board = {
  id: boardId,
  key: 'browser-board',
  name: 'Browser board',
  stages: [
    {
      id: stageId,
      key: 'queue',
      label: 'Queue',
      color: '#2563eb',
      order: 0,
      role: 'start',
      requiredFields: [],
      conditions: null,
    },
  ],
  transitions: [],
  allowedTypeIds: ['task', 'meeting'],
  entryStageIds: [stageId],
  defaultStageId: stageId,
};

// These components and adapters are real; data and command responses are test-only.
// The only HTTP path is intercepted by the spec before this page opens.
const commands = new HttpClient(window.fetch.bind(window), new RequestEpoch(), {
  csrfToken: () => 'isolated-browser-fixture',
  expired() {},
});
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path === '/api/records/Task' && options?.method === 'POST')
      return commands.request(path, decoder, options);
    if (path === '/api/metadata/objects/Task') return decoder.parse(metadata);
    if (path.startsWith('/api/layouts/Task/detail')) return decoder.parse(layout);
    if (path === '/api/layouts/Task/kanban')
      return decoder.parse({ formatVersion: 2, entity: 'Task', kind: 'kanban', fields: [] });
    if (path === `/api/task-planning/lists/${listId}/boards`)
      return decoder.parse({
        revision: 1,
        typesRevision: 1,
        canConfigure: false,
        boards: [board],
        types: ['task', 'meeting'].map((id) => ({
          id,
          name: id === 'meeting' ? 'Meeting' : 'Task',
          isMilestone: false,
          resourceModes: { person: 'none', place: 'none', equipment: 'none' },
        })),
      });
    if (path === '/api/views/Task/kanban/board') {
      const query = z
        .object({ taskWorkspace: z.object({ backlog: z.boolean().optional() }) })
        .parse(options?.body);
      const keys = query.taskWorkspace.backlog ? ['backlog'] : [stageId];
      return decoder.parse({
        objectKey: 'Task',
        statusField: 'stageId',
        policyRevision: 1,
        boardRevision: 1,
        columns: keys.map((optionKey) => ({
          optionKey,
          label: optionKey,
          kind: 'option',
          count: 0,
          canCreate: false,
          canDrop: false,
        })),
        pages: keys.map((optionKey) => ({
          optionKey,
          items: [],
          offset: 0,
          hasMore: false,
          policyRevision: 1,
          boardRevision: 1,
        })),
      });
    }
    if (path === '/api/views/Task/kanban/cards')
      return decoder.parse({
        items: [],
        offset: 0,
        hasMore: false,
        policyRevision: 1,
        boardRevision: 1,
      });
    if (path.endsWith('/creation-title-number')) return decoder.parse({ number: 1 });
    if (path === `/api/task-planning/contexts/Project/${context.recordId}/root`)
      return decoder.parse({
        active: true,
        taskId: rootId,
        outcome: 'open',
        taskVersion: 1,
        recordVersion: 1,
      });
    if (path === '/api/relations/Task/parent/query')
      return decoder.parse({ items: [], total: 0, limit: 50, offset: 0 });
    throw new Error(`Unexpected fixture request: ${path}`);
  },
};
const surface = new URLSearchParams(location.search).get('surface');
const calendarOpen = ref(surface === 'calendar');
const runtime = createRuntime();
const app = createApp({
  render: () =>
    h(UApp, null, {
      default: () =>
        h('main', { style: 'padding:24px;max-width:800px' }, [
          h('h1', 'Task quick entry acceptance'),
          surface === 'board-toolbar'
            ? h(TaskListBoards, { metadata, listId })
            : surface === 'subtask'
              ? h(TaskContextTab, {
                  metadata,
                  relation,
                  anchor: { objectKey: 'Task', recordId: parentId },
                  active: true,
                  canLink: true,
                  subtasks: true,
                  listId,
                  startOpen: true,
                })
              : surface === 'crm'
                ? h(CrmTaskContextTab, {
                    metadata,
                    relation,
                    anchor: context,
                    active: true,
                    canLink: true,
                    planned: true,
                  })
                : surface === 'calendar'
                  ? calendarOpen.value
                    ? h(CalendarRecordDialog, {
                        objectKey: 'Task',
                        values: { name: 'Calendar task', lists: [listId] },
                        onClose: () => (calendarOpen.value = false),
                      })
                    : h('p', 'Calendar dialog closed')
                  : h(TaskQuickEntry, {
                      metadata,
                      startOpen: true,
                      listId,
                      filters: [{ field: 'canonicalValue', op: 'eq', value: 'Filtered value' }],
                      boardEntry: {
                        boardId: '60000000-0000-4000-8000-000000000006',
                        stageId: '70000000-0000-4000-8000-000000000007',
                        types: [{ id: '80000000-0000-4000-8000-000000000008', name: 'Task' }],
                      },
                      assigneeId: '90000000-0000-4000-8000-000000000009',
                    }),
        ]),
    }),
});
runtime.install(app);
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(relationsPort, new RelationsApi(http));
app.provide(presentationsPort, new PresentationsApi(http));
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  }),
);
app.use(ui);
app.mount('#task-entry');
