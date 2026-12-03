// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import IntegrationsPage from '@platform/identity/views/IntegrationsPage.vue';
import IntegrationEditor from '@platform/identity/views/IntegrationEditor.vue';
import { integrationsPort } from '@platform/identity/ports';
import type {
  Integration,
  IntegrationGrant,
} from '@platform/identity/application/integrations-api';
import { field, object } from './fixtures';
const notices = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ administrativeAccess: () => true }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('en') }),
}));
vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({
    data: ref({
      ...object([field('displayName'), field('blockedAt')]),
      key: 'User',
      titleField: 'displayName',
    }),
    error: ref(),
    refetch: vi.fn(),
  }),
}));
vi.mock('@platform/identity/views/IntegrationEditor.vue', () => ({
  default: {
    name: 'IntegrationEditor',
    props: ['integration', 'token', 'full'],
    emits: ['saved', 'cancel', 'toggle', 'rotate', 'revoke', 'mode'],
    methods: { requestLeave: async () => true },
    template: '<div data-editor><output data-token>{{ token }}</output></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="body"/><slot name="footer"/></div>',
  },
}));
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function integration(id = 'first', version = 1): Integration {
  return {
    user: {
      id,
      objectKey: 'User',
      version,
      values: { displayName: id, blockedAt: null },
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    },
    key: { prefix: 'mp_test', createdAt: '', revokedAt: null },
    roleIds: ['role'],
    groupIds: ['group'],
  };
}
async function page() {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = integration();
  const issued: IntegrationGrant = { ...integration('first', 2), token: 'test-only-one-time-key' };
  const api = {
    list: vi.fn(async () => [first, integration('second')]),
    rotate: vi.fn(async () => issued),
    revoke: vi.fn(async () => ({ ...issued, key: { ...issued.key!, revokedAt: 'now' } })),
    blocked: vi.fn(async () => ({
      ...first,
      user: { ...first.user, version: 3, values: { ...first.user.values, blockedAt: 'now' } },
    })),
  };
  const wrapper = mount(IntegrationsPage, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [integrationsPort as symbol]: api },
      stubs: {
        PageHeader: true,
        PaginationBar: true,
        OptionPill: true,
        RecordTable: {
          props: ['records'],
          emits: ['open'],
          template:
            '<div><button v-for="record in records" :key="record.id" :data-open="record.id" @click="$emit(\'open\', record.id)">{{ record.id }}</button></div>',
        },
        RecordViewToolbar: {
          emits: ['create'],
          template: '<button data-create @click="$emit(\'create\')">Create</button>',
        },
        SidePane: { template: '<aside><slot /></aside>' },
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  return { wrapper, cache, api, issued };
}
it('retains a successful create grant when list refresh fails, through reopening the same identity', async () => {
  const { wrapper, cache, issued } = await page();
  vi.spyOn(cache, 'invalidateQueries').mockRejectedValue(new Error('Refresh failed'));
  await wrapper.get('[data-create]').trigger('click');
  wrapper.getComponent(IntegrationEditor).vm.$emit('saved', issued, issued);
  await flushPromises();
  expect(wrapper.getComponent(IntegrationEditor).props('token')).toBe(issued.token);
  expect(notices.success).toHaveBeenCalledTimes(1);
  expect(notices.error).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'Refresh failed' }),
  );
  await wrapper.get('[data-open="first"]').trigger('click');
  await flushPromises();
  expect(wrapper.getComponent(IntegrationEditor).props('token')).toBe(issued.token);
  await wrapper.get('[data-open="second"]').trigger('click');
  await flushPromises();
  expect(wrapper.getComponent(IntegrationEditor).props('token')).toBeUndefined();
});
it('retains a rotated key despite refresh failure, clears it on close, and never caches its secret', async () => {
  const { wrapper, cache, api, issued } = await page();
  vi.spyOn(cache, 'invalidateQueries').mockRejectedValue(new Error('Refresh failed'));
  await wrapper.get('[data-open="first"]').trigger('click');
  wrapper.getComponent(IntegrationEditor).vm.$emit('rotate');
  await flushPromises();
  await wrapper
    .get('[role="dialog"]')
    .findAll('button')
    .find((button) => button.text() === 'confirm')!
    .trigger('click');
  await flushPromises();
  expect(api.rotate).toHaveBeenCalledWith('first');
  expect(wrapper.getComponent(IntegrationEditor).props('token')).toBe(issued.token);
  expect(wrapper.getComponent(IntegrationEditor).props('integration')).toMatchObject({
    roleIds: ['role'],
    groupIds: ['group'],
  });
  expect(JSON.stringify(cache.getQueryData(['identity', 'integrations', 0, '']))).not.toContain(
    issued.token,
  );
  wrapper.getComponent(IntegrationEditor).vm.$emit('cancel');
  await flushPromises();
  expect(wrapper.findComponent(IntegrationEditor).exists()).toBe(false);
  await wrapper.get('[data-open="first"]').trigger('click');
  await flushPromises();
  expect(wrapper.getComponent(IntegrationEditor).props('token')).toBeUndefined();
});
it('removes the current one-time secret immediately after blocking the integration', async () => {
  const { wrapper, api, issued } = await page();
  await wrapper.get('[data-open="first"]').trigger('click');
  wrapper.getComponent(IntegrationEditor).vm.$emit('saved', issued, issued);
  await flushPromises();
  wrapper.getComponent(IntegrationEditor).vm.$emit('toggle');
  await flushPromises();
  expect(api.blocked).toHaveBeenCalledWith('first', 2, true);
  expect(wrapper.getComponent(IntegrationEditor).props('token')).toBeUndefined();
});
