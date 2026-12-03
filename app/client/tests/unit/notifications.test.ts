// @vitest-environment happy-dom
import { defaultNotificationSettings } from '@core/preferences/notification-preferences';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { ApiError } from '@core/http/errors';
import { useNotificationHistory } from '@core/shell/ui-state';
import { useNotifications } from '@core/ui/use-notifications';
import NotificationHost from '@core/ui/NotificationHost.vue';
import NotificationCenter from '@core/ui/NotificationCenter.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { userNotificationsPort } from '@core/ui/user-notifications-api';

const mocks = vi.hoisted(() => ({
  add: vi.fn(),
  clear: vi.fn(),
  settings: { badge: true, categories: { system: { popup: true, push: false } } },
  user: undefined as { id: string } | undefined,
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({
    data: { value: {} },
    values: { value: { notifications: mocks.settings } },
  }),
}));
vi.mock('@core/auth/use-session', () => ({ useSession: () => ({ user: { value: mocks.user } }) }));
vi.mock('@nuxt/ui/composables', () => ({ useToast: () => mocks }));
vi.mock('@core/i18n/use-labels', () => {
  const labels: Record<string, string> = {
    app: 'MP CRM',
    copyDiagnostics: 'Скопировать диагностику',
    diagnosticsCopied: 'Диагностика скопирована',
    'error.W201.title': 'Некорректные данные',
    'error.W201.description': 'Проверьте заполнение полей.',
    workflowScheduleConflictTitle: 'Resolve delivery schedule',
  };
  return { useLabels: () => ({ t: (key: string) => labels[key] ?? key }) };
});
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<i />' } }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({
  default: { template: '<div><slot /><slot name="content" /></div>' },
}));

beforeEach(() => {
  sessionStorage.clear();
  setActivePinia(createPinia());
  mocks.add.mockClear();
  mocks.clear.mockClear();
  mocks.user = undefined;
  mocks.settings = structuredClone(defaultNotificationSettings);
});

const presentation = {
  humanCode: 'W302',
  title: 'Model changed',
  description: 'Refresh metadata before saving.',
  severity: 'warning' as const,
};
const uuid = '11111111-1111-4111-8111-111111111111';
const failure = () =>
  new ApiError(
    409,
    'MODEL_VERSION_CONFLICT',
    'secret server message',
    'request-123',
    { password: 'must-not-copy' },
    presentation,
  );

async function fixture(
  error: unknown = failure(),
  server: {
    recent: ReturnType<typeof vi.fn>;
    acknowledge: ReturnType<typeof vi.fn>;
    subscriptionStatus?: ReturnType<typeof vi.fn>;
  } = { recent: vi.fn().mockResolvedValue({ items: [] }), acknowledge: vi.fn() },
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/records/:objectKey/:recordId', component: { render: () => null } }],
  });
  await router.push(`/records/Example/${uuid}?token=must-not-copy`);
  let notices!: ReturnType<typeof useNotifications>;
  const retry = vi.fn();
  const Root = defineComponent({
    setup() {
      notices = useNotifications();
      return () =>
        h(NotificationHost, {}, () => [
          h(ErrorState, { error, onRetry: retry }),
          h(NotificationCenter),
        ]);
    },
  });
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = mount(Root, {
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: query }]],
      provide: { [userNotificationsPort as symbol]: server },
    },
  });
  await flushPromises();
  return { wrapper, notices, retry, router, query, history: useNotificationHistory() };
}

