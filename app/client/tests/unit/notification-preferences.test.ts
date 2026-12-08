// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import NotificationPreferences from '@core/ui/NotificationPreferences.vue';
import { defaultNotificationSettings } from '@core/preferences/notification-preferences';
import { userNotificationsPort } from '@core/ui/user-notifications-api';

const patch = vi.hoisted(() => vi.fn());
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({ values: { value: {} }, writer: { patch } }),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function device(permission: NotificationPermission) {
  const subscription = { endpoint: 'https://example.test/browser', unsubscribe: vi.fn() };
  const getSubscription = vi.fn().mockResolvedValue(null);
  const registration = {
    pushManager: { getSubscription, subscribe: vi.fn().mockResolvedValue(subscription) },
  };
  const register = vi.fn();
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { requestPermission: vi.fn().mockResolvedValue(permission) });
  vi.stubGlobal('navigator', {
    serviceWorker: {
      register,
      getRegistration: async () => registration,
      ready: Promise.resolve(registration),
    },
  });
  const api = {
    pushConfig: vi.fn().mockResolvedValue({ publicKey: 'public-key' }),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    subscriptionStatus: vi.fn(),
  };
  const wrapper = mount(NotificationPreferences, {
    global: {
      provide: { [userNotificationsPort as symbol]: api },
      stubs: { UButton: { template: '<button><slot /></button>' } },
    },
  });
  return { wrapper, api, register, registration, subscription };
}

it('subscribes this device before enabling the first push category', async () => {
  const { wrapper, api, register, registration, subscription } = device('granted');
  await wrapper
    .get('[role="checkbox"][aria-label="Напоминания — системные push"]')
    .trigger('click');
  await flushPromises();
  expect(register).toHaveBeenCalledWith('/notification-sw.js');
  expect(registration.pushManager.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: 'public-key',
  });
  expect(api.subscribe).toHaveBeenCalledWith(subscription);
  expect(patch).toHaveBeenCalledWith({
    notifications: {
      ...defaultNotificationSettings,
      categories: {
        ...defaultNotificationSettings.categories,
        reminders: { popup: true, push: true },
      },
    },
  });
  registration.pushManager.getSubscription.mockResolvedValue(subscription);
  await wrapper
    .findAll('button')
    .find((button) => button.text().includes('push'))!
    .trigger('click');
  await flushPromises();
  expect(api.unsubscribe).toHaveBeenCalledWith(subscription.endpoint);
  expect(subscription.unsubscribe).toHaveBeenCalledOnce();
  wrapper.unmount();
});

it('shows rejected permission without enabling the category', async () => {
  const { wrapper, api } = device('denied');
  const input = wrapper.get('[role="checkbox"][aria-label="Напоминания — системные push"]');
  await input.trigger('click');
  await flushPromises();
  expect(input.attributes('aria-checked')).toBe('false');
  expect(wrapper.get('[role="alert"]').text()).toContain('Разрешите уведомления');
  expect(api.subscribe).not.toHaveBeenCalled();
  expect(patch).not.toHaveBeenCalled();
  wrapper.unmount();
});
