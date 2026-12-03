import type { RouteRecordRaw } from 'vue-router';
import { routeNames, routePaths } from '@core/routing/routes';

export const configurationRoutes: RouteRecordRaw[] = [
  {
    name: routeNames.catalogs,
    path: routePaths.catalogs,
    component: () => import('./views/CatalogsPage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.metadataSettings,
    path: routePaths.metadataSettings,
    component: () => import('./views/MetadataSettings.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.storage,
    path: routePaths.storage,
    component: () => import('./views/StorageSettings.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.entityManager,
    path: routePaths.entityManager,
    component: () => import('./views/EntityManagerPage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.entityCreate,
    path: routePaths.entityCreate,
    component: () => import('./views/EntityCreatePage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.entitySettings,
    path: routePaths.entitySettings,
    component: () => import('./views/EntitySettingsPage.vue'),
    meta: { admin: true },
  },
  {
    name: routeNames.localization,
    path: routePaths.localization,
    component: () => import('./views/LocalizationPage.vue'),
    meta: { admin: true },
  },
];
