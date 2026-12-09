import '../../src/styles/main.css';
import { createApp, h } from 'vue';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { z } from 'zod';
import { createRuntime } from '../../src/bootstrap/runtime';
import { authRoutes } from '@platform/auth/routes';
import { AuthApi } from '@core/auth/auth-api';
import { SessionCoordinator } from '@core/auth/session-coordinator';
import { RequestEpoch } from '@core/http/request-epoch';
import { sessionPort } from '@core/runtime/ports';
import type { IHttpClient } from '@core/http/i-http-client';
import { ApiError } from '@core/http/errors';
import { useLabels } from '@core/i18n/use-labels';
import { provideUiText } from '@core/i18n/ui-text';
import { keys } from '@core/query/keys';
import AppVersion from '@core/ui/AppVersion.vue';
import { initialAppearance } from '@core/preferences/contracts';
import { field, object } from '../unit/fixtures';

// No account or HTTP mutation: real views with bounded, in-memory command responses.
const source = {
  ...object([
    field('username'),
    field('displayName'),
    field('description'),
    field('email', 'short_text', { editability: 'read_only', writable: false }),
  ]),
  key: 'User',
  titleField: 'displayName',
};
const parameters = new URLSearchParams(location.search);
const scenario = parameters.get('page');
let setupPending = scenario === 'setup' || scenario === 'setup-race';
const setupClaim = z.strictObject({
  email: z.literal('setup@example.com'),
  displayName: z.literal('First administrator'),
  password: z.literal('a disposable setup password'),
});
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path === '/api/version') return decoder.parse({ latest: '1.2.0', behind: 3 });
    if (path === '/api/auth/setup') {
      if (options?.method !== 'POST') return decoder.parse({ pending: setupPending });
      if (!setupClaim.safeParse(options.body).success) {
        throw new ApiError(422, 'VALIDATION_FAILED', 'Invalid fixture email', undefined, {
          validationMessages: [
            { field: 'email', key: 'apiValidationAccountEmail', values: [], row: null },
          ],
        });
      }
      const alreadyClaimed = !setupPending || scenario === 'setup-race';
      setupPending = false;
      if (alreadyClaimed) throw new ApiError(409, 'CONFLICT', 'Initial setup already closed');
      return decoder.parse(undefined);
    }
    if (path.endsWith('/session')) return decoder.parse({ authenticated: false });
    if (path.endsWith('/accept')) return decoder.parse(undefined);
    if (path.endsWith('/login')) throw new Error('Проверка формы: учетная запись не создается');
    if (!path.endsWith('/preview')) throw new Error(`Unexpected fixture request: ${path}`);
    const metadata = path.includes('password-resets')
      ? {
          ...source,
          titleField: 'username',
          fields: source.fields.filter((field) => field.key === 'username'),
        }
      : source;
    return decoder.parse({
      metadata,
      user: {
        objectKey: 'User',
        id: '00000000-0000-4000-8000-000000000011',
        version: 1,
        values: {
          username: 'Invited.User',
          displayName: 'Иван Петров',
          description: 'Предзаполненные данные',
          email: 'invited@example.com',
        },
        createdAt: '',
        updatedAt: '',
        createdBy: null,
        updatedBy: null,
        deletedAt: null,
      },
      expiresAt: '2026-10-05T10:00:00Z',
    });
  },
};
const runtime = createRuntime();
const language = parameters.get('language') === 'en' ? 'en' : 'ru';
runtime.cache.setQueryData(keys.preferences, {
  version: 1,
  values: { ...initialAppearance, language },
});
const api = new AuthApi(http);
const coordinator = new SessionCoordinator(api, runtime.cache, new RequestEpoch());
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    ...authRoutes(),
    { path: '/version-fixture', component: AppVersion },
    { path: '/', component: { template: '<p>Проверка завершена</p>' } },
  ],
});
await router.push(
  scenario === 'version'
    ? '/version-fixture'
    : scenario === 'reset'
      ? '/reset-password#token=fixture-only'
      : scenario === 'setup-closed'
        ? '/setup'
        : ['login', 'setup', 'setup-race'].includes(scenario ?? '')
          ? '/login'
          : '/invite#token=fixture-only',
);
const app = createApp({
  setup() {
    const labels = useLabels();
    provideUiText(labels.t, () => labels.locale.value);
    return () => h(UApp, null, { default: () => h(RouterView) });
  },
});
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.provide(sessionPort, { api, coordinator });
app.use(router);
app.use(ui);
app.mount('#auth-forms');
