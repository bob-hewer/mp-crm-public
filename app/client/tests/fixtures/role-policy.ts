import '../../src/styles/main.css';
import { createApp, h } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { identityPort } from '@platform/identity/ports';
import { AccessApi } from '@platform/identity/application/access-api';
import { IdentityApi } from '@platform/identity/application/identity-api';
import RolePolicyEditor from '@platform/identity/views/RolePolicyEditor.vue';
import type { IHttpClient } from '@core/http/i-http-client';
const http: IHttpClient = {
  async request(path, decoder) {
    if (path.endsWith('/catalogue'))
      return decoder.parse({
        capabilities: [
          { key: 'settings', label: 'Настройки CRM', actions: ['read', 'update'] },
          { key: 'audit', label: 'Аудит', actions: ['read'] },
          { key: 'apiKeys', label: 'Выпуск API-ключей', actions: [] },
        ],
        objects: [
          {
            key: 'Task',
            persistence: 'physical',
            ownerField: 'owner',
            groupField: 'group',
            fields: [{ key: 'name' }],
          },
        ],
      });
    if (path.endsWith('/permissions'))
      return decoder.parse({
        policyRevision: 1,
        permissions: [
          { objectKey: '$admin.settings', fieldKey: null, action: 'read', scope: 'all' },
          ...['denied', 'own', 'group', 'all'].map((scope, index) => ({
            objectKey: 'Task',
            fieldKey: null,
            action: ['read', 'create', 'update', 'delete'][index],
            scope,
          })),
        ],
      });
    throw new Error(`Unexpected fixture request: ${path}`);
  },
};
const runtime = createRuntime();
const app = createApp({
  render: () =>
    h(UApp, null, {
      default: () =>
        h('main', { style: 'padding:24px' }, [
          h(RolePolicyEditor, { roleId: '00000000-0000-4000-8000-000000000001' }),
        ]),
    }),
});
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.provide(identityPort, { identity: new IdentityApi(http), access: new AccessApi(http) });
app.use(ui);
app.mount('#role-policy');
