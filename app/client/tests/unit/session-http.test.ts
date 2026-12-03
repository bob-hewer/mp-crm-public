import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { QueryClient } from '@tanstack/vue-query';
import { HttpClient } from '@core/http/http-client';
import { RequestEpoch } from '@core/http/request-epoch';
import { AuthApi } from '@core/auth/auth-api';
import { SessionCoordinator } from '@core/auth/session-coordinator';
import { sessionSchema } from '@core/auth/contracts';
import { safeReturn } from '@core/auth/safe-return';
const uuid = '29e88c11-d114-4538-835d-47ad4ee356cc';
const response = {
  authenticated: true,
  csrfToken: 'csrf',
  expiresAt: '2026-09-16T10:00:00Z',
  user: {
    objectKey: 'User',
    id: uuid,
    version: 1,
    createdBy: null,
    updatedBy: null,
    createdAt: '2026-09-16T08:00:00Z',
    updatedAt: '2026-09-16T08:00:00Z',
    deletedAt: null,
    values: { displayName: 'Admin', email: 'admin@example.invalid', isSystemAdministrator: true },
  },
};
function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
describe('Python session and transport boundary', () => {
  it.each([403, 500, 502, 503, 504])(
    'retains HTTP %i even when a proxy returns HTML',
    async (status) => {
      const client = new HttpClient(
        async () =>
          new Response('<html>Proxy error</html>', {
            status,
            headers: { 'content-type': 'text/html' },
          }),
        new RequestEpoch(),
        { csrfToken: () => 'csrf', expired: vi.fn() },
      );
      await expect(client.request('/api/test', z.unknown())).rejects.toMatchObject({
        status,
        code: 'HTTP_ERROR',
      });
    },
  );
  const rejected = (code = 'CSRF_TOKEN_REJECTED') =>
    json(
      {
        error: {
          code,
          message: 'Rejected',
          humanCode: 'W104',
          title: 'Refresh',
          description: 'Refresh session',
          severity: 'warning',
        },
      },
      403,
    );
  it('retries only token rejection once with the original body and mutation identity', async () => {
    let token = 'old';
    const body = { value: 1 };
    const seen: Array<{
      body: BodyInit | null | undefined;
      token: string | null;
      id: string | null;
    }> = [];
    const refreshCsrf = vi.fn(async () => {
      token = 'new';
      body.value = 2;
    });
    const fetcher = vi.fn(async (_path: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        body: init?.body,
        token: new Headers(init?.headers).get('X-CSRF-Token'),
        id: new Headers(init?.headers).get('Idempotency-Key'),
      });
      return seen.length === 1 ? rejected() : json({ ok: true });
    });
    const client = new HttpClient(fetcher, new RequestEpoch(), {
      csrfToken: () => token,
      expired: vi.fn(),
      refreshCsrf,
    });
    await client.request('/api/records/Task', z.unknown(), {
      method: 'POST',
      body,
      headers: { 'Idempotency-Key': 'command' },
    });
    expect(seen).toEqual([
      { body: '{"value":1}', token: 'old', id: 'command' },
      { body: '{"value":1}', token: 'new', id: 'command' },
    ]);
    expect(refreshCsrf).toHaveBeenCalledOnce();
  });
  it.each(['AUTHORIZATION_DENIED', 'CSRF_TOKEN_REJECTED'])(
    'bounds retries for %s',
    async (code) => {
      const fetcher = vi.fn(async () => rejected(code));
      const refreshCsrf = vi.fn(async () => {});
      const client = new HttpClient(fetcher, new RequestEpoch(), {
        csrfToken: () => 'token',
        expired: vi.fn(),
        refreshCsrf,
      });
      await expect(
        client.request('/api/records/Task', z.unknown(), { method: 'POST' }),
      ).rejects.toMatchObject({ code });
      expect(fetcher).toHaveBeenCalledTimes(code === 'CSRF_TOKEN_REJECTED' ? 2 : 1);
      expect(refreshCsrf).toHaveBeenCalledTimes(code === 'CSRF_TOKEN_REJECTED' ? 1 : 0);
    },
  );
  it.each(['logout', 'cancel'])('does not replay after %s during refresh', async (reason) => {
    const epoch = new RequestEpoch();
    const abort = new AbortController();
    const fetcher = vi.fn(async () => rejected());
    const client = new HttpClient(fetcher, epoch, {
      csrfToken: () => 'token',
      expired: vi.fn(),
      refreshCsrf: async () => {
        if (reason === 'logout') epoch.advance();
        else abort.abort();
      },
    });
    await expect(
      client.request('/api/records/Task', z.unknown(), { method: 'POST', signal: abort.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('coalesces concurrent refreshes and rejects a changed cookie identity', async () => {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cache.setQueryData(['session'], response);
    const request = vi.fn().mockResolvedValue({ ...response, csrfToken: 'new' });
    const coordinator = new SessionCoordinator(new AuthApi({ request }), cache, new RequestEpoch());
    await Promise.all([coordinator.refreshCsrf('csrf'), coordinator.refreshCsrf('csrf')]);
    await coordinator.refreshCsrf('csrf');
    expect(request).toHaveBeenCalledOnce();
    request.mockResolvedValue({ ...response, user: { ...response.user, id: 'other' } });
    await expect(coordinator.refreshCsrf('new')).rejects.toMatchObject({ name: 'AbortError' });
    expect(coordinator.current()).toEqual({ authenticated: false });
    cache.clear();
  });
  it('reuses the established session after the former navigation TTL', async () => {
    const cache = new QueryClient();
    cache.setQueryData(['session'], response, { updatedAt: Date.now() - 60000 });
    const request = vi.fn();
    const coordinator = new SessionCoordinator(new AuthApi({ request }), cache, new RequestEpoch());
    expect(await coordinator.ensure()).toEqual(response);
    expect(request).not.toHaveBeenCalled();
    cache.clear();
  });
  it('sends raw files with the same CSRF and cancellation boundary', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      json({ ok: true }),
    );
    const epoch = new RequestEpoch();
    const client = new HttpClient(fetcher, epoch, { csrfToken: () => 'token', expired: vi.fn() });
    const body = new Blob(['binary']);
    await client.request(
      '/api/collaboration/Task/attachments/upload?filename=a',
      z.object({ ok: z.boolean() }),
      {
        method: 'POST',
        rawBody: body,
      },
    );
    const init = fetcher.mock.calls[0]?.[1];
    expect(init?.body).toBe(body);
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/octet-stream');
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('token');
    epoch.advance();
    expect(init?.signal?.aborted).toBe(true);
  });
  it('decodes binary downloads and rejects a body completed after logout', async () => {
    const epoch = new RequestEpoch();
    const incoming = new Response('binary', {
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    const client = new HttpClient(async () => incoming, epoch, {
      csrfToken: () => undefined,
      expired: vi.fn(),
    });
    const result = await client.request(
      '/api/collaboration/Task/attachments/id/download',
      z.instanceof(Blob),
      { responseType: 'blob' },
    );
    expect(await result.text()).toBe('binary');
    const delayed = new Response('', { headers: { 'Content-Type': 'application/octet-stream' } });
    vi.spyOn(delayed, 'blob').mockImplementation(async () => {
      epoch.advance();
      return new Blob(['private']);
    });
    const stale = new HttpClient(async () => delayed, epoch, {
      csrfToken: () => undefined,
      expired: vi.fn(),
    });
    await expect(
      stale.request('/api/collaboration/Task/attachments/id/download', z.instanceof(Blob), {
        responseType: 'blob',
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('accepts the real generic User envelope', () => {
    const result = sessionSchema.parse(response);
    expect(result.authenticated).toBe(true);
    if (result.authenticated) expect(result.user.values['displayName']).toBe('Admin');
  });
  it('rejects the old flat User contract', () => {
    expect(() =>
      sessionSchema.parse({ ...response, user: { id: uuid, displayName: 'Admin' } }),
    ).toThrow();
  });
  it('POST attaches CSRF without storing bearer credentials', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      json({ ok: true }),
    );
    const client = new HttpClient(fetcher, new RequestEpoch(), {
      csrfToken: () => 'token',
      expired: vi.fn(),
    });
    await client.request('/api/records/Task/query', z.object({ ok: z.boolean() }), {
      method: 'POST',
      body: {},
    });
    const init = fetcher.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('token');
    expect(init?.credentials).toBe('same-origin');
    expect(new Headers(init?.headers).has('Authorization')).toBe(false);
  });
  it('does not send a mutation without a session CSRF token', async () => {
    const fetcher = vi.fn();
    const client = new HttpClient(fetcher, new RequestEpoch(), {
      csrfToken: () => undefined,
      expired: vi.fn(),
    });
    await expect(
      client.request('/api/records/Task', z.unknown(), { method: 'POST', body: {} }),
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('rejects a late response across logout', async () => {
    const epoch = new RequestEpoch();
    let finish: (response: Response) => void = () => {};
    const fetcher = () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      });
    const client = new HttpClient(fetcher, epoch, { csrfToken: () => undefined, expired: vi.fn() });
    const pending = client.request('/api/auth/session', z.unknown(), { authentication: 'public' });
    epoch.advance();
    finish(json(response));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('preserves cancellation after headers arrive while reading the JSON body', async () => {
    const canceled = new DOMException('Read cancelled', 'AbortError');
    const incoming = json({ items: [] });
    vi.spyOn(incoming, 'json').mockRejectedValue(canceled);
    const client = new HttpClient(async () => incoming, new RequestEpoch(), {
      csrfToken: () => undefined,
      expired: vi.fn(),
    });
    await expect(client.request('/api/records/Task', z.unknown())).rejects.toBe(canceled);
  });
  it('still rejects an invalid JSON body as a response contract error', async () => {
    const incoming = json({ items: [] });
    vi.spyOn(incoming, 'json').mockRejectedValue(new SyntaxError('Invalid JSON'));
    const client = new HttpClient(async () => incoming, new RequestEpoch(), {
      csrfToken: () => undefined,
      expired: vi.fn(),
    });
    await expect(client.request('/api/records/Task', z.unknown())).rejects.toMatchObject({
      name: 'ContractError',
    });
  });
  it('preserves the classified server failure and correlation ID', async () => {
    const error = {
      code: 'MODEL_VERSION_CONFLICT',
      message: 'Model revision differs',
      correlationId: 'request-123',
      humanCode: 'W302',
      title: 'Model changed',
      description: 'Refresh metadata before saving.',
      severity: 'warning',
    };
    const client = new HttpClient(async () => json({ error }, 409), new RequestEpoch(), {
      csrfToken: () => undefined,
      expired: vi.fn(),
    });
    await expect(client.request('/api/records/Task', z.unknown())).rejects.toMatchObject({
      code: error.code,
      correlationId: error.correlationId,
      presentation: {
        humanCode: error.humanCode,
        title: error.title,
        description: error.description,
        severity: error.severity,
      },
    });
  });
  it('rejects an error envelope without the installed public classification contract', async () => {
    const client = new HttpClient(
      async () => json({ error: { code: 'CONFLICT', message: 'Old response' } }, 409),
      new RequestEpoch(),
      { csrfToken: () => undefined, expired: vi.fn() },
    );
    await expect(client.request('/api/records/Task', z.unknown())).rejects.toMatchObject({
      name: 'ContractError',
    });
  });
  it('publishes authentication changes into exactly one Query cache', async () => {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const epoch = new RequestEpoch();
    const coordinatorRef: { current?: SessionCoordinator } = {};
    const client = new HttpClient(
      async (path) =>
        String(path).endsWith('logout') ? new Response(null, { status: 204 }) : json(response),
      epoch,
      {
        csrfToken: () => coordinatorRef.current?.csrfToken(),
        expired: () => coordinatorRef.current?.expire(),
      },
    );
    const coordinator = new SessionCoordinator(new AuthApi(client), cache, epoch);
    coordinatorRef.current = coordinator;
    await coordinator.login('admin@example.invalid', 'not-a-real-password');
    expect(coordinator.current()?.authenticated).toBe(true);
    cache.setQueryData(['records', 'secret'], [1]);
    await coordinator.logout();
    expect(coordinator.current()).toEqual({ authenticated: false });
    expect(cache.getQueryData(['records', 'secret'])).toBeUndefined();
    cache.clear();
  });
  it.each([
    'https://outside.invalid',
    '//outside.invalid',
    '/%2foutside.invalid',
    '/%255coutside.invalid',
    '/login',
    '/x%00',
  ])('rejects unsafe redirect %s', (value) => expect(safeReturn(value)).toBe('/'));
  it('preserves internal deep links', () =>
    expect(safeReturn('/o/Task/42?view=calendar')).toBe('/o/Task/42?view=calendar'));
});
