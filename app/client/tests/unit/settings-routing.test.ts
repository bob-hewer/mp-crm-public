// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { createApplicationRouter } from '@/bootstrap/router';
import { createStartupState } from '@/bootstrap/startup-state';
import { AuthApi } from '@core/auth/auth-api';
import { SessionCoordinator } from '@core/auth/session-coordinator';
import { sessionKey } from '@core/auth/contracts';
import { RequestEpoch } from '@core/http/request-epoch';

const disposers: (() => void)[] = [];
afterEach(() => disposers.splice(0).forEach((dispose) => dispose()));

function routerFor(grants: string[]) {
  const cache = new QueryClient();
  cache.setQueryData(sessionKey, {
    authenticated: true,
    csrfToken: 'csrf',
    expiresAt: '',
    user: { objectKey: 'User', values: {}, administrativePermissions: grants },
  });
  const session = new SessionCoordinator(
    new AuthApi({ request: vi.fn() }),
    cache,
    new RequestEpoch(),
  );
  const router = createApplicationRouter(session, createStartupState());
  for (const route of router.getRoutes())
    if (route.components) route.components['default'] = { render: () => null };
  disposers.push(() => {
    router.options.history.destroy();
    cache.clear();
  });
  return router;
}

describe('canonical Settings destinations', () => {
  it.each([
    ['/administration', '/settings/general'],
    ['/entity-manager', '/settings/entity-manager'],
    ['/entity-manager/new', '/settings/entity-manager/new'],
    ['/entity-manager/Example', '/settings/entity-manager/Example'],
    ['/roles/r1', '/settings/roles/r1'],
    ['/users', '/settings/users'],
    ['/groups', '/settings/groups'],
    ['/roles', '/settings/roles'],
    ['/catalogs', '/settings/catalogs'],
    ['/localization', '/settings/localization'],
    ['/automation-actions', '/settings/automation-actions'],
    ['/automation-actions/a1', '/settings/automation-actions/a1'],
    ['/automations', '/settings/automations'],
    ['/automations/w1', '/settings/automations/w1'],
    ['/jobs', '/settings/jobs'],
    ['/audit', '/settings/audit'],
  ])('redirects %s to %s with its parameters, query and anchor', async (from, to) => {
    const router = routerFor([
      'settings.read',
      'users.read',
      'roles.read',
      'actions.read',
      'automations.read',
      'jobs.read',
      'audit.read',
    ]);
    await router.push(`${from}?page=2#section`);
    expect(router.currentRoute.value.fullPath).toBe(`${to}?page=2#section`);
    expect(router.currentRoute.value.name).not.toBe('administration');
  });

  it.each([
    [['settings.read'], 'profile'],
    [['settings.read', 'crm.read'], 'dashboard'],
  ] as const)('applies the same guard to both settings URLs with %j', async (grants, landing) => {
    const router = routerFor([...grants]);
    await router.push('/roles');
    expect(router.currentRoute.value.name).toBe(landing);
    await router.push('/settings/roles');
    expect(router.currentRoute.value.name).toBe(landing);
    await router.push('/entity-manager/Example');
    expect(router.currentRoute.value.path).toBe('/settings/entity-manager/Example');
  });

  it('keeps personal Settings available without administrative permissions', async () => {
    const router = routerFor([]);
    await router.push('/settings');
    expect(router.currentRoute.value.path).toBe('/settings/general');
    for (const path of ['/settings/general', '/settings/profile', '/settings/preferences']) {
      await router.push(path);
      expect(router.currentRoute.value.path).toBe(path);
    }
  });
});

describe('one Trash destination', () => {
  it.each([
    [['crm.read', 'tasks.read'], '/tasks/trash?page=2#record', '/trash?page=2&scope=tasks#record'],
    [['tasks.read'], '/trash', '/trash'],
    [['tasks.read'], '/trash?scope=crm', '/trash?scope=tasks'],
    [['crm.read'], '/trash?scope=tasks', '/trash?scope=crm'],
    [['crm.read'], '/trash?scope=crm', '/trash?scope=crm'],
    [[], '/trash', '/settings/profile'],
    [[], '/tasks/trash', '/settings/profile'],
  ])('keeps scopes within workspace access %j for %s', async (grants, from, to) => {
    const router = routerFor(grants as string[]);
    await router.push(from as string);
    expect(router.currentRoute.value.fullPath).toBe(to);
  });
});
