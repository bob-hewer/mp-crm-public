// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import ApiKeyField from '@platform/identity/views/ApiKeyField.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import type { Integration } from '@platform/identity/application/integrations-api';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@core/ui/CopyValueButton.vue', () => ({
  default: { props: ['value'], template: '<button data-copy />' },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({ default: { template: '<button />' } }));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue', 'readonly'],
    template: '<input :value="modelValue" :readonly="readonly" />',
  },
}));
const integration: Integration = {
  user: {
    id: 'user',
    objectKey: 'User',
    version: 1,
    values: {},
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
it('offers the shared copy control only for the in-memory full key and keeps key actions in its field', async () => {
  const wrapper = mount(ApiKeyField, {
    props: { integration, editable: true, token: 'test-only-grant' },
  });
  expect(wrapper.get<HTMLInputElement>('input').element.readOnly).toBe(true);
  expect(wrapper.getComponent(CopyValueButton).props('value')).toBe('test-only-grant');
  await wrapper.get('[aria-label="apiKeyRotate"]').trigger('click');
  expect(wrapper.emitted('rotate')).toHaveLength(1);
  await wrapper.get('[aria-label="apiKeyRevoke"]').trigger('click');
  expect(wrapper.emitted('revoke')).toHaveLength(1);
  await wrapper.setProps({ token: undefined });
  expect(wrapper.findComponent(CopyValueButton).exists()).toBe(false);
  expect(wrapper.get<HTMLInputElement>('input').element.value).toBe('mp_test…');
  await wrapper.setProps({
    integration: {
      ...integration,
      user: { ...integration.user, values: { blockedAt: 'now' } },
      key: { ...integration.key!, revokedAt: 'now' },
    },
  });
  expect(wrapper.get('[aria-label="apiKeyRotate"]').attributes('disabled')).toBeDefined();
  expect(wrapper.find('[aria-label="apiKeyRevoke"]').exists()).toBe(false);
  wrapper.unmount();
});
