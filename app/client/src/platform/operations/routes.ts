import type { RouteRecordRaw } from 'vue-router';
import { routeNames, routePaths } from '@core/routing/routes';

export const operationsRoutes: RouteRecordRaw[] = [
  {
    name: routeNames.jobs,
    path: routePaths.jobs,
    component: () => import('./views/JobsPage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.audit,
    path: routePaths.audit,
    component: () => import('./views/AuditPage.vue'),
    meta: { admin: true },
  },
];