describe('one error notification surface', () => {
  it('preserves history and the bell count when app badges and system popups are disabled', async () => {
    mocks.settings.badge = false;
    mocks.settings.categories.system.popup = false;
    const { wrapper, router, history } = await fixture();
    expect(history.entries.length).toBe(1);
    expect(wrapper.get('button[aria-label*=notificationCenter] span').text()).toBe('1');
    expect(mocks.add).not.toHaveBeenCalled();
    wrapper.unmount();
    router.options.history.destroy();
  });
  it.each([true, false])(
    'checks current device ownership before showing one local system push (%s)',
    async (enabled) => {
      const showNotification = vi.fn();
      vi.stubGlobal('Notification', { permission: 'granted' });
      vi.stubGlobal('navigator', {
        serviceWorker: {
          getRegistration: async () => ({
            showNotification,
            pushManager: { getSubscription: async () => ({ endpoint: 'test-device' }) },
          }),
        },
      });
      try {
        mocks.user = { id: uuid };
        mocks.settings.categories.system = { popup: false, push: true };
        const subscriptionStatus = vi.fn().mockResolvedValue({ enabled });
        const { wrapper, router, notices, history } = await fixture(failure(), {
          recent: vi.fn().mockResolvedValue({ items: [] }),
          acknowledge: vi.fn(),
          subscriptionStatus,
        });
        notices.error(failure());
        await flushPromises();
        expect(subscriptionStatus).toHaveBeenCalledOnce();
        expect(subscriptionStatus).toHaveBeenCalledWith('test-device');
        expect(showNotification).toHaveBeenCalledTimes(enabled ? 1 : 0);
        if (enabled)
          expect(showNotification).toHaveBeenCalledWith(
            'MP CRM',
            expect.objectContaining({
              body: 'Модель данных изменилась',
              tag: 'mp-crm-local-' + history.entries[0]!.id,
            }),
          );
        expect(mocks.add).not.toHaveBeenCalled();
        wrapper.unmount();
        router.options.history.destroy();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it('sets the installed app badge to the server unread count and clears a read inbox', async () => {
    const setBadge = vi.fn().mockResolvedValue(undefined);
    const clearBadge = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { setAppBadge: setBadge, clearAppBadge: clearBadge });
    try {
      mocks.user = { id: uuid };
      const { wrapper, router, query } = await fixture();
      query.setQueryData(['user-notifications', uuid], {
        pages: [{ items: [], unreadCount: 120 }],
        pageParams: [0],
      });
      await flushPromises();
      expect(setBadge).toHaveBeenCalledWith(120);
      clearBadge.mockClear();
      query.setQueryData(['user-notifications', uuid], {
        pages: [{ items: [], unreadCount: 0 }],
        pageParams: [0],
      });
      await flushPromises();
      expect(clearBadge).toHaveBeenCalledOnce();
      wrapper.unmount();
      router.options.history.destroy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('counts all unread inbox items and only pops up newly delivered enabled categories', async () => {
    mocks.user = { id: uuid };
    const { wrapper, router, query } = await fixture();
    const item = {
      id: uuid,
      kind: 'task_reminder',
      read: false,
      createdAt: '2026-11-20T12:00:00Z',
      payload: { title: 'Studio', taskId: uuid },
      categories: ['reminders'],
    };
    query.setQueryData(['user-notifications', uuid], {
      pages: [{ items: [item], unreadCount: 120 }],
      pageParams: [0],
    });
    await flushPromises();
    expect(wrapper.get('button[aria-label*=notificationCenter] span').text()).toBe('121');
    expect(mocks.add.mock.calls.filter(([toast]) => toast.id === uuid)).toHaveLength(1);
    mocks.settings.categories.system.popup = false;
    query.setQueryData(['user-notifications', uuid], {
      pages: [
        { items: [{ ...item, id: 'second', categories: ['system'] }, item], unreadCount: 121 },
      ],
      pageParams: [0],
    });
    await flushPromises();
    expect(mocks.add.mock.calls.filter(([toast]) => toast.id === 'second')).toHaveLength(0);
    wrapper.unmount();
    router.options.history.destroy();
  });
  it('copies only declared validation reasons and restores them after a reload', async () => {
    const reason = 'startAt: Expected an integer';
    const localized = 'startAt: Введите целое число.';
    const { wrapper, router, history } = await fixture(
      new ApiError(
        422,
        'VALIDATION_FAILED',
        'Validation failed',
        'request-422',
        {
          validationReasons: [reason],
          validationMessages: [
            { key: 'apiValidationInteger', values: [], row: null, field: 'startAt' },
          ],
          input: 'private-value',
          context: { token: 'private-token' },
        },
        {
          humanCode: 'W201',
          title: 'Invalid data',
          description: 'Check the input.',
          severity: 'warning',
        },
      ),
    );
    const entry = history.entries[0]!;
    expect(wrapper.text()).toContain(localized);
    expect(wrapper.text()).not.toContain(reason);
    expect(JSON.parse(entry.diagnostics)).toMatchObject({ validationReasons: [reason] });
    expect(entry.diagnostics).not.toMatch(/private|token|context|input/);
    wrapper.unmount();
    router.options.history.destroy();
    setActivePinia(createPinia());
    expect(useNotificationHistory().entries[0]?.description).toBe(localized);
  });
  it('uses the metadata title for generated requests in the toast and inbox', async () => {
    mocks.user = { id: uuid };
    const { wrapper, router, query } = await fixture();
    query.setQueryData(['user-notifications', uuid], {
      pages: [
        {
          items: [
            {
              id: uuid,
              kind: 'workflow_request',
              read: false,
              createdAt: '2026-11-20T12:00:00Z',
              payload: {
                title: 'Разрешите конфликт расписания',
                taskId: uuid,
                titleKey: 'workflowScheduleConflictTitle',
              },
            },
          ],
          unreadCount: 1,
        },
      ],
      pageParams: [0],
    });
    await flushPromises();
    expect(wrapper.text()).toContain('Resolve delivery schedule');
    expect(wrapper.text()).not.toContain('Разрешите конфликт расписания');
    expect(
      mocks.add.mock.calls.some(([toast]) => toast.description === 'Resolve delivery schedule'),
    ).toBe(true);
    wrapper.unmount();
    router.options.history.destroy();
  });
  it('uses the localized error classification when no structured detail is available', async () => {
    const reason = 'Raw technical diagnostic';
    const localized = 'Проверьте введённые значения и повторите попытку.';
    const { wrapper, router, history } = await fixture(
      new ApiError(422, 'VALIDATION_FAILED', reason, 'request-422', undefined, {
        humanCode: 'W201',
        title: 'Invalid data',
        description: 'Check the input.',
        severity: 'warning',
      }),
    );
    expect(history.entries[0]?.title).toBe('Некорректные данные');
    expect(wrapper.text()).toContain(localized);
    expect(wrapper.text()).not.toContain(reason);
    expect(mocks.add.mock.calls.at(-1)?.[0]).toMatchObject({ description: localized });
    wrapper.unmount();
    router.options.history.destroy();
  });
  it('shows delivered task reminders alongside local history', async () => {
    mocks.user = { id: uuid };
    const { wrapper, router } = await fixture(failure(), {
      recent: vi.fn().mockResolvedValue({
        items: [
          {
            id: uuid,
            kind: 'task_reminder',
            read: false,
            createdAt: '2026-11-20T10:00:00Z',
            payload: { taskId: uuid, title: 'Call the studio' },
          },
        ],
      }),
      acknowledge: vi.fn(),
    });
    expect(wrapper.text()).toContain('Call the studio');
    expect(wrapper.text()).toContain('Модель данных изменилась');
    wrapper.unmount();
    router.options.history.destroy();
  });
  it('restores bounded diagnostic history after reload without persisting messages or values', async () => {
    const { wrapper, router, notices } = await fixture();
    notices.error(new Error('private-record-value'));
    const stored = sessionStorage.getItem('mp-crm.notification-diagnostics.v1')!;
    expect(stored).toContain('MODEL_VERSION_CONFLICT');
    expect(stored).not.toMatch(/private-record-value|secret|password|must-not-copy/);
    wrapper.unmount();
    router.options.history.destroy();
    setActivePinia(createPinia());
    const restored = useNotificationHistory();
    expect(restored.entries).toHaveLength(2);
    expect(restored.entries.every((entry) => entry.restored && !entry.retry)).toBe(true);
    expect(restored.entries[1]?.httpStatus).toBe(409);
    restored.clear();
    expect(sessionStorage.getItem('mp-crm.notification-diagnostics.v1')).toBeNull();
  });

  it('keeps error content outside page layout and copies only the diagnostic allowlist', async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText: clipboard } });
    const { wrapper, router, history } = await fixture();
    expect(wrapper.findComponent(ErrorState).text()).toBe('');
    expect(history.entries).toHaveLength(1);
    const entry = history.entries[0]!;
    const diagnostics: unknown = JSON.parse(entry.diagnostics);
    expect(diagnostics).toMatchObject({
      code: 'W302',
      errorCode: 'MODEL_VERSION_CONFLICT',
      httpStatus: 409,
      requestId: 'request-123',
      objectKey: 'Example',
      recordId: uuid,
    });
    expect(entry.diagnostics).not.toMatch(
      /secret|password|must-not-copy|token|description|details/,
    );
    expect(wrapper.text()).toContain('[HTTP 409]');
    expect(wrapper.text()).toContain('Модель данных изменилась');
    expect(wrapper.findAll('button[aria-label="Скопировать диагностику"]')).toHaveLength(1);
    await wrapper.get('button[aria-label="Скопировать диагностику"]').trigger('click');
    await flushPromises();
    expect(clipboard).toHaveBeenCalledWith(entry.diagnostics);
    expect(
      wrapper.get('button[aria-label="Диагностика скопирована"]').attributes('aria-label'),
    ).toBe('Диагностика скопирована');
    wrapper.unmount();
    router.options.history.destroy();
    vi.unstubAllGlobals();
  });

  it('deduplicates the same request, retains retry while mounted, and allows toast-click copying', async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText: clipboard } });
    const error = failure();
    const { wrapper, router, history, notices, retry } = await fixture(error);
    notices.error(error);
    await flushPromises();
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]?.repeats).toBe(2);
    const latest = mocks.add.mock.calls.at(-1)?.[0] as {
      onClick: () => void;
      actions: { onClick: (event: MouseEvent) => void }[];
    };
    latest.onClick();
    await flushPromises();
    expect(clipboard).toHaveBeenCalledOnce();
    latest.actions[0]?.onClick(new MouseEvent('click'));
    expect(retry).toHaveBeenCalledOnce();
    wrapper.unmount();
    expect(history.entries[0]?.retryAvailable?.()).toBe(false);
    router.options.history.destroy();
    vi.unstubAllGlobals();
  });

  it('keeps history bounded, ignores cancellations, and clears all session information', async () => {
    const { wrapper, router, history, notices } = await fixture(undefined);
    notices.error(new DOMException('cancelled', 'AbortError'));
    history.clear();
    for (let index = 0; index < 105; index++) notices.error(new Error(`Failure ${index}`));
    expect(history.entries).toHaveLength(100);
    history.clear();
    await flushPromises();
    expect(history.entries).toHaveLength(0);
    expect(mocks.clear).toHaveBeenCalled();
    wrapper.unmount();
    router.options.history.destroy();
  });
});
