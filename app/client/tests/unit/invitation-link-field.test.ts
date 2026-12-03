// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import InvitationLinkField from '@platform/identity/views/InvitationLinkField.vue';
import {
  useUserInvitation,
  type UserInvitation,
} from '@platform/identity/application/use-user-invitation';
import type { InvitationInfo } from '@platform/identity/application/identity-api';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import { identityPort } from '@platform/identity/ports';
import type { RecordEnvelope } from '@core/records/contracts';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue', 'readonly', 'placeholder'],
    template: '<input :value="modelValue" :readonly="readonly" :placeholder="placeholder" />',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({ default: { template: '<button />' } }));
const record: RecordEnvelope = {
  objectKey: 'User',
  id: 'user',
  version: 3,
  values: {},
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
};
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
async function setup(status: 'active' | 'expired' | 'used' | 'activated') {
  const url = 'http://127.0.0.1:3200/invite#token=test-only';
  const renewInvitation = vi
    .fn()
    .mockResolvedValue({ url, expiresAt: '2026-10-05T12:00:00Z', user: record });
  const request = vi.fn(async (_id: string, _signal?: AbortSignal): Promise<InvitationInfo> =>
    status === 'active' ? { status, url, expiresAt: '2026-10-05T12:00:00Z' } : { status },
  );
  let invitation: UserInvitation | undefined;
  const host = mount(
    defineComponent({
      setup() {
        const owner = useUserInvitation(() => record);
        invitation = owner;
        return () => h(InvitationLinkField, { invitation: owner });
      },
    }),
    {
      global: {
        provide: {
          [identityPort as symbol]: {
            identity: { invitation: request, renewInvitation },
          },
        },
      },
    },
  );
  cleanups.push(() => host.unmount());
  await flushPromises();
  const wrapper = host.getComponent(InvitationLinkField);
  return { wrapper, host, invitation: invitation!, request, url, renewInvitation };
}
it('masks an active link while the visible copy control receives the actual URL', async () => {
  const { wrapper, url } = await setup('active');
  expect(wrapper.get<HTMLInputElement>('input').element.readOnly).toBe(true);
  expect(wrapper.get<HTMLInputElement>('input').element.value).toBe('••••••••••••••••');
  expect(wrapper.getComponent(CopyValueButton).props('value')).toBe(url);
  expect(wrapper.getComponent(CopyValueButton).props('alwaysVisible')).toBe(true);
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  await wrapper.get('[data-copy-visible]').trigger('click');
  expect(write).toHaveBeenCalledWith(url);
  write.mockRestore();
  expect(wrapper.findAll('input')).toHaveLength(1);
  expect(wrapper.findAll('button')).toHaveLength(2);
});
it('renews an expired link using the actual user version and masks the new link', async () => {
  const { wrapper, invitation, url, renewInvitation } = await setup('expired');
  expect(wrapper.get<HTMLInputElement>('input').element.value).toBe('');
  expect(wrapper.findComponent(CopyValueButton).exists()).toBe(false);
  await wrapper.get('button[aria-label="Обновить приглашение"]').trigger('click');
  await flushPromises();
  expect(renewInvitation).toHaveBeenCalledWith('user', 3);
  expect(wrapper.get<HTMLInputElement>('input').element.value).toBe('••••••••••••••••');
  expect(wrapper.getComponent(CopyValueButton).props('value')).toBe(url);
  expect(invitation.state.value).toEqual({
    status: 'active',
    url,
    expiresAt: '2026-10-05T12:00:00Z',
  });
});
it.each(['used', 'activated'] as const)(
  'does not show or renew a %s invitation',
  async (status) => {
    const { wrapper, renewInvitation } = await setup(status);
    expect(wrapper.get<HTMLInputElement>('input').element.value).toBe('');
    expect(wrapper.findComponent(CopyValueButton).exists()).toBe(false);
    expect(
      wrapper.get('button[aria-label="Обновить приглашение"]').attributes('disabled'),
    ).toBeDefined();
    expect(renewInvitation).not.toHaveBeenCalled();
  },
);

it('clears the ephemeral link and aborts its request when its card owner is disposed', async () => {
  const { host, invitation, request, url } = await setup('active');
  expect(invitation.state.value).toMatchObject({ status: 'active', url });
  const signal = request.mock.calls[0]![1]!;
  expect(signal.aborted).toBe(false);
  host.unmount();
  expect(signal.aborted).toBe(true);
  expect(invitation.state.value).toBeUndefined();
});
