import '../../src/styles/main.css';
import { createApp, h } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import AppShell from '@core/shell/AppShell.vue';
import PageMessageHost from '@core/ui/PageMessageHost.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import { routeNames, routePaths, namedRoute } from '@core/routing/routes';
import {
  menuPort,
  metadataPort,
  preferencesPort,
  presentationsPort,
  recordsPort,
  resourcesPort,
} from '@core/runtime/ports';
import { sessionKey } from '@core/auth/contracts';
import { ResourcesApi } from '@core/resources/resources-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RecordsApi } from '@core/records/records-api';
import { ResourcePlanningApi, resourcePlanningPort } from '@core/resources/resource-planning';
import { UserNotificationsApi, userNotificationsPort } from '@core/ui/user-notifications-api';
import { initialAppearance } from '@core/preferences/contracts';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { PresentationsApi } from '@core/presentation/presentations-api';
import type { RecordEnvelope } from '@core/records/contracts';
import type { IHttpClient } from '@core/http/i-http-client';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';

const taskWorkspace = new URLSearchParams(location.search).has('taskWorkspace');
const task: RecordEnvelope = {
  id: '00000000-0000-4000-8000-000000000002',
  objectKey: 'Task',
  version: 1,
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  values: { name: 'Проверить входящие задачи' },
};
const taskLayout = (kind: 'list' | 'detail') => ({
  formatVersion: 3,
  entity: 'Task',
  kind,
  blocks: [
    { key: 'main', rows: [{ key: 'title', columns: [{ key: 'title', fields: ['name'] }] }] },
  ],
});
const preferences = { version: 1, values: initialAppearance };

// The complete production AppShell runs against in-memory, schema-checked adapters.
const runtime = createRuntime();
runtime.cache.setQueryData(sessionKey, {
  authenticated: true,
  csrfToken: 'fixture',
  expiresAt: '',
  user: {
    id: '00000000-0000-4000-8000-000000000001',
    objectKey: 'User',
    version: 1,
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    values: { isSystemAdministrator: true, displayName: 'Администратор' },
  },
});
runtime.cache.setQueryData(['preferences'], preferences);
const trashObject = { ...object(), actions: { read: true, restore: true, delete: true } };
let trashRows = ['First sample', 'Second sample', 'Filtered out'].map((name, index) => ({
  ...task,
  objectKey: trashObject.key,
  id: `00000000-0000-4000-8000-00000000000${index + 2}`,
  deletedAt: '2026-07-01T00:00:00Z',
  purgeAt: '2026-10-09T00:00:00Z',
  values: { name },
}));
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path.startsWith('/api/ui/translations/'))
      return decoder.parse({ locale: 'ru', common: {}, entities: {} });
    if (path === '/api/ui/navigation')
      return decoder.parse({ entries: [], administration: true, policyRevision: 1 });
    if (path.startsWith('/api/notifications'))
      return decoder.parse({ items: [], unreadCount: 0, nextOffset: null });
    if (path === '/api/ui/preferences') return decoder.parse(preferences);
    if (path === '/api/metadata/objects')
      return decoder.parse({ administrator: true, policyRevision: 1, objects: [trashObject] });
    if (path === '/api/records/WorkItem/trash/query') {
      const search = (options?.body as { search?: string }).search ?? '';
      const items = trashRows.filter((item) => item.values.name.includes(search));
      return decoder.parse({ items, total: items.length, policyRevision: 1 });
    }
    if (path.startsWith('/api/records/WorkItem/trash/') && options?.method === 'POST') {
      const body = options.body as { modelRevision: string; expectedVersion?: number };
      if (body.modelRevision !== trashObject.modelRevision)
        throw new Error('Missing model revision');
      if (path.endsWith('/empty')) {
        const purged = trashRows.length;
        trashRows = [];
        return decoder.parse({ purged });
      }
      const record = trashRows.find((r) => path === `/api/records/WorkItem/trash/${r.id}/purge`);
      if (record && body.expectedVersion === record.version) {
        trashRows = trashRows.filter((r) => r !== record);
        return decoder.parse({ purged: 1 });
      }
      throw new Error('Unexpected purge or missing record version');
    }
    if (taskWorkspace) {
      if (path === '/api/metadata/objects/Task')
        return decoder.parse({ ...object([field(), field('dueAt', 'datetime')]), key: 'Task' });
      if (path === '/api/views/Task/calendar/query')
        return decoder.parse({
          events: [],
          timeZone: 'Europe/Moscow',
          defaultView: 'week',
          policyRevision: 1,
        });
      if (path === '/api/views/Task/table/query')
        return decoder.parse({
          items: [task],
          total: 1,
          policyRevision: 1,
          layout: taskLayout('list'),
        });
      if (path.startsWith('/api/layouts/Task/detail')) return decoder.parse(taskLayout('detail'));
      if (path.startsWith(`/api/records/Task/${task.id}?`)) return decoder.parse(task);
      if (path === `/api/records/Task/${task.id}/authors`)
        return decoder.parse({ createdBy: null, updatedBy: null });
    }
    if (path.startsWith('/api/metadata/objects/'))
      return decoder.parse({ ...object(), key: path.split('/').at(-1) });
    if (path.startsWith('/api/records/') && path.endsWith('/query'))
      return decoder.parse({ items: [], total: 0, policyRevision: 1 });
    if (path === '/api/task-planning/resources')
      return decoder.parse({ sections: [], targets: [], modelRevisions: {} });
    throw new Error(`Unexpected navigation fixture request: ${path}`);
  },
};
const routeKeys = Object.keys(routeNames) as (keyof typeof routeNames)[];
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    {
      path: '/',
      component: AppShell,
      children: routeKeys.map((key) => ({
        name: routeNames[key],
        path: routePaths[key],
        meta: { admin: ['entityManager', 'workflows', 'roles'].includes(key) },
        component:
          key === 'trash'
            ? () => import('@core/records/views/TrashPage.vue')
            : taskWorkspace && key === 'tasks'
              ? () => import('@platform/tasks/TaskWorkspaceRoute.vue')
              : {
                  render: () =>
                    h('section', { class: 'page' }, [
                      h(PageHeader, {
                        title:
                          key === 'settings' ? 'Настройки' : key === 'tasks' ? 'Задачи' : 'CRM',
                      }),
                    ]),
                },
      })),
    },
  ],
});
await router.push('/');
const app = createApp({
  render: () => h(UApp, null, { default: () => [h(RouterView), h(PageMessageHost)] }),
});
runtime.install(app);
app.provide(resourcesPort, new ResourcesApi(http));
app.provide(preferencesPort, new PreferencesApi(http));
app.provide(presentationsPort, new PresentationsApi(http));
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(resourcePlanningPort, new ResourcePlanningApi(http));
app.provide(userNotificationsPort, new UserNotificationsApi(http));
app.provide(menuPort, [
  {
    to: namedRoute(routeNames.entityManager),
    labelKey: 'objects',
    icon: 'settings',
    admin: true,
  },
  { to: namedRoute(routeNames.workflows), labelKey: 'workflows', icon: 'route', admin: true },
  { to: namedRoute(routeNames.roles), labelKey: 'roles', icon: 'shield', admin: true },
]);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(router);
app.use(ui);
app.mount('#shell-modes');
