import { createRouter, createWebHistory } from 'vue-router';
import type { SessionCoordinator } from '@core/auth/session-coordinator';
import { administrativeAccess, administrator, routeCapability } from '@core/auth/contracts';
import {
  legacySettingsRoutes,
  pageIdentity,
  routeNames,
  routePaths,
  taskObjectKey,
  tasksRoute,
  trashScope,
  isTaskWorkspaceObject,
} from '@core/routing/routes';
import type { StartupState } from './startup-state';
import { authRoutes } from '@platform/auth/routes';
import { identityRoutes } from '@platform/identity/routes';
import { configurationRoutes } from '@platform/configuration/routes';
import { automationRoutes } from '@platform/automations/routes';
import { operationsRoutes } from '@platform/operations/routes';
import { installNavigationFeedback } from '@core/routing/navigation-feedback';

export function createApplicationRouter(
  session: SessionCoordinator,
  startup: StartupState,
  prepareLive?: (objectKey?: string) => Promise<void>,
) {
  const router = createRouter({
    history: createWebHistory(),
    routes: [
      ...authRoutes(),
      {
        path: '/',
        component: () => import('@core/shell/AppShell.vue'),
        children: [
          {
            name: routeNames.dashboard,
            path: '',
            component: () => import('@core/shell/DashboardPage.vue'),
          },
          {
            name: routeNames.calendar,
            path: routePaths.calendar,
            component: () => import('@core/presentation/calendar/GlobalCalendarPage.vue'),
          },
          {
            name: routeNames.tasks,
            path: routePaths.tasks,
            component: () => import('@platform/tasks/TaskWorkspaceRoute.vue'),
          },
          {
            name: routeNames.trash,
            path: routePaths.trash,
            component: () => import('@core/records/views/TrashPage.vue'),
            props: (route) => ({ scope: trashScope(route.query['scope']) }),
          },
          {
            name: routeNames.tasksTrash,
            path: routePaths.tasksTrash,
            redirect: (route) => ({
              name: routeNames.trash,
              query: { ...route.query, scope: 'tasks' },
              hash: route.hash,
            }),
          },
          ...legacySettingsRoutes,
          {
            name: routeNames.records,
            path: routePaths.records,
            component: () => import('@core/records/views/RecordListPage.vue'),
            props: true,
          },
          {
            name: routeNames.recordCreate,
            path: routePaths.recordCreate,
            component: () => import('@core/records/views/RecordCreatePage.vue'),
            props: true,
          },
          {
            name: routeNames.recordDetail,
            path: routePaths.recordDetail,
            component: () => import('@core/records/views/RecordListPage.vue'),
            props: true,
          },
          ...identityRoutes(),
          ...configurationRoutes,
          ...operationsRoutes,
          ...automationRoutes,
          { path: ':pathMatch(.*)*', component: () => import('@core/shell/NotFoundPage.vue') },
        ],
      },
    ],
  });

  installNavigationFeedback(router);
  router.beforeEach(async (to, from) => {
    if (to.meta['public']) return true;
    const current = await session.ensure();
    if (!current.authenticated) return { name: routeNames.login, query: { returnTo: to.fullPath } };
    const tasks = administrativeAccess(current, 'tasks');
    const crm = administrativeAccess(current, 'crm');
    const recordPage =
      to.name === routeNames.records ||
      to.name === routeNames.recordCreate ||
      to.name === routeNames.recordDetail;
    const taskRecord = recordPage && isTaskWorkspaceObject(String(to.params['objectKey']));
    if (!tasks && (taskRecord || to.name === routeNames.tasks || to.name === routeNames.tasksTrash))
      return { name: routeNames.profile };
    if (
      !crm &&
      ((recordPage && !taskRecord) ||
        to.name === routeNames.dashboard ||
        to.name === routeNames.calendar)
    )
      return tasks ? tasksRoute() : { name: routeNames.profile };
    if (to.name === routeNames.trash) {
      if (!crm && !tasks) return { name: routeNames.profile };
      const scope = trashScope(to.query['scope']);
      if ((scope === 'crm' && !crm) || (scope === 'tasks' && !tasks))
        return {
          name: routeNames.trash,
          query: { ...to.query, scope: crm ? 'crm' : 'tasks' },
          hash: to.hash,
          replace: true,
        };
    }
    if (to.name === routeNames.backup && !administrator(current))
      return { name: routeNames.dashboard };
    if (
      to.matched.some((route) => route.meta['admin'] === true) &&
      !administrativeAccess(current, routeCapability(to.name))
    )
      return { name: routeNames.dashboard };
    if (to.name === routeNames.recordDetail && to.params['objectKey'] === taskObjectKey)
      return tasksRoute('all', String(to.params['recordId']));
    if (to.name === routeNames.recordDetail)
      return {
        name: routeNames.records,
        params: { objectKey: to.params['objectKey'] },
        query: { ...to.query, record: String(to.params['recordId']) },
        hash: to.hash,
        replace: true,
      };
    const localViewSwitch =
      (to.name === routeNames.tasks && from.name === routeNames.tasks) ||
      (to.name === routeNames.records &&
        from.name === routeNames.records &&
        pageIdentity(to) === pageIdentity(from));
    // The mounted workspace already crossed the initial subscription barrier.
    // Reconnection continues in LiveUpdates; a local view choice need not wait.
    if (!localViewSwitch)
      await prepareLive?.(
        to.name === routeNames.tasks
          ? taskObjectKey
          : typeof to.params['objectKey'] === 'string'
            ? to.params['objectKey']
            : undefined,
      );
    if (session.current()?.authenticated !== true)
      return { name: routeNames.login, query: { returnTo: to.fullPath } };
    return true;
  });
  router.afterEach(() => {
    startup.pending.value = false;
  });
  router.onError((error) => {
    startup.error.value = error;
    startup.pending.value = false;
  });
  session.onExpired(() => {
    void router.replace({
      name: routeNames.login,
      query: { returnTo: router.currentRoute.value.fullPath },
    });
  });
  return router;
}
