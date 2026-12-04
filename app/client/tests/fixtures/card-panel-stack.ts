import '../../src/styles/main.css';
import { createApp, h } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import AppShell from '@core/shell/AppShell.vue';
import CardPanelStackFixture from './CardPanelStackFixture.vue';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { preferencesSchema } from '@core/preferences/contracts';
import { routeNames, routePaths, namedRoute } from '@core/routing/routes';
import {
  menuPort,
  metadataPort,
  recordsPort,
  resourcesPort,
  preferencesPort,
} from '@core/runtime/ports';
import { sessionKey } from '@core/auth/contracts';
import { ResourcesApi } from '@core/resources/resources-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RecordsApi } from '@core/records/records-api';
import { ResourcePlanningApi, resourcePlanningPort } from '@core/resources/resource-planning';
import { CollaborationApi, collaborationPort } from '@core/collaboration/api';
import { UserNotificationsApi, userNotificationsPort } from '@core/ui/user-notifications-api';
import { initialAppearance } from '@core/preferences/contracts';
import type { IHttpClient } from '@core/http/i-http-client';
import { createRuntime } from '../../src/bootstrap/runtime';
import { object } from '../unit/fixtures';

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
runtime.cache.setQueryData(['preferences'], { version: 1, values: initialAppearance });
let preferences = { version: 1, values: initialAppearance };
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path === '/api/ui/preferences') {
      if (options?.method === 'PUT') {
        const body = options.body as { expectedVersion: number; values: unknown };
        preferences = preferencesSchema.parse({
          version: body.expectedVersion + 1,
          values: body.values,
        });
      }
      return decoder.parse(preferences);
    }
    if (path.startsWith('/api/ui/translations/'))
      return decoder.parse({ locale: 'ru', common: {}, entities: {} });
    if (path === '/api/ui/navigation')
      return decoder.parse({ entries: [], administration: true, policyRevision: 1 });
    if (path === '/api/collaboration/Contact/root/comments')
      return decoder.parse({ items: [], authors: [], nextCursor: null });
    if (path.startsWith('/api/notifications'))
      return decoder.parse({ items: [], unreadCount: 0, nextOffset: null });
    if (path.startsWith('/api/metadata/objects/'))
      return decoder.parse({
        ...object(),
        key: path.split('/').at(-1),
        ui: { ...object().ui, recordOpening: { relation: { view: 'standard_drawer' } } },
      });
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
        component: CardPanelStackFixture,
      })),
    },
  ],
});
await router.push('/');
const app = createApp({ render: () => h(UApp, null, { default: () => h(RouterView) }) });
runtime.install(app);
app.provide(collaborationPort, new CollaborationApi(http));
app.provide(preferencesPort, new PreferencesApi(http));
app.provide(resourcesPort, new ResourcesApi(http));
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
app.mount('#card-panel-stack');
