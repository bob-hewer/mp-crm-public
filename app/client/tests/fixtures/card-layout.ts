import '../../src/styles/main.css';
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createRouter, createMemoryHistory } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import { addCollection } from '@iconify/vue';
import tabler from '@iconify-json/tabler/icons.json';
import { MetadataApi } from '@core/metadata/metadata-api';
import { sessionKey } from '@core/auth/contracts';
import { CollaborationApi, collaborationPort } from '@core/collaboration/api';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { ResourcesApi } from '@core/resources/resources-api';
import { PhoneDefaultsApi, phoneDefaultsPort } from '@core/fields/phone-defaults';
import { initialAppearance } from '@core/preferences/contracts';
import { preferencesPort, resourcesPort } from '@core/runtime/ports';
import { UserNotificationsApi, userNotificationsPort } from '@core/ui/user-notifications-api';
import { RecordsApi } from '@core/records/records-api';
import { RelationsApi } from '@core/relations/relations-api';
import { recordActionsPort } from '@core/records/action-port';
import { metadataPort, recordsPort, relationsPort, layoutEditorPort } from '@core/runtime/ports';
import { configurationPort } from '@platform/configuration/ports';
import { ConfigurationApi } from '@platform/configuration/application/configuration-api';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import { LayoutDraftPreview } from '@platform/configuration/application/layout-draft-preview';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import type { IHttpClient } from '@core/http/i-http-client';
import { createRuntime } from '../../src/bootstrap/runtime';
import CardLayoutFixture from './CardLayoutFixture.vue';
import { applyFixtureResources } from './configuration-resources';
import { owner, target, record, bundle, relatedRows as allRelatedRows } from './card-layout-data';

