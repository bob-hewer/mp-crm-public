import '../../src/styles/main.css';
import { createApp, h } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import AppShell from '@core/shell/AppShell.vue';
import CardShellFixture from './CardOverlayFixture.vue';
import { RelationsApi } from '@core/relations/relations-api';
import { RecordActionsApi } from '@platform/automations/application/record-actions-api';
import { recordActionsPort } from '@core/records/action-port';
import { owner, target, relatedRows } from './card-layout-data';
import { relationsPort } from '@core/runtime/ports';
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
import { UserNotificationsApi, userNotificationsPort } from '@core/ui/user-notifications-api';
import { initialAppearance } from '@core/preferences/contracts';
import type { IHttpClient } from '@core/http/i-http-client';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';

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
const initialValues = {
  ...initialAppearance,
  interfaceMode: new URLSearchParams(location.search).has('mobile')
    ? ('mobile' as const)
    : ('desktop' as const),
};
runtime.cache.setQueryData(['preferences'], { version: 1, values: initialValues });
let preferences = preferencesSchema.parse({ version: 1, values: initialValues });
const projectedTarget = {
  ...target,
  fields: [...target.fields, field('contact', 'relation')],
  relations: [
    {
      ...owner.relations[0]!,
      sourceObject: target.key,
      key: 'contact',
      field: 'contact',
      relatedObjects: ['Contact'],
    },
  ],
};
const contact = {
  ...object([
    field('name'),
    field('phone'),
    field('privateNote', 'short_text', { api: { read: false, write: false } }),
  ]),
  key: 'Contact',
};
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
    if (path.startsWith('/api/notifications'))
      return decoder.parse({ items: [], unreadCount: 0, nextOffset: null });
    if (path.startsWith('/api/workflow-actions')) return decoder.parse({ items: [] });
    if (path === '/api/metadata/objects')
      return decoder.parse({
        objects: [projectedTarget, contact],
        policyRevision: 1,
        administrator: true,
      });
    if (path === '/api/relations/ServiceItem/contact/previews') {
      const { anchors } = options!.body as { anchors: { recordId: string }[] };
      return decoder.parse(
        Object.fromEntries(
          anchors.map(({ recordId }, index) => [
            recordId,
            {
              items: [
                {
                  ...relatedRows[0],
                  objectKey: 'Contact',
                  referenceReadable: index !== 1,
                  values: { phone: '8005550100', privateNote: 'Скрытое поле' },
                },
              ],
              total: 1,
              policyRevision: 1,
            },
          ]),
        ),
      );
    }
    if (path.startsWith('/api/metadata/objects/')) {
      const key = path.split('/').at(-1);
      const source =
        key === 'Order' ? owner : key === 'ServiceItem' ? projectedTarget : { ...object(), key };
      const full = new URLSearchParams(location.search).get('full') === '1';
      return decoder.parse({
        ...source,
        ui: {
          ...source.ui,
          recordOpening: {
            relatedView: { view: full ? 'full_drawer' : 'standard_drawer' },
            relation: { view: 'standard_drawer' },
          },
        },
      });
    }
    if (path === '/api/relations/Order/services/query') {
      const body = options?.body as {
        query: { limit?: number; search?: string; sortDirection?: string };
      };
      const rows = Array.from({ length: 45 }, (_, index) => ({
        ...relatedRows[index % relatedRows.length]!,
        id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
        values: { ...relatedRows[index % relatedRows.length]!.values, name: `Услуга ${index + 1}` },
      }));
      const filtered = rows.filter((row) => row.values.name.includes(body.query.search ?? ''));
      if (body.query.sortDirection === 'desc') filtered.reverse();
      return decoder.parse({
        items: filtered.slice(0, body.query.limit ?? 50),
        total: filtered.length,
        policyRevision: 1,
      });
    }
    if (path.startsWith('/api/layouts/'))
      return decoder.parse({
        formatVersion: 3,
        entity: 'ServiceItem',
        kind: 'list',
        fields: ['name', 'amount', 'email'],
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
        component: CardShellFixture,
      })),
    },
  ],
});
await router.push('/');
const app = createApp({ render: () => h(UApp, null, { default: () => h(RouterView) }) });
runtime.install(app);
app.provide(preferencesPort, new PreferencesApi(http));
app.provide(resourcesPort, new ResourcesApi(http));
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(relationsPort, new RelationsApi(http));
app.provide(recordActionsPort, new RecordActionsApi(http));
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
app.mount('#card-opening');
