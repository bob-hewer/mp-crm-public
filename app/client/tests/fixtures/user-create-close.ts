import '../../src/styles/main.css';
import { createApp, defineComponent, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';
import { metadataPort, recordCreationViewPort } from '@core/runtime/ports';
import { MetadataApi } from '@core/metadata/metadata-api';
import { HttpClient } from '@core/http/http-client';
import { RequestEpoch } from '@core/http/request-epoch';
import type { IHttpClient } from '@core/http/i-http-client';
import RelationInput from '@core/relations/views/RelationInput.vue';
import PageMessageHost from '@core/ui/PageMessageHost.vue';
import RecordCreate from '@core/records/views/RecordCreate.vue';
import { userCreation } from '@platform/identity/application/user-creation';
import { identityPort } from '@platform/identity/ports';
import { IdentityApi } from '@platform/identity/application/identity-api';
import { AccessApi } from '@platform/identity/application/access-api';
import CreateUserDialog from '@platform/identity/views/CreateUserDialog.vue';

const owner = field('owner', 'relation');
const metadata = object([owner]);
const relation = {
  sourceObject: metadata.key,
  key: 'owner',
  field: 'owner',
  kind: 'many_to_one',
  direction: 'forward' as const,
  relatedObjects: ['User'],
  cardinality: 'one' as const,
};
metadata.relations = [relation];
const invitationHttp = new HttpClient(fetch.bind(globalThis), new RequestEpoch(), {
  csrfToken: () => 'fixture-csrf-token',
  expired: () => {},
});
// Only metadata is synthetic here. Playwright intercepts the invitation command.
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path.includes('/metadata/objects/'))
      return decoder.parse({
        ...object([
          field('email', 'short_text', { editability: 'read_only' }),
          field('displayName'),
        ]),
        key: 'User',
        titleField: 'displayName',
      });
    if (path === '/api/iam/invitations') return invitationHttp.request(path, decoder, options);
    throw new Error(`Unexpected fixture request: ${path}`);
  },
};
const runtime = createRuntime();
const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: '/', component: { template: '<div />' } }],
});
const app = createApp(
  defineComponent({
    setup() {
      const draft = ref('Контакт: несохранённый черновик');
      const invitationOpen = ref(new URLSearchParams(location.search).has('invitation'));
      return () =>
        h(
          UApp,
          {},
          {
            default: () =>
              h('main', { class: 'max-w-xl p-8 mx-auto' }, [
                h('h1', { class: 'text-xl mb-4' }, 'Проверка закрытия вложенной формы'),
                h('input', {
                  'aria-label': 'Черновик контакта',
                  class: 'border p-2 w-full mb-4',
                  value: draft.value,
                  onInput: (event: Event) => {
                    draft.value = (event.target as HTMLInputElement).value;
                  },
                }),
                h(PageMessageHost),
                h(RelationInput, { metadata, relation, field: owner, modelValue: null }),
                h(CreateUserDialog, {
                  open: invitationOpen.value,
                  'onUpdate:open': (value: boolean) => {
                    invitationOpen.value = value;
                  },
                }),
              ]),
          },
        );
    },
  }),
);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(router);
runtime.install(app);
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordCreationViewPort, {
  resolve: () => RecordCreate,
  command: (metadata) => userCreation(metadata, new IdentityApi(http)),
});
app.provide(identityPort, { identity: new IdentityApi(http), access: new AccessApi(http) });
app.use(ui);
app.mount('#user-create-close');
