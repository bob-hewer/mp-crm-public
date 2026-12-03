// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { createApplicationRouter } from '@/bootstrap/router';
import { createStartupState } from '@/bootstrap/startup-state';
import { AuthApi } from '@core/auth/auth-api';
import { SessionCoordinator } from '@core/auth/session-coordinator';
import { sessionKey } from '@core/auth/contracts';
import { RequestEpoch } from '@core/http/request-epoch';

it('keeps the initial live barrier but does not block local view switches during reconnect', async () => {
  const cache = new QueryClient();
  cache.setQueryData(sessionKey, {
    authenticated: true,
    csrfToken: 'csrf',
    expiresAt: '',
    user: { objectKey: 'User', values: {}, administrativePermissions: ['crm.read', 'tasks.read'] },
  });
  const session = new SessionCoordinator(
    new AuthApi({ request: vi.fn() }),
    cache,
    new RequestEpoch(),
  );
  const ensure = vi.spyOn(session, 'ensure');
  let ready!: () => void;
  const prepare = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
  );
  const router = createApplicationRouter(session, createStartupState(), prepare);
  for (const route of router.getRoutes())
    if (route.components) route.components['default'] = { render: () => null };
  const initial = router.push('/records/Task');
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
  expect(router.currentRoute.value.name).not.toBe('records');
  ready();
  await initial;
  await router.push('/records/Task?view=kanban');
  await router.push('/records/Task?view=calendar');
  expect(router.currentRoute.value.query['view']).toBe('calendar');
  expect(prepare).toHaveBeenCalledOnce();
  expect(ensure).toHaveBeenCalledTimes(3);
  const other = router.push('/records/Other?view=calendar');
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
  ready();
  await other;
  cache.setQueryData(sessionKey, { authenticated: false });
  await router.push('/records/Other?view=kanban');
  expect(router.currentRoute.value.name).toBe('login');
  expect(prepare).toHaveBeenCalledTimes(2);
  router.options.history.destroy();
  cache.clear();
});

it('opens the task workspace for a tasks-only session following a CRM record link', async () => {
  const cache = new QueryClient();
  cache.setQueryData(sessionKey, {
    authenticated: true,
    csrfToken: 'csrf',
    expiresAt: '',
    user: { objectKey: 'User', values: {}, administrativePermissions: ['tasks.read'] },
  });
  const session = new SessionCoordinator(
    new AuthApi({ request: vi.fn() }),
    cache,
    new RequestEpoch(),
  );
  const router = createApplicationRouter(session, createStartupState(), async () => {});
  await router.push('/records/Order');
  expect(router.currentRoute.value.name).toBe('tasks');
  router.options.history.destroy();
  cache.clear();
}, 15000);
