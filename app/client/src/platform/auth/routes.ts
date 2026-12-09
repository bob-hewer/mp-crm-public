import type { RouteRecordRaw } from 'vue-router';
import { routeNames, routePaths } from '@core/routing/routes';

export function authRoutes(): RouteRecordRaw[] {
  return [
    {
      name: routeNames.login,
      path: routePaths.login,
      component: () => import('./views/LoginPage.vue'),
      meta: { public: true },
    },
    {
      name: routeNames.initialSetup,
      path: routePaths.initialSetup,
      component: () => import('./views/InitialSetupPage.vue'),
      meta: { public: true },
    },
    {
      name: 'invite',
      path: '/invite',
      component: () => import('./views/InvitationPage.vue'),
      meta: { public: true },
    },
    {
      name: 'reset-password',
      path: '/reset-password',
      component: () => import('./views/PasswordResetPage.vue'),
      meta: { public: true },
    },
  ];
}
