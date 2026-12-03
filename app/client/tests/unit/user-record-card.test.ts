// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import UserRecordCard from '@platform/identity/views/UserRecordCard.vue';
import UserAccessControls from '@platform/identity/views/UserAccessControls.vue';
import PasswordDialog from '@platform/identity/views/PasswordDialog.vue';
import type { InvitationInfo } from '@platform/identity/application/identity-api';
import { identityPort } from '@platform/identity/ports';
import { fieldsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';
const accessAllowed = ref(true);
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({
    user: ref({ id: 'self' }),
    administrativeAccess: () => accessAllowed.value,
  }),
}));
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ busy: ref(false), undoChanges: new Map() }),
}));
vi.mock('@core/forms/use-unsaved-changes', () => ({
  useUnsavedChanges: () => ({
    requestLeave: async () => true,
    open: ref(false),
    saving: ref(false),
  }),
}));
vi.mock('@platform/identity/application/use-identity-invalidation', () => ({
  useIdentityInvalidation: () => async () => {},
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_object: string, key: string) => key }),
}));
vi.mock('@core/forms/RecordDraftScope.vue', () => ({
  default: { template: '<div><slot /></div>' },
}));
vi.mock('@core/records/views/RecordField.vue', () => ({
  default: { props: ['field'], template: '<span :data-field="field.key">{{ field.key }}</span>' },
}));
vi.mock('@platform/identity/views/UserStatusField.vue', () => ({
  default: { template: '<span>Status</span>' },
}));
vi.mock('@platform/identity/views/UserContactField.vue', () => ({
  default: { template: '<div />' },
}));
vi.mock('@platform/identity/views/BindingsEditor.vue', () => ({
  default: { template: '<div />' },
}));
vi.mock('@platform/identity/views/PasswordDialog.vue', () => ({
  default: { props: ['open'], template: '<div v-if="open" data-reset />' },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue', 'placeholder'],
    template: '<input :value="modelValue" :placeholder="placeholder" />',
  },
}));
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  accessAllowed.value = true;
});
function setup(
  administration = false,
  lookup: (id: string, signal?: AbortSignal) => Promise<InvitationInfo> = async () => ({
    status: 'activated',
  }),
) {
  const invitation = vi.fn(lookup);
  const metadata = {
    ...object([
      field('displayName'),
      field('username'),
      field('email'),
      field('credentialVersion', 'integer', { required: true }),
    ]),
    key: 'User',
    titleField: 'displayName',
  };
  const record = {
    id: 'self',
    objectKey: 'User',
    version: 1,
    values: {
      displayName: 'Name',
      username: 'testuser',
      email: 'test@example.com',
      credentialVersion: 1,
    },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  const wrapper = mount(UserRecordCard, {
    attachTo: document.body,
    props: { metadata, record, managed: administration, administration },
    global: {
      provide: {
        [identityPort as symbol]: { identity: { invitation } },
        [fieldsPort as symbol]: {},
      },
      stubs: {
        WidgetSurface: { template: '<div><slot :expanded="false" /></div>' },
        UnsavedChangesDialog: true,
      },
    },
  });
  cleanups.push(() => wrapper.unmount());
  return { wrapper, invitation };
}
it('opens the current profile and does not restore required internal fields through layout reconciliation', async () => {
  const { wrapper, invitation } = setup();
  await flushPromises();
  expect(wrapper.get('[data-field="username"]').isVisible()).toBe(true);
  expect(wrapper.get('[data-field="email"]').isVisible()).toBe(true);
  expect(wrapper.find('[data-field="credentialVersion"]').exists()).toBe(false);
  expect(wrapper.findComponent(UserAccessControls).exists()).toBe(false);
  expect(wrapper.find('button[aria-label="Закрыть карточку"]').exists()).toBe(false);
  expect(invitation).not.toHaveBeenCalled();
});
it('enables activated-account recovery before opening Access and reuses that invitation state in the section', async () => {
  const { wrapper, invitation } = setup(true);
  await flushPromises();
  const reset = wrapper.get(
    '.record-workspace-header__action-slot button[aria-label="Сбросить пароль"]',
  );
  expect(wrapper.get('[data-card-section="user-access"]').attributes('aria-expanded')).toBe(
    'false',
  );
  expect(wrapper.findComponent(UserAccessControls).exists()).toBe(false);
  expect(reset.attributes('disabled')).toBeUndefined();
  expect(invitation).toHaveBeenCalledTimes(1);
  expect(invitation).toHaveBeenCalledWith('self', expect.any(AbortSignal));
  expect(
    reset.element
      .closest('.record-workspace-header__action-slot')
      ?.nextElementSibling?.getAttribute('aria-label'),
  ).toBe('Закрыть карточку');
  await reset.trigger('click');
  expect(wrapper.getComponent(PasswordDialog).props('open')).toBe(true);
  expect(wrapper.find('[data-reset]').exists()).toBe(true);
  await wrapper.get('[data-card-section="user-access"]').trigger('click');
  await flushPromises();
  expect(wrapper.get('input[aria-label="Ссылка приглашения"]').attributes('placeholder')).toBe(
    'Учетная запись активирована',
  );
  expect(invitation).toHaveBeenCalledTimes(1);
});

it('clears recovery readiness on record and authorization changes and ignores replaced invitation requests', async () => {
  const pending: { resolve: (value: InvitationInfo) => void; signal?: AbortSignal }[] = [];
  const { wrapper, invitation } = setup(
    true,
    (_id, signal) =>
      new Promise((resolve) => {
        pending.push({ resolve, signal });
      }),
  );
  const reset = () =>
    wrapper.get('.record-workspace-header__action-slot button[aria-label="Сбросить пароль"]');
  await flushPromises();
  expect(pending).toHaveLength(1);
  pending[0]!.resolve({ status: 'activated' });
  await flushPromises();
  expect(reset().attributes('disabled')).toBeUndefined();
  await wrapper.setProps({ record: { ...wrapper.props('record'), id: 'second' } });
  expect(reset().attributes('disabled')).toBeDefined();
  expect(pending[0]!.signal?.aborted).toBe(true);
  await wrapper.setProps({ record: { ...wrapper.props('record'), id: 'third' } });
  expect(pending[1]!.signal?.aborted).toBe(true);
  pending[1]!.resolve({ status: 'activated' });
  await flushPromises();
  expect(reset().attributes('disabled')).toBeDefined();
  pending[2]!.resolve({ status: 'blocked' });
  await flushPromises();
  expect(reset().attributes('disabled')).toBeDefined();
  await wrapper.setProps({ record: { ...wrapper.props('record'), version: 2 } });
  pending[3]!.resolve({ status: 'activated' });
  await flushPromises();
  expect(reset().attributes('disabled')).toBeUndefined();
  accessAllowed.value = false;
  await flushPromises();
  expect(pending[3]!.signal?.aborted).toBe(true);
  expect(wrapper.find('button[aria-label="Сбросить пароль"]').exists()).toBe(false);
  accessAllowed.value = true;
  await flushPromises();
  expect(reset().attributes('disabled')).toBeDefined();
  expect(invitation).toHaveBeenCalledTimes(5);
  wrapper.unmount();
  expect(pending[4]!.signal?.aborted).toBe(true);
  pending[4]!.resolve({ status: 'activated' });
  await flushPromises();
});
