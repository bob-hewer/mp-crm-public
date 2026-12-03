import type { RouteRecordRaw } from 'vue-router';
import { routeNames, routePaths } from '@core/routing/routes';
export const automationRoutes: RouteRecordRaw[] = [
  {
    name: routeNames.workflowActions,
    path: routePaths.workflowActions,
    component: () => import('./views/WorkflowActionsPage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.workflowActionEditor,
    path: routePaths.workflowActionEditor,
    props: true,
    component: () => import('./views/WorkflowActionEditorPage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.workflows,
    path: routePaths.workflows,
    component: () => import('./views/WorkflowsPage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.workflowEditor,
    path: routePaths.workflowEditor,
    props: true,
    component: () => import('./views/WorkflowEditorPage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.workflowTasks,
    path: routePaths.workflowTasks,
    component: () => import('./views/HumanTasksPage.vue'),
  },
];
