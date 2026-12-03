import type { RouteRecordRaw } from 'vue-router';
import { routeNames, routePaths } from '@core/routing/routes';

export function identityRoutes(): RouteRecordRaw[] {
  return [
    {
      name: routeNames.integrations,
      path: routePaths.integrations,
      component: () => import('./views/IntegrationsPage.vue'),
      meta: { admin: true },
    },
    {
      name: 'role-detail',
      path: routePaths.roleDetail,
      component: () => import('./views/RoleDetailPage.vue'),
      meta: { admin: true },
    },
    {
      name: 'user-detail',
      path: '/users/:userId',
      component: () => import('./views/UserDetailPage.vue'),
    },
    {
      name: routeNames.settings,
      path: routePaths.settings,
      redirect: (to) => ({ name: routeNames.generalSettings, query: to.query, hash: to.hash }),
    },
    {
      name: routeNames.generalSettings,
      path: routePaths.generalSettings,
      component: () => import('./views/SettingsPage.vue'),
    },
    {
      name: routeNames.profile,
      path: routePaths.profile,
      component: () => import('./views/ProfilePage.vue'),
    },
    {
      name: routeNames.backup,
      path: routePaths.backup,
      component: () => import('./views/BackupPage.vue'),
      meta: { admin: true },
    },
    {
      name: routeNames.preferences,
      path: routePaths.preferences,
      component: () => import('./views/PreferencesPage.vue'),
    },
    {
      name: routeNames.users,
      path: routePaths.users,
      component: () => import('./views/IdentityPage.vue'),
      props: { kind: 'users' },
      meta: { admin: true },
    },
    {
      name: routeNames.groups,
      path: routePaths.groups,
      component: () => import('./views/IdentityPage.vue'),
      props: { kind: 'groups' },
      meta: { admin: true },
    },
    {
      name: routeNames.roles,
      path: routePaths.roles,
      component: () => import('./views/IdentityPage.vue'),
      props: { kind: 'roles' },
      meta: { admin: true },
    },
  ];
}
