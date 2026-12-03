// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import AppShell from '@core/shell/AppShell.vue';
import { routeNames, routePaths } from '@core/routing/routes';
import { menuPort } from '@core/runtime/ports';
import { reservationReleasePort } from '@core/resources/release-future-reservations';
import { pipelineInputsPort } from '@core/pipelines/pipeline-inputs';
import { taskSchedulesPort } from '@core/records/task-schedules';
import { useShellUi } from '@core/shell/ui-state';
import { usePreferences } from '@core/preferences/use-preferences';

const access = vi.hoisted(() => ({ grants: ['crm', 'tasks', 'settings'] }));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({
    authenticated: ref(true),
    user: ref({ id: 'actor' }),
    administrator: ref(false),
    administrativeAccess: (capability?: string) => access.grants.includes(capability ?? ''),
  }),
}));
vi.mock('@core/preferences/use-appearance', () => ({ useAppearance: vi.fn() }));
vi.mock('@core/preferences/use-preferences', async () => {
  const { ref } = await import('vue');
  const values = ref({ interfaceMode: 'auto', cardWidths: { standard: 640, full: 1280 } });
  return { usePreferences: () => ({ values, writer: { patch: vi.fn() } }) };
});
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  access.grants = ['crm', 'tasks', 'settings'];
  localStorage.clear();
  usePreferences().values.value.interfaceMode = 'auto';
});

it('moves all four modes to the bottom navigation when the user selects mobile interface', async () => {
  usePreferences().values.value.interfaceMode = 'mobile';
  const { wrapper } = await fixture();
  expect(wrapper.classes()).toContain('app-shell--mobile');
  expect(wrapper.find('aside .shell-mode-switch').exists()).toBe(false);
  expect(wrapper.findAll('.app-mobile-modes a')).toHaveLength(4);
  expect(document.documentElement.dataset['interface']).toBe('mobile');
});

async function fixture(initial = '/records/Company?view=table') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      routeNames.dashboard,
      routeNames.tasks,
      routeNames.trash,
      routeNames.settings,
      routeNames.generalSettings,
      routeNames.profile,
      routeNames.preferences,
      routeNames.entityManager,
      routeNames.entitySettings,
      routeNames.roles,
      routeNames.records,
      routeNames.recordCreate,
      routeNames.recordDetail,
    ].map((name) => {
      const key = Object.keys(routeNames).find(
        (item) => routeNames[item as keyof typeof routeNames] === name,
      ) as keyof typeof routeNames;
      return {
        name,
        path: routePaths[key],
        component: { template: '<section>Content</section>' },
        meta: {
          admin: [routeNames.entityManager, routeNames.entitySettings, routeNames.roles].includes(
            name as typeof routeNames.entityManager,
          ),
        },
      };
    }),
  });
  await router.push(initial);
  const pinia = createPinia();
  const pending = () => ({ current: ref(), prompt: ref(), cancelAll: vi.fn() });
  const wrapper = mount(AppShell, {
    global: {
      plugins: [pinia, router],
      provide: {
        [menuPort as symbol]: [
          {
            to: { name: routeNames.entityManager },
            labelKey: 'objects',
            icon: 'settings',
            admin: true,
          },
          { to: { name: routeNames.roles }, labelKey: 'roles', icon: 'shield', admin: true },
        ],
        [reservationReleasePort as symbol]: pending(),
        [pipelineInputsPort as symbol]: pending(),
        [taskSchedulesPort as symbol]: pending(),
      },
      stubs: {
        AppHeader: true,
        SidePane: true,
        RecordCardHeader: true,
        SidebarNavigation: { template: '<nav data-crm-navigation />' },
        TasksNavigation: { template: '<nav data-tasks-navigation />' },
        PreferencesSaveStatus: true,
        PanelWidthHandle: true,
        AppVersion: true,
        AppIcon: true,
        UButton: { template: '<button><slot /></button>' },
      },
    },
  });
  cleanups.push(() => wrapper.unmount());
  await flushPromises();
  return { wrapper, router, ui: useShellUi(pinia) };
}

