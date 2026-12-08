import type { RouteLocationNormalizedLoaded, RouteLocationRaw, RouteRecordRaw } from 'vue-router';
import type { RecordOpeningContext } from '@core/records/record-opening';

export const routeNames = {
  login: 'login',
  initialSetup: 'initial-setup',
  dashboard: 'dashboard',
  calendar: 'calendar',
  tasks: 'tasks',
  tasksTrash: 'tasks-trash',
  trash: 'trash',
  settings: 'settings',
  generalSettings: 'settings-general',
  storage: 'storage',
  metadataSettings: 'metadata-settings',
  profile: 'profile',
  backup: 'settings-backup',
  preferences: 'preferences',
  entityManager: 'entity-manager',
  entityCreate: 'entity-create',
  entitySettings: 'entity-settings',
  localization: 'localization',
  catalogs: 'catalogs',
  users: 'users',
  groups: 'groups',
  roles: 'roles',
  integrations: 'integrations',
  workflowTasks: 'workflow-tasks',
  workflowActions: 'workflow-actions',
  workflowActionEditor: 'workflow-action-editor',
  workflows: 'workflows',
  workflowEditor: 'workflow-editor',
  jobs: 'jobs',
  audit: 'audit',
  records: 'records',
  recordCreate: 'record-create',
  recordDetail: 'record-detail',
} as const;

export const routePaths = {
  login: '/login',
  initialSetup: '/setup',
  dashboard: '/',
  calendar: '/calendar',
  tasks:
    '/tasks/:section(inbox|mine|all|today|tomorrow|week|calendar|list|crm|tags|resources)?/:listId?',
  tasksTrash: '/tasks/trash',
  trash: '/trash',
  settings: '/settings',
  generalSettings: '/settings/general',
  storage: '/settings/storage',
  metadataSettings: '/settings/metadata',
  profile: '/settings/profile',
  backup: '/settings/backup',
  preferences: '/settings/preferences',
  entityManager: '/settings/entity-manager',
  entityCreate: '/settings/entity-manager/new',
  entitySettings: '/settings/entity-manager/:objectKey',
  localization: '/settings/localization',
  catalogs: '/settings/catalogs',
  users: '/settings/users',
  groups: '/settings/groups',
  roles: '/settings/roles',
  roleDetail: '/settings/roles/:roleId',
  integrations: '/settings/api',
  workflowTasks: '/workflow-tasks',
  workflowActions: '/settings/automation-actions',
  workflowActionEditor: '/settings/automation-actions/:actionId',
  workflows: '/settings/automations',
  workflowEditor: '/settings/automations/:workflowId',
  jobs: '/settings/jobs',
  audit: '/settings/audit',
  records: '/records/:objectKey',
  recordCreate: '/records/:objectKey/new',
  recordDetail: '/records/:objectKey/:recordId',
} as const;

/** Keep saved links while resolving guards and menus through the canonical route. */
const legacySettingsDestinations: [string, string][] = [
  ['/administration', routeNames.settings],
  ['/entity-manager', routeNames.entityManager],
  ['/entity-manager/new', routeNames.entityCreate],
  ['/entity-manager/:objectKey', routeNames.entitySettings],
  ['/localization', routeNames.localization],
  ['/catalogs', routeNames.catalogs],
  ['/users', routeNames.users],
  ['/groups', routeNames.groups],
  ['/roles', routeNames.roles],
  ['/roles/:roleId', 'role-detail'],
  ['/automation-actions', routeNames.workflowActions],
  ['/automation-actions/:actionId', routeNames.workflowActionEditor],
  ['/automations', routeNames.workflows],
  ['/automations/:workflowId', routeNames.workflowEditor],
  ['/jobs', routeNames.jobs],
  ['/audit', routeNames.audit],
];
export const legacySettingsRoutes: RouteRecordRaw[] = legacySettingsDestinations.map(
  ([path, name]) => ({
    path,
    redirect: (to) => ({ name, params: to.params, query: to.query, hash: to.hash }),
  }),
);

export function namedRoute(name: (typeof routeNames)[keyof typeof routeNames]): RouteLocationRaw {
  return { name };
}

export type TrashScope = 'all' | 'crm' | 'tasks';

export function trashScope(value: unknown): TrashScope {
  return value === 'crm' || value === 'tasks' ? value : 'all';
}

export function trashRoute(scope: TrashScope = 'all'): RouteLocationRaw {
  return { name: routeNames.trash, query: scope === 'all' ? {} : { scope } };
}