const relatedRows = new URLSearchParams(location.search).has('oneRelation')
  ? allRelatedRows.slice(0, 1)
  : allRelatedRows;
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
    values: {
      isSystemAdministrator: !new URLSearchParams(location.search).has('viewer'),
      displayName: 'Тест',
    },
  },
});
addCollection(tabler);
let published = structuredClone(bundle);
if (new URLSearchParams(location.search).has('projectedEmail')) {
  owner.fields.push({ ...target.fields.find((item) => item.key === 'email')! });
  record.values.email = 'order@example.com';
  const layout = published.layouts.find((item) => item.entity === owner.key)!;
  for (const main of [layout.main, layout.fullLayout?.main]) {
    const row = main?.children?.[0];
    if (main && row)
      main.children = ['email', 'service.email'].map((key, index) => ({
        ...row,
        id: key.replace('.', '-'),
        field: key,
        y: index * 0.5,
        height: 0.5,
      }));
  }
}
let revision = 1;
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path === '/api/configuration/phone-defaults')
      return decoder.parse({
        revision: 1,
        defaultCountry: 'US',
        displayFormat: 'international',
        detectedCountry: 'US',
        timeZone: 'UTC',
      });
    if (path === '/api/ui/preferences')
      return decoder.parse({ version: 1, values: initialAppearance });
    if (path.startsWith('/api/notifications/favorites/')) return decoder.parse({ enabled: false });
    if (path.startsWith('/api/collaboration/') && path.endsWith('/attachments/count'))
      return decoder.parse({ total: 0 });
    if (path.startsWith('/api/collaboration/') && path.endsWith('/comments'))
      return decoder.parse({ items: [], authors: [], nextCursor: null });
    if (path.startsWith('/api/records/Order/') && path.includes('creation-title-number'))
      return decoder.parse({ number: 1 });
    if (path.startsWith(`/api/records/Order/${record.id}?`)) return decoder.parse(record);
    if (path.startsWith('/api/layouts/Order/'))
      return decoder.parse(
        published.layouts.find((layout) => layout.entity === 'Order' && layout.kind === 'detail'),
      );
    if (path === '/api/admin/configuration/export')
      return decoder.parse({ revision: String(revision), bundle: published });
    if (path === '/api/admin/configuration/editor')
      return decoder.parse({
        formatVersion: 1,
        envelopeFields: {},
        fieldSettingsPolicy: {},
        types: [],
        derivedTypes: [],
        relationKinds: [],
        editability: [],
        layouts: [],
        publication: {},
      });
    if (path === '/api/admin/configuration/resources') {
      published = applyFixtureResources(
        { revision: String(revision), bundle: published },
        options?.body,
      );
      revision++;
      return decoder.parse({
        revision: String(revision),
        sourceDigest: 'fixture',
        changed: true,
        applied: true,
        bundle: published,
      });
    }
    if (path === '/api/admin/configuration/plan')
      return decoder.parse({
        baseRevision: String(revision),
        sourceDigest: 'fixture',
        plan: {},
        applied: false,
      });
    if (path === '/api/admin/configuration/publish') {
      const body = options?.body as { bundle: ConfigurationBundle; expectedRevision: string };
      if (body.expectedRevision !== String(revision)) throw new Error('Revision conflict');
      published = structuredClone(body.bundle);
      revision++;
      return decoder.parse({
        revision: String(revision),
        sourceDigest: 'fixture',
        changed: true,
        applied: true,
        bundle: published,
      });
    }
    if (path === '/api/metadata/objects')
      return decoder.parse({ objects: [owner, target], administrator: true, policyRevision: 1 });
    if (path.startsWith('/api/metadata/objects/')) {
      const key = path.split('/').at(-1);
      const source = key === 'Order' ? owner : target;
      return decoder.parse({
        ...source,
        detailLayout: published.layouts.find(
          (item) => item.entity === source.key && item.kind === 'detail',
        ),
      });
    }
    if (path === '/api/relations/Order/service/previews')
      return decoder.parse({
        [record.id]: { items: [relatedRows[0]], total: 1, policyRevision: 1 },
      });
    if (path === '/api/relations/Order/services/query') {
      const body = options?.body as { query: { limit?: number } };
      return decoder.parse({
        items: relatedRows.slice(0, body.query.limit ?? 50),
        total: relatedRows.length,
        policyRevision: 1,
      });
    }
    if (path === '/api/field-values/snapshot')
      return decoder.parse({
        ...(options?.body as object),
        atVersion: record.version,
        value: relatedRows.map((item) => item.id),
      });
    if (path === '/api/relations/Order/services/candidates')
      return decoder.parse({
        items: [
          {
            ...relatedRows[0],
            id: '00000000-0000-4000-8000-000000000020',
            values: { name: 'Свободная услуга' },
          },
        ],
        total: 1,
        policyRevision: 1,
      });
    if (path.endsWith('/preview'))
      return decoder.parse({ values: record.values, pendingCalculations: [] });
    if (path.endsWith('/actions')) return decoder.parse({ actions: [] });
    if (path.startsWith('/api/ui/translations/'))
      return decoder.parse({ locale: 'ru', common: {}, entities: {} });
    throw new Error(`Unexpected card layout fixture request: ${path}`);
  },
};
const state = new ConfigurationDraftState();
state.synchronize('1', published);
runtime.cache.setQueryData(['configuration', 'export'], { revision: '1', bundle: published });
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', component: CardLayoutFixture },
    { path: '/objects/:objectKey', name: 'records', component: CardLayoutFixture },
  ],
});
await router.push('/');
const app = createApp(CardLayoutFixture);
runtime.install(app);
const preview = new LayoutDraftPreview(state);
app.provide(layoutEditorPort, {
  editing: () => state.layoutEditing.value,
  actions: { render: () => null },
  hasChanges: () => Boolean(state.session.value?.dirty),
  busy: () => state.busy.value,
  kanban: (columns, metadata) => preview.kanban(columns, metadata),
  table: (source, keys, size) => preview.table(source, keys, size),
  miniTable: (metadata, widget, variant, value) =>
    preview.miniTable(metadata, widget, variant, value),
  metadata: (source) => preview.metadata(source),
  layout: (source, metadata, template) => preview.layout(source, metadata, template),
});
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(collaborationPort, new CollaborationApi(http));
app.provide(preferencesPort, new PreferencesApi(http));
app.provide(resourcesPort, new ResourcesApi(http));
app.provide(phoneDefaultsPort, new PhoneDefaultsApi(http));
app.provide(userNotificationsPort, new UserNotificationsApi(http));
app.provide(relationsPort, new RelationsApi(http));
app.provide(recordActionsPort, {
  async list() {
    return { items: [] };
  },
  async invoke() {
    throw new Error('Not used');
  },
});
app.provide(configurationPort, {
  api: new ConfigurationApi(http),
  draft: state,
  access: {
    async roles() {
      return [];
    },
    async policy() {
      throw new Error('Not used');
    },
    async savePolicy() {
      throw new Error('Not used');
    },
  },
});
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(router);
app.use(ui);
app.mount('#card-layout');