it('switches four modes and keeps each workspace destination independent from settings and trash', async () => {
  const { wrapper, router, ui } = await fixture();
  const plate = () => wrapper.get('.shell-mode-switch');
  expect(plate().findAll('a')).toHaveLength(4);
  expect(plate().findAll('[aria-current="page"]')).toHaveLength(1);
  expect(wrapper.find('[data-crm-navigation]').exists()).toBe(true);
  await router.push('/settings/entity-manager/Company');
  await flushPromises();
  expect(wrapper.find('[data-crm-navigation]').exists()).toBe(false);
  const settings = wrapper.get('aside nav[aria-label="settingsSections"]');
  expect(settings.findAll('a').map((item) => item.text())).toEqual([
    'generalSettings',
    'profile',
    'preferences',
    'objects',
  ]);
  expect(settings.get('a[href="/settings/entity-manager"]').attributes('aria-current')).toBe(
    'page',
  );
  expect(wrapper.find('main nav[aria-label="settingsSections"]').exists()).toBe(false);
  expect(plate().get('[aria-label="crmWorkspace"]').attributes('href')).toBe(
    '/records/Company?view=table',
  );
  expect(plate().get('[aria-current="page"]').text()).toBe('settings');
  await router.push('/tasks/list/list-1');
  await router.push('/trash?scope=tasks');
  await flushPromises();
  const trash = wrapper.get('aside nav[aria-label="trash"]');
  expect(trash.findAll('a').map((item) => item.text())).toEqual([
    'trashAll',
    'crmWorkspace',
    'tasksWorkspace',
  ]);
  expect(trash.findAll('[aria-current="page"]')).toHaveLength(1);
  expect(trash.get('[aria-current="page"]').text()).toBe('tasksWorkspace');
  expect(plate().get('[aria-label="tasksWorkspace"]').attributes('href')).toBe(
    '/tasks/list/list-1',
  );
  expect(plate().get('.shell-mode-switch__button--settings').attributes('href')).toBe(
    '/settings/entity-manager/Company',
  );
  ui.mobileMenu = true;
  await plate().get('[aria-label="crmWorkspace"]').trigger('click');
  await flushPromises();
  expect(router.currentRoute.value.fullPath).toBe('/records/Company?view=table');
  expect(ui.mobileMenu).toBe(false);
});

it.each(['Task', 'TaskList', 'TaskListFolder', 'Tag'])(
  'keeps the task mode for direct %s record routes and preserves the CRM destination',
  async (key) => {
    const { wrapper, router } = await fixture();
    await router.push(`/records/${key}/new`);
    await flushPromises();
    expect(wrapper.find('[data-tasks-navigation]').exists()).toBe(true);
    expect(wrapper.find('[data-crm-navigation]').exists()).toBe(false);
    expect(wrapper.get('.shell-mode-switch [aria-current="page"]').attributes('aria-label')).toBe(
      'tasksWorkspace',
    );
    expect(wrapper.get('.shell-mode-switch [aria-label="crmWorkspace"]').attributes('href')).toBe(
      '/records/Company?view=table',
    );
    await router.push('/settings');
    await flushPromises();
    expect(wrapper.get('.shell-mode-switch [aria-label="tasksWorkspace"]').attributes('href')).toBe(
      `/records/${key}/new`,
    );
  },
);

it('keeps personal settings reachable and hides unavailable workspace and trash sections', async () => {
  access.grants = ['tasks'];
  const { wrapper, router } = await fixture('/trash');
  expect(wrapper.find('.shell-mode-switch [aria-label="crmWorkspace"]').exists()).toBe(false);
  expect(
    wrapper
      .get('aside nav[aria-label="trash"]')
      .findAll('a')
      .map((item) => item.text()),
  ).toEqual(['trashAll', 'tasksWorkspace']);
  await router.push('/settings/profile');
  await flushPromises();
  expect(
    wrapper
      .get('aside nav[aria-label="settingsSections"]')
      .findAll('a')
      .map((item) => item.text()),
  ).toEqual(['generalSettings', 'profile', 'preferences']);
  expect(wrapper.get('.shell-mode-switch [aria-current="page"]').text()).toBe('settings');
});

it('does not cancel layout editing just because the user changes the shell mode', async () => {
  const { router, ui } = await fixture();
  ui.layoutEditorMode = true;
  await router.push('/settings');
  await flushPromises();
  expect(ui.layoutEditorMode).toBe(true);
  await router.push('/trash');
  await flushPromises();
  expect(ui.layoutEditorMode).toBe(true);
});