export function entitySettingsRoute(objectKey: string): RouteLocationRaw {
  return { name: routeNames.entitySettings, params: { objectKey } };
}

export const taskObjectKey = 'Task';
export const taskListObjectKey = 'TaskList';
export const taskFolderObjectKey = 'TaskListFolder';
const taskWorkspaceObjects = new Set([
  taskObjectKey,
  taskListObjectKey,
  taskFolderObjectKey,
  'Tag',
]);
export function isTaskWorkspaceObject(objectKey: string): boolean {
  return taskWorkspaceObjects.has(objectKey);
}
export const taskSections = [
  'inbox',
  'mine',
  'all',
  'today',
  'tomorrow',
  'week',
  'calendar',
  'tags',
] as const;
export type TaskSection = (typeof taskSections)[number];

export function tasksRoute(section: TaskSection = 'inbox', record?: string): RouteLocationRaw {
  return { name: routeNames.tasks, params: { section }, query: record ? { record } : {} };
}

export function taskListRoute(listId: string, record?: string): RouteLocationRaw {
  return {
    name: routeNames.tasks,
    params: { section: 'list', listId },
    query: record ? { record } : {},
  };
}

export function taskResourceRoute(
  sectionId?: string,
  createSection = false,
  resource?: string,
  createResource = false,
): RouteLocationRaw {
  return {
    name: routeNames.tasks,
    params: { section: 'resources', listId: sectionId ?? '' },
    query: createSection
      ? { createSection: '1' }
      : createResource
        ? { createResource: '1' }
        : resource
          ? { resource }
          : {},
  };
}

export function taskTagRoute(tagId: string, record?: string): RouteLocationRaw {
  return {
    name: routeNames.tasks,
    params: { section: 'tags', listId: tagId },
    query: record ? { record } : {},
  };
}

export function taskCrmRoute(objectKey: string, record?: string): RouteLocationRaw {
  return {
    name: routeNames.tasks,
    params: { section: 'crm', listId: objectKey },
    query: record ? { record } : {},
  };
}

export function recordsRoute(objectKey: string): RouteLocationRaw {
  return { name: routeNames.records, params: { objectKey } };
}

export function recordCreateRoute(objectKey: string): RouteLocationRaw {
  return { name: routeNames.recordCreate, params: { objectKey } };
}

export function recordOpenRoute(
  objectKey: string,
  recordId: string,
  context?: RecordOpeningContext,
): RouteLocationRaw {
  if (objectKey === taskObjectKey)
    return {
      name: routeNames.tasks,
      params: { section: 'all' },
      query: { record: recordId, ...(context ? { openContext: context } : {}) },
    };
  return {
    name: routeNames.records,
    params: { objectKey },
    query: { record: recordId, ...(context ? { openContext: context } : {}) },
  };
}

export function recordDetailRoute(
  objectKey: string,
  recordId: string,
  context?: RecordOpeningContext,
): RouteLocationRaw {
  if (objectKey === taskObjectKey) return recordOpenRoute(objectKey, recordId, context);
  return {
    name: routeNames.recordDetail,
    params: { objectKey, recordId },
    ...(context ? { query: { openContext: context } } : {}),
  };
}

/** View selection does not change the identity of an object workspace. */
export function pageIdentity(
  route: Pick<RouteLocationNormalizedLoaded, 'name' | 'path' | 'query' | 'fullPath'>,
): string {
  if (route.name !== routeNames.records) return route.fullPath;
  const query = Object.entries(route.query)
    .filter(([key]) => key !== 'view')
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([route.path, query]);
}
/** The list and either record projection share one mounted object workspace. */
export function workspaceIdentity(route: RouteLocationNormalizedLoaded): string {
  if (route.name === routeNames.tasks) return 'tasks';
  if (route.name === routeNames.records || route.name === routeNames.recordDetail)
    return `records:${String(route.params['objectKey'])}`;
  return pageIdentity(route);
}
export function sameRecordProjection(
  to: Pick<RouteLocationNormalizedLoaded, 'name' | 'params' | 'query'>,
  from: Pick<RouteLocationNormalizedLoaded, 'name' | 'params' | 'query'>,
): boolean {
  const address = (route: typeof to) => {
    if (route.name !== routeNames.records && route.name !== routeNames.recordDetail)
      return undefined;
    const id = route.params['recordId'] ?? route.query['record'];
    return typeof id === 'string' ? `${String(route.params['objectKey'])}:${id}` : undefined;
  };
  return address(to) !== undefined && address(to) === address(from);
}
