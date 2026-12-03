// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import BindingsEditor from '@platform/identity/views/BindingsEditor.vue';
import UserStatusField from '@platform/identity/views/UserStatusField.vue';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import { identityPort } from '@platform/identity/ports';
import type { RecordEnvelope } from '@core/records/contracts';
const mocks = vi.hoisted(() => ({
  allowed: true,
  error: vi.fn(),
  invalidate: vi.fn(async () => {}),
  success: vi.fn(),
}));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ administrativeAccess: () => mocks.allowed }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => mocks }));
vi.mock('@platform/identity/application/use-identity-invalidation', () => ({
  useIdentityInvalidation: () => mocks.invalidate,
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('en') }),
}));
vi.mock('@core/ui/OptionPillMenu.vue', () => ({
  default: {
    props: { options: Array, values: Array, disabled: Boolean, multiple: Boolean },
    emits: ['change'],
    template: '<button>{{ values.join(",") }}</button>',
  },
}));
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  mocks.allowed = true;
  vi.clearAllMocks();
});
function record(id: string, name = id): RecordEnvelope {
  return {
    id,
    objectKey: 'User',
    version: 7,
    values: { name, blockedAt: null },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
}
async function bindings(fail = false) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = Array.from({ length: 50 }, (_, index) => record(`role-${index}`));
  const list = vi
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce([record('role-50')]);
  const bind = vi.fn().mockResolvedValueOnce({ policyRevision: 11, changed: true });
  if (fail) bind.mockRejectedValueOnce(new Error('Policy conflict'));
  else bind.mockResolvedValueOnce({ policyRevision: 12, changed: true });
  const wrapper = mount(BindingsEditor, {
    props: { address: { kind: 'users', id: 'user', relation: 'roles' } },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [identityPort as symbol]: {
          access: {
            binding: async () => ({ targetIds: ['outside', 'role-50'], policyRevision: 10 }),
            bind,
          },
          identity: { list, get: async () => record('outside', 'Bound role') },
        },
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  return { wrapper, list, bind };
}
it('uses selectable tags with all pages and resolves assigned roles outside the candidate list', async () => {
  const { wrapper, list } = await bindings();
  const menu = wrapper.getComponent(OptionPillMenu);
  expect(list.mock.calls.map((call) => call[1])).toEqual([0, 50]);
  expect(menu.props('options')).toContainEqual({ key: 'outside', label: 'Bound role' });
  expect(menu.props('multiple')).toBe(true);
  expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false);
  expect(wrapper.text()).not.toContain('policyRevision');
});
it('clears multiple memberships sequentially using the policy revision returned by each command', async () => {
  const { wrapper, bind } = await bindings();
  wrapper.getComponent(OptionPillMenu).vm.$emit('change', []);
  wrapper.getComponent(OptionPillMenu).vm.$emit('change', ['role-1']);
  await flushPromises();
  expect(bind.mock.calls.map((call) => call.slice(1))).toEqual([
    ['outside', 10, false],
    ['role-50', 11, false],
  ]);
  expect(mocks.invalidate).toHaveBeenCalledTimes(1);
});
it('refreshes actual permissions after a partially completed change rather than displaying false success', async () => {
  const { wrapper, bind } = await bindings(true);
  wrapper.getComponent(OptionPillMenu).vm.$emit('change', []);
  await flushPromises();
  expect(bind).toHaveBeenCalledTimes(2);
  expect(mocks.error).toHaveBeenCalledWith(expect.objectContaining({ message: 'Policy conflict' }));
  expect(mocks.invalidate).toHaveBeenCalledTimes(1);
});
it('maps the status pill to the versioned IAM command and preserves errors', async () => {
  const setBlocked = vi
    .fn()
    .mockResolvedValueOnce({
      ...record('user'),
      version: 8,
      values: { blockedAt: '2026-10-04T12:00:00Z' },
    })
    .mockRejectedValueOnce(new Error('Last administrator'));
  const wrapper = mount(UserStatusField, {
    props: { record: record('user'), editable: true },
    global: { provide: { [identityPort as symbol]: { identity: { setBlocked } } } },
  });
  cleanups.push(() => wrapper.unmount());
  wrapper.getComponent(OptionPillMenu).vm.$emit('change', ['blocked']);
  await flushPromises();
  expect(setBlocked).toHaveBeenCalledWith('user', 7, true);
  const saved = wrapper.emitted('saved')![0]![0] as RecordEnvelope;
  await wrapper.setProps({ record: saved });
  expect(wrapper.getComponent(OptionPillMenu).props('values')).toEqual(['blocked']);
  wrapper.getComponent(OptionPillMenu).vm.$emit('change', ['active']);
  await flushPromises();
  expect(wrapper.emitted('saved')).toHaveLength(1);
  expect(mocks.error).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'Last administrator' }),
  );
  await wrapper.setProps({ editable: false });
  expect(wrapper.findComponent(OptionPillMenu).exists()).toBe(false);
});
