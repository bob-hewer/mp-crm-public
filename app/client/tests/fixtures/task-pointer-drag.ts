import '../../src/styles/main.css';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { initialAppearance } from '@core/preferences/contracts';
import {
  routeNames,
  routePaths,
  taskFolderObjectKey,
  taskListObjectKey,
} from '@core/routing/routes';
import { recordsPort, resourcesPort } from '@core/runtime/ports';
import { resourcePlanningPort, ResourcePlanningApi } from '@core/resources/resource-planning';
import { ResourcesApi } from '@core/resources/resources-api';
import { RecordsApi } from '@core/records/records-api';
import type { IHttpClient } from '@core/http/i-http-client';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import TaskRows from '@core/records/views/TaskRows.vue';
import TasksNavigation from '@core/shell/TasksNavigation.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';

const runtime = createRuntime();
const taskMetadata = { ...object([field()]), key: 'Task' };
const initialList = '00000000-0000-4000-8000-000000000001';
const targetList = '00000000-0000-4000-8000-000000000002';
const folderId = '00000000-0000-4000-8000-000000000003';
const taskId = '00000000-0000-4000-8000-000000000004';
const folderMetadata = {
  ...object([field(), field('position', 'integer')]),
  key: taskFolderObjectKey,
};
const listMetadata = {
  ...object([field(), field('position', 'integer'), field('folder', 'relation')]),
  key: taskListObjectKey,
};
function row(objectKey: string, id: string, name: string, position: number): RecordEnvelope {
  return { objectKey, id, version: 1, values: { name, position }, deletedAt: null };
}
const folder = row(taskFolderObjectKey, folderId, 'Test folder', 3072);
const task = row('Task', taskId, 'Drag this task', 0);
const entries = ref([
  row(taskListObjectKey, initialList, 'Source list', 1024),
  row(taskListObjectKey, targetList, 'Destination list', 2048),
  folder,
]);
const moves = ref<
  { id: string; sourceListId?: string; targetListId?: string; expectedVersion: number }[]
>([]);
const writes = ref<{ id: string; values: RecordValues; expectedVersion: number }[]>([]);
const opened = ref<string[]>([]);
for (const metadata of [taskMetadata, listMetadata, folderMetadata]) {
  runtime.cache.setQueryData(['metadata', 'object', metadata.key], metadata);
}
for (const key of ['Tag', 'ResourceSection', 'PlanningResource', 'Performer']) {
  runtime.cache.setQueryData(['metadata', 'object', key], { ...object(), key, actions: {} });
}
runtime.cache.setQueryData(['preferences'], {
  version: 1,
  values: { ...initialAppearance, language: 'en' },
});
runtime.cache.setQueryData(['session'], { authenticated: false });
runtime.cache.setQueryData(['navigation'], { entries: [] });
runtime.cache.setQueryData(['planning', 'catalog'], { sections: [], targets: [] });
const app = createApp({
  render: () =>
    h(
      UApp,
      {},
      {
        default: () =>
          h('main', { class: 'flex gap-12 p-5', 'data-task-pointer-fixture': '' }, [
            h(TasksNavigation, { class: 'w-72' }),
            h('section', { class: 'w-96' }, [
              h(TaskRows, {
                metadata: taskMetadata,
                records: [task],
                draggable: true,
                sourceListId: initialList,
                onOpen: (id: string) => opened.value.push(id),
              }),
              h('div', { 'data-drag-outside': '', style: 'height:160px;width:300px' }),
              h('output', { 'data-task-moves': '' }, JSON.stringify(moves.value)),
              h('output', { 'data-list-writes': '' }, JSON.stringify(writes.value)),
              h('output', { 'data-task-opens': '' }, JSON.stringify(opened.value)),
            ]),
          ]),
      },
    ),
});
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
const http: IHttpClient = {
  async request(path, decoder, options) {
    const table = /^\/api\/views\/([^/]+)\/table\/query$/.exec(path);
    if (table) {
      const objectKey = table[1];
      const items = entries.value.filter((entry) => entry.objectKey === objectKey);
      return decoder.parse({
        items,
        total: items.length,
        policyRevision: 1,
        layout: { formatVersion: 3, entity: objectKey, kind: 'list', fields: ['name'] },
      });
    }
    if (path === `/api/records/Task/${taskId}/move-list`) {
      const { sourceListId, targetListId, expectedVersion } = options?.body as Omit<
        (typeof moves.value)[number],
        'id'
      >;
      moves.value.push({ id: taskId, sourceListId, targetListId, expectedVersion });
      return decoder.parse({
        record: { ...task, version: task.version + 1 },
        confirmationRequired: false,
        contextRequired: false,
      });
    }
    const update = /^\/api\/records\/([^/]+)\/([^/]+)$/.exec(path);
    if (update && options?.method === 'PATCH') {
      const [, key, id] = update;
      const previous = entries.value.find((entry) => entry.id === id && entry.objectKey === key)!;
      const { values, expectedVersion } = options.body as {
        values: RecordValues;
        expectedVersion: number;
      };
      writes.value.push({ id: previous.id, values, expectedVersion });
      const next = {
        ...previous,
        version: previous.version + 1,
        values: { ...previous.values, ...values },
      };
      if (Object.hasOwn(values, 'folder')) {
        next.relationPreviews = {
          folder: values.folder
            ? {
                items: [
                  {
                    id: folder.id,
                    objectKey: folder.objectKey,
                    version: folder.version,
                    deletedAt: null,
                    values: {},
                    referenceReadable: true,
                    referenceLabel: 'Test folder',
                    referencePresentation: { hasImage: false, open: null },
                  },
                ],
                total: 1,
                complete: true,
                atVersion: next.version,
                policyRevision: 1,
                modelRevision: listMetadata.modelRevision,
                dependencies: [taskFolderObjectKey],
              }
            : null,
        };
      }
      entries.value = entries.value.map((entry) => (entry.id === id ? next : entry));
      return decoder.parse(next);
    }
    if (path === '/api/ui/navigation')
      return decoder.parse({ entries: [], administration: false, policyRevision: 1 });
    if (path === '/api/task-planning/resources')
      return decoder.parse({ sections: [], targets: [], modelRevisions: {} });
    throw new Error(`Unexpected task fixture request ${path}`);
  },
};
app.provide(recordsPort, new RecordsApi(http));
app.provide(resourcesPort, new ResourcesApi(http));
app.provide(resourcePlanningPort, new ResourcePlanningApi(http));
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', redirect: '/tasks/list/' + initialList },
    { path: routePaths.tasks, name: routeNames.tasks, component: { render: () => null } },
  ],
});
app.use(router);
await router.replace('/tasks/list/' + initialList);
app.use(ui);
app.mount('#task-pointer-drag');
