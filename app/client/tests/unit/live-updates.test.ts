// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/vue-query';
import { LiveUpdates, type LiveTraceEvent } from '@core/runtime/live-updates';
import { writeFileSync } from 'node:fs';
import { invalidateRecords } from '@core/query/invalidation';
import type { AuthenticatedSession } from '@core/auth/contracts';
import { FieldEditing } from '@core/fields/field-editing';
import { FieldHighlights } from '@core/fields/field-highlight';
import type { RecordEnvelope } from '@core/records/contracts';
import { relationPreviewDisplayOnly } from '@core/records/record-cache';

class Socket {
  send = vi.fn();
  static instances: Socket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = Socket.CONNECTING;
  closeCode?: number;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  constructor() {
    Socket.instances.push(this);
  }
  frame(
    type: string,
    sequence: number,
    records?: Record<string, string[] | null>,
    relations?: Record<string, string[] | null>,
  ) {
    if (this.readyState === Socket.CONNECTING) {
      this.readyState = Socket.OPEN;
      this.onopen?.();
    }
    this.onmessage?.({ data: JSON.stringify({ type, sequence, records, relations }) });
  }
  close(code = 1005) {
    if (this.readyState === Socket.CLOSED) return;
    this.readyState = Socket.CLOSED;
    this.closeCode = code;
    this.onclose?.({ code });
  }
}
let live: LiveUpdates;
let cache: QueryClient;
afterEach(() => {
  live?.stop();
  cache?.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const authenticated: AuthenticatedSession = {
  authenticated: true,
  csrfToken: 'csrf',
  expiresAt: '',
  user: {
    objectKey: 'User',
    id: crypto.randomUUID(),
    version: 1,
    values: {},
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  },
};
function preparedSetup(trace?: (event: LiveTraceEvent) => void) {
  vi.useFakeTimers();
  Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  cache = new QueryClient();
  live = new LiveUpdates(
    cache,
    { current: () => authenticated, expire: vi.fn() },
    undefined,
    trace,
  );
  const ready = live.prepare();
  return { ready, socket: Socket.instances[0]! };
}

it.each(['preferences', 'navigation', 'translations'])(
  'fences an initial %s response after publication',
  async (namespace) => {
    const { ready, socket } = preparedSetup();
    socket.frame('connected', 0);
    await ready;
    const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
      if (read.mock.calls.length > 1) return Promise.resolve({ version: 2 });
      return new Promise<{ version: number }>((resolve) => {
        signal.addEventListener('abort', () => resolve({ version: 1 }));
      });
    });
    const observer = new QueryObserver(cache, {
      queryKey: [namespace],
      queryFn: read,
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => {});
    socket.frame(namespace === 'translations' ? 'metadata.changed' : `${namespace}.changed`, 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(cache.getQueryData([namespace])).toEqual({ version: 2 });
    stop();
  },
);

it('refreshes preferences while a record response remains pending', async () => {
  const { ready, socket } = preparedSetup();
  socket.frame('connected', 0);
  await ready;
  cache.setQueryData(['records', 'Task', 'page'], { items: [] });
  let finish!: (value: object) => void;
  const record = new QueryObserver(cache, {
    queryKey: ['records', 'Task', 'page'],
    staleTime: Infinity,
    queryFn: () =>
      new Promise<object>((resolve) => {
        finish = resolve;
      }),
  });
  const stopRecord = record.subscribe(() => {});
  cache.setQueryData(['preferences'], { version: 1 });
  const read = vi.fn(async () => ({ version: 2 }));
  const preferences = new QueryObserver(cache, {
    queryKey: ['preferences'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stopPreferences = preferences.subscribe(() => {});
  socket.frame('records.changed', 1, { Task: null });
  await vi.advanceTimersByTimeAsync(100);
  socket.frame('preferences.changed', 2);
  await vi.advanceTimersByTimeAsync(100);
  expect(cache.getQueryData(['preferences'])).toEqual({ version: 2 });
  expect(cache.getQueryState(['records', 'Task', 'page'])?.fetchStatus).toBe('fetching');
  finish({ items: [] });
  await vi.advanceTimersByTimeAsync(100);
  stopRecord();
  stopPreferences();
});

it('covers a newly visited object before starting its first read', async () => {
  const { ready, socket } = preparedSetup();
  socket.send.mockImplementation((raw: string) => {
    const request = JSON.parse(raw) as { objects: string[] | null };
    socket.onmessage?.({
      data: JSON.stringify({ type: 'records.subscribed', objects: request.objects }),
    });
  });
  socket.frame('connected', 0);
  await ready;
  cache.setQueryData(['records', 'Task', 'page'], { items: [] });
  const task = new QueryObserver(cache, {
    queryKey: ['records', 'Task', 'page'],
    staleTime: Infinity,
  });
  const stopTask = task.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(100);
  const prepared = live.prepareObject('Other');
  await vi.advanceTimersByTimeAsync(100);
  await prepared;
  const read = vi.fn(async () => ({ items: [] }));
  const other = new QueryObserver(cache, {
    queryKey: ['records', 'Other', 'page'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stopOther = other.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(200);
  expect(read).toHaveBeenCalledOnce();
  expect(JSON.parse(socket.send.mock.lastCall![0]).objects).toEqual(['Other', 'Task']);
  stopTask();
  stopOther();
});

it('does not narrow the initial subscription while a slow first page reveals relation dependencies', async () => {
  const { ready, socket } = preparedSetup();
  socket.send.mockImplementation((raw: string) => {
    const request = JSON.parse(raw) as { type: string; objects: string[] | null };
    if (request.type === 'records.subscribe')
      socket.onmessage?.({
        data: JSON.stringify({ type: 'records.subscribed', objects: request.objects }),
      });
  });
  socket.frame('connected', 0);
  await ready;
  await vi.advanceTimersByTimeAsync(50);
  expect(JSON.parse(socket.send.mock.lastCall![0]).objects).toBeNull();
  let finish!: (value: object) => void;
  const read = vi.fn(
    () =>
      new Promise<object>((resolve) => {
        finish = resolve;
      }),
  );
  const observer = new QueryObserver(cache, {
    queryKey: ['records', 'Task', 'page'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(100);
  expect(JSON.parse(socket.send.mock.lastCall![0]).objects).toBeNull();
  finish({
    items: [
      {
        objectKey: 'Task',
        id: 'one',
        relationPreviews: { payments: { dependencies: ['Payment'], items: [] } },
      },
    ],
  });
  await vi.advanceTimersByTimeAsync(200);
  expect(JSON.parse(socket.send.mock.lastCall![0]).objects).toEqual(['Payment', 'Task']);
  expect(read).toHaveBeenCalledOnce();
  stop();
});

it('ignores its already applied preference revision but refreshes new or unknown revisions', async () => {
  const { socket, invalidate } = await setup();
  cache.setQueryData(['preferences'], { version: 7, values: {} });
  socket.onmessage?.({
    data: JSON.stringify({ type: 'preferences.changed', sequence: 1, preferenceVersion: 7 }),
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate).not.toHaveBeenCalled();
  socket.onmessage?.({
    data: JSON.stringify({ type: 'preferences.changed', sequence: 2, preferenceVersion: 8 }),
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate).toHaveBeenCalledOnce();
  socket.frame('preferences.changed', 3);
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate).toHaveBeenCalledTimes(2);
});

it('records a payload-free causal recovery trace and preserves a late mutation', async () => {
  const trace: LiveTraceEvent[] = [];
  const requests: {
    method: string;
    route: string;
    optionKey: string;
    offset: number;
    initiator: string;
    started: number;
    finished?: number;
  }[] = [];
  const { ready, socket } = preparedSetup((event) => trace.push(event));
  trace.push({ at: Date.now(), event: 'action', reason: 'open-table' });
  await vi.advanceTimersByTimeAsync(351);
  await ready;
  let version = 1;
  let hold = false;
  let release: (() => void) | undefined;
  const read = vi.fn(async () => {
    const request = {
      method: 'POST',
      route: '/api/views/Fixture/kanban/query',
      optionKey: 'todo',
      offset: 0,
      initiator: 'QueryObserver',
      started: Date.now(),
      finished: undefined as number | undefined,
    };
    requests.push(request);
    const snapshot = version;
    if (hold) {
      hold = false;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    request.finished = Date.now();
    return snapshot;
  });
  const observer = new QueryObserver(cache, {
    queryKey: ['records', 'Fixture'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(0);
  socket.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  socket.frame('preferences.changed', 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  socket.frame('records.changed', 2, { Fixture: ['one'] }, {});
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(3);
  socket.frame('records.changed', 4, { Fixture: ['one'] }, {});
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(4);
  for (const [sequence, reason] of [
    [5, 'listener-connected'],
    [6, 'queue-overflow'],
  ] as const) {
    socket.onmessage?.({ data: JSON.stringify({ type: 'resync', sequence, reason }) });
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(read).toHaveBeenCalledTimes(6);
  socket.close(1006);
  await vi.advanceTimersByTimeAsync(5000);
  const resumed = Socket.instances[1]!;
  resumed.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(7);
  hold = true;
  resumed.frame('records.changed', 1, { Fixture: ['one'] }, {});
  await vi.advanceTimersByTimeAsync(100);
  version = 2;
  trace.push({ at: Date.now(), event: 'action', reason: 'late-mutation' });
  resumed.frame('records.changed', 2, { Fixture: ['one'] }, {});
  release?.();
  await vi.advanceTimersByTimeAsync(200);
  expect(read).toHaveBeenCalledTimes(9);
  expect(observer.getCurrentResult().data).toBe(2);
  resumed.frame('metadata.changed', 3);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(10);
  expect(trace.filter((event) => event.event === 'reconcile').map((event) => event.reason)).toEqual(
    [
      'initial-preparation-expired',
      'sequence-gap',
      'listener-connected',
      'queue-overflow',
      'socket-reconnected',
    ],
  );
  const output = process.env['MP_CRM_LIVE_TRACE_PATH'];
  if (output)
    writeFileSync(
      output,
      JSON.stringify(
        {
          sourceRevision: process.env['MP_CRM_TRACE_REVISION'],
          evidence:
            'Current client runtime with synthetic WebSocket/QueryObserver transport, not historical or production network evidence',
          trace,
          requests,
        },
        null,
        2,
      ),
    );
  stop();
});

it.each(['http-first', 'websocket-first'])(
  'deduplicates exact committed record scopes %s',
  async (order) => {
    const { ready, socket } = preparedSetup();
    socket.frame('connected', 0);
    await ready;
    const read = vi.fn(async () => 'current');
    const observer = new QueryObserver(cache, {
      queryKey: ['records', 'Task'],
      queryFn: read,
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const receipt = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const http = () => invalidateRecords(cache, { Task: ['a'] }, {}, undefined, [receipt]);
    const websocket = async () => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'records.changed',
          sequence: 1,
          records: { Task: ['a'] },
          relations: {},
          commitIds: [receipt],
        }),
      });
      await vi.advanceTimersByTimeAsync(100);
    };
    if (order === 'http-first') {
      await http();
      await websocket();
    } else {
      await websocket();
      await http();
    }
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  },
);
it('retains visited subscriptions and refreshes inactive views only after a real change', async () => {
  const { ready, socket } = preparedSetup();
  socket.frame('connected', 0);
  await ready;
  let value = 'before';
  const read = vi.fn(async () => value);
  const observer = new QueryObserver(cache, {
    queryKey: ['records', 'Task'],
    queryFn: read,
    staleTime: Infinity,
  });
  const acknowledge = (objects: string[]) =>
    socket.onmessage?.({ data: JSON.stringify({ type: 'records.subscribed', objects }) });
  let stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(50);
  expect(JSON.parse(socket.send.mock.lastCall![0])).toEqual({
    type: 'records.subscribe',
    objects: ['Task'],
  });
  acknowledge(['Task']);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledOnce();
  stop();
  await vi.advanceTimersByTimeAsync(50);
  expect(JSON.parse(socket.send.mock.lastCall![0])).toEqual({
    type: 'records.subscribe',
    objects: ['Task'],
  });
  stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledOnce();
  stop();
  value = 'changed while inactive';
  socket.frame('records.changed', 1, { Task: ['one'] }, {});
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledOnce();
  stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(50);
  acknowledge(['Task']);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(cache.getQueryData(['records', 'Task'])).toBe(value);
  stop();
});
it('subscribes before protected reads without an initial duplicate, but resync and reconnect still reconcile', async () => {
  const { ready, socket } = preparedSetup();
  socket.frame('connected', 0);
  await ready;
  const read = vi.fn(async () => 'protected after subscription');
  const observer = new QueryObserver(cache, {
    queryKey: ['records', 'Task'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledOnce();
  socket.frame('resync', 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  socket.close(1006);
  await vi.advanceTimersByTimeAsync(5000);
  Socket.instances[1]!.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(3);
  stop();
});
it.each([false, true])(
  'reconciles only early App reads (pending: %s), not new protected reads',
  async (pending) => {
    const { ready, socket } = preparedSetup();
    let finishOld!: (value: string) => void;
    const early = vi
      .fn()
      .mockImplementationOnce(() =>
        pending
          ? new Promise<string>((resolve) => {
              finishOld = resolve;
            })
          : Promise.resolve('early old'),
      )
      .mockResolvedValue('early current');
    const observer = new QueryObserver(cache, {
      queryKey: ['preferences', 'ui'],
      queryFn: early,
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    socket.frame('connected', 10);
    await ready;
    const protectedRead = vi.fn(async () => 'new');
    const row = new QueryObserver(cache, {
      queryKey: ['records', 'Task'],
      queryFn: protectedRead,
      staleTime: Infinity,
    });
    const stopRow = row.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(early).toHaveBeenCalledTimes(2);
    expect(protectedRead).toHaveBeenCalledOnce();
    expect(observer.getCurrentResult().data).toBe('early current');
    if (pending) finishOld('obsolete');
    await vi.advanceTimersByTimeAsync(100);
    expect(observer.getCurrentResult().data).toBe('early current');
    stop();
    stopRow();
  },
);
it('uses full reconciliation when the bounded preparation times out', async () => {
  const { ready, socket } = preparedSetup();
  await vi.advanceTimersByTimeAsync(350);
  await ready;
  const read = vi.fn(async () => 'before handshake');
  const observer = new QueryObserver(cache, {
    queryKey: ['records', 'Task'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledOnce();
  socket.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  stop();
});
it('releases initial preparation on logout without leaving a timeout or accepting the old socket', async () => {
  const { ready, socket } = preparedSetup();
  const done = vi.fn();
  void ready.then(done);
  live.stop();
  await Promise.resolve();
  expect(done).toHaveBeenCalledOnce();
  socket.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(10000);
  expect(Socket.instances).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});
it('passes known-empty relation scopes without invalidating untouched anchor memberships', async () => {
  const { socket, invalidate } = await setup();
  const relation = [
    'records',
    'relation',
    { anchor: { objectKey: 'Task', recordId: 'a' }, descriptor: { relatedObjects: ['Contact'] } },
  ];
  cache.setQueryData(relation, {});
  cache.setQueryData(['records', 'Task', 'one', 'a'], {});
  socket.frame('records.changed', 1, { Task: ['a'] }, {});
  await vi.advanceTimersByTimeAsync(100);
  const recordTargets = invalidate.mock.calls
    .flatMap(([options]) => matchingQueryKeys(options))
    .filter(([domain]) => domain === 'records');
  expect(recordTargets).toEqual([['records', 'Task', 'one', 'a']]);
});
function matchingQueryKeys(options: Parameters<QueryClient['invalidateQueries']>[0]) {
  const filters = typeof options === 'function' ? options() : options;
  return cache
    .getQueryCache()
    .findAll(filters)
    .map((query) => query.queryKey);
}
async function setup() {
  vi.useFakeTimers();
  Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  cache = new QueryClient();
  const invalidate = vi.spyOn(cache, 'invalidateQueries').mockResolvedValue();
  const session = { current: () => undefined, expire: vi.fn() };
  live = new LiveUpdates(cache, session);
  live.start();
  const socket = Socket.instances[0]!;
  socket.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  invalidate.mockClear();
  return { socket, invalidate, session };
}
it('refreshes only colors for cached pages after a table coloring announcement', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const changedId = '00000000-0000-4000-8000-000000000002';
  const clearedId = '00000000-0000-4000-8000-000000000003';
  const row = {
    objectKey: 'Task',
    id,
    version: 3,
    values: { name: 'Current' },
    presentationColor: '#aaaaaa',
  };
  const newer = { ...row, id: changedId, version: 5 };
  const cleared = {
    ...row,
    id: clearedId,
    presentationRules: [{ color: '#aaaaaa', condition: true }],
  };
  const { socket, invalidate } = await setup();
  const key = ['records', 'Task', 'page'];
  const layout = { columns: ['name'] };
  cache.setQueryData(key, {
    items: [row, newer, cleared],
    layout,
    total: 40,
    selectionDependencies: ['name'],
  });
  cache.setQueryData(['records', 'Task', 'widget-table'], { items: [row] });
  const unrelated = ['records', 'Contact', 'page'];
  cache.setQueryData(unrelated, { items: [{ ...row, objectKey: 'Contact' }] });
  const existing = cache.getQueryData<{
    items: (typeof cleared)[];
    layout: typeof layout;
    selectionDependencies: string[] | null;
  }>(key)!;
  const unrelatedPage = cache.getQueryData(unrelated);

  const event = JSON.stringify({
    type: 'presentation.changed',
    sequence: 1,
    resources: ['objects/Task/views/table-coloring'],
  });
  socket.onmessage?.({ data: event });
  socket.onmessage?.({ data: event.replace('"sequence":1', '"sequence":2') });
  await vi.advanceTimersByTimeAsync(100);

  const outbound = socket.send.mock.calls.map(([message]) => JSON.parse(message));
  const requests = outbound.filter((frame) => frame.type === 'table-colors.read');
  expect(requests).toEqual([
    {
      type: 'table-colors.read',
      requestId: expect.any(String),
      objectKey: 'Task',
      ids: [id, changedId, clearedId],
    },
  ]);
  socket.onmessage?.({
    data: JSON.stringify({
      type: 'table-colors.result',
      requestId: requests[0].requestId,
      items: [
        { id, version: 3, presentationColor: '#112233' },
        { id: changedId, version: 4, presentationColor: null },
        { id: clearedId, version: 3, presentationColor: null, presentationRules: [] },
      ],
    }),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(invalidate.mock.calls.map(([filter]) => filter)).toEqual([
    { queryKey: ['configuration', 'export'], refetchType: 'none' },
    expect.objectContaining({ queryKey: ['configuration', 'table-coloring'], refetchType: 'none' }),
  ]);
  const updated = cache.getQueryData<typeof existing>(key)!;
  expect(updated.items[0]?.presentationColor).toBe('#112233');
  expect(updated.items[0]?.values).toBe(existing.items[0]?.values);
  expect(updated.items[1]).toBe(existing.items[1]);
  expect(updated.items[2]?.presentationColor).toBeUndefined();
  expect(updated.items[2]?.presentationRules).toBeUndefined();
  expect(updated.selectionDependencies).toBeNull();
  expect(updated.layout).toBe(existing.layout);
  expect(cache.getQueryData(unrelated)).toBe(unrelatedPage);
  expect(cache.getQueryData(['records', 'Task', 'widget-table'])).toMatchObject({
    items: [{ id, presentationColor: '#112233' }],
  });
});
it('coalesces a burst into one cache refresh without sending drafts or polling', async () => {
  const { socket, invalidate } = await setup();
  for (let sequence = 1; sequence <= 30; sequence++) socket.frame('records.changed', sequence);
  await vi.advanceTimersByTimeAsync(99);
  expect(invalidate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(
    invalidate.mock.calls.map(
      ([options]) => (typeof options === 'function' ? options() : options)?.queryKey,
    ),
  ).toEqual([['records'], ['operations']]);
  await vi.advanceTimersByTimeAsync(10000);
  expect(invalidate).toHaveBeenCalledTimes(2);
});
it('retains one trailing refresh when another change arrives during a read', async () => {
  const { socket, invalidate } = await setup();
  const key = ['records', 'Task', 'page'];
  cache.setQueryData(key, {});
  const [pageKey] = matchingQueryKeys({ queryKey: key, exact: true });
  expect(pageKey).toEqual(key);
  const targetsPage = (options: Parameters<QueryClient['invalidateQueries']>[0]) =>
    matchingQueryKeys(options).some((queryKey) => queryKey === pageKey);
  let finish!: () => void;
  let reads = 0;
  invalidate.mockImplementation((options) => {
    if (targetsPage(options) && ++reads === 1)
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    return Promise.resolve();
  });
  socket.frame('records.changed', 1);
  await vi.advanceTimersByTimeAsync(100);
  socket.frame('records.changed', 2);
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate.mock.calls.filter(([options]) => targetsPage(options))).toHaveLength(1);
  finish();
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate.mock.calls.filter(([options]) => targetsPage(options))).toHaveLength(2);
});
it('accumulates hidden-tab changes and catches up once when visible', async () => {
  const { socket, invalidate } = await setup();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  socket.frame('records.changed', 1);
  socket.frame('operations.changed', 2);
  await vi.advanceTimersByTimeAsync(5000);
  expect(invalidate).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(0);
  expect(
    invalidate.mock.calls.filter(
      ([options]) =>
        (typeof options === 'function' ? options() : options)?.queryKey?.[0] === 'records',
    ),
  ).toHaveLength(1);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['operations'] });
});
it('resynchronizes gaps and reconnects, and stops on expired authorization', async () => {
  const { socket, invalidate, session } = await setup();
  socket.frame('records.changed', 1);
  socket.frame('records.changed', 4);
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['identity'] }, { cancelRefetch: false });
  invalidate.mockClear();
  socket.close(1006);
  await vi.advanceTimersByTimeAsync(5000);
  const reconnected = Socket.instances[1]!;
  reconnected.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['metadata'] }, { cancelRefetch: false });
  reconnected.close(1008);
  expect(session.expire).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10000);
  expect(Socket.instances).toHaveLength(2);
});

it('recovers early on online and ignores callbacks from the retired socket', async () => {
  const { socket, invalidate, session } = await setup();
  socket.close(1013);
  socket.frame('metadata.changed', 1);
  await vi.advanceTimersByTimeAsync(4999);
  expect(Socket.instances).toHaveLength(1);
  expect(invalidate).not.toHaveBeenCalled();

  window.dispatchEvent(new Event('online'));
  expect(Socket.instances).toHaveLength(2);
  Socket.instances[1]!.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  invalidate.mockClear();

  socket.frame('metadata.changed', 99);
  socket.onclose?.({ code: 1008 });
  await vi.advanceTimersByTimeAsync(5000);
  expect(Socket.instances).toHaveLength(2);
  expect(session.expire).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
});

it('closes an open socket without sending a status code or scheduling reconnect', async () => {
  const { socket, session } = await setup();
  live.stop();
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(socket.closeCode).toBe(1005);
  expect(Socket.instances).toHaveLength(1);
  expect(session.expire).not.toHaveBeenCalled();
});

it('merges scoped websocket frames and ignores an authorized empty scope', async () => {
  const { socket, invalidate } = await setup();
  socket.frame('records.changed', 1, {});
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate).not.toHaveBeenCalled();
  socket.frame('records.changed', 2, { Task: ['a'] });
  socket.frame('records.changed', 3, { Task: ['b'] });
  await vi.advanceTimersByTimeAsync(100);
  const options = invalidate.mock.calls[0]![0];
  const filters = typeof options === 'function' ? options() : options;
  expect(filters?.predicate).toBeTypeOf('function');
  for (const id of ['a', 'b', 'c']) cache.setQueryData(['records', 'Task', 'one', id], {});
  const matches = cache
    .getQueryCache()
    .findAll(filters)
    .map((query) => query.queryKey[3]);
  expect(matches).toEqual(['a', 'b']);
});

it('refreshes preferences on a backend notification and after reconnect', async () => {
  const { socket, invalidate } = await setup();
  socket.frame('preferences.changed', 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['preferences'] }, { cancelRefetch: false });
  expect(invalidate).toHaveBeenCalledTimes(1);
  socket.close(1006);
  await vi.advanceTimersByTimeAsync(5000);
  Socket.instances[1]!.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  expect(
    invalidate.mock.calls.filter(
      ([options]) =>
        (typeof options === 'function' ? options() : options)?.queryKey?.[0] === 'preferences',
    ),
  ).toHaveLength(2);
});

it('applies personal and global view settings even in background tabs', async () => {
  const { socket, invalidate } = await setup();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  socket.frame('preferences.changed', 1);
  socket.frame('metadata.changed', 2);
  await vi.advanceTimersByTimeAsync(100);
  for (const key of ['preferences', 'metadata'])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: [key] }, { cancelRefetch: false });
});

it.each([false, true])(
  'reconciles the first subscription with HTTP (initial request pending: %s)',
  async (pending) => {
    vi.useFakeTimers();
    Socket.instances = [];
    vi.stubGlobal('WebSocket', Socket);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    cache = new QueryClient();
    let finishOld!: (value: string) => void;
    const read = vi
      .fn()
      .mockImplementationOnce(() =>
        pending
          ? new Promise<string>((resolve) => {
              finishOld = resolve;
            })
          : Promise.resolve('before subscription'),
      )
      .mockResolvedValue('after subscription');
    const observer = new QueryObserver(cache, {
      queryKey: ['records', 'Task'],
      queryFn: read,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    live = new LiveUpdates(cache, { current: () => undefined, expire: vi.fn() });
    live.start();
    Socket.instances[0]!.frame('connected', 12);
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().data).toBe('after subscription');
    if (pending) finishOld('obsolete HTTP response');
    await vi.advanceTimersByTimeAsync(10000);
    expect(observer.getCurrentResult().data).toBe('after subscription');
    expect(read).toHaveBeenCalledTimes(2);
    unsubscribe();
  },
);

it('reloads a layout after publication even when its initial HTTP read is pending', async () => {
  const { socket, invalidate } = await setup();
  invalidate.mockRestore();
  let finishOld!: (value: string) => void;
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishOld = resolve;
        }),
    )
    .mockResolvedValue('published tabs');
  const observer = new QueryObserver(cache, {
    queryKey: ['metadata', 'layout', 'Task', 'detail'],
    queryFn: read,
    staleTime: Infinity,
  });
  const unsubscribe = observer.subscribe(() => {});
  socket.frame('metadata.changed', 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(observer.getCurrentResult().data).toBe('published tabs');
  finishOld('old tabs');
  await vi.advanceTimersByTimeAsync(100);
  expect(observer.getCurrentResult().data).toBe('published tabs');
  unsubscribe();
});

it.each([false, true])(
  'refreshes published pipeline graph and labels in another browser (background: %s)',
  async (hidden) => {
    const { ready, socket } = preparedSetup();
    socket.frame('connected', 0);
    await ready;
    let published = {
      revision: 1,
      stages: [{ id: 'stage', label: 'Before' }],
      transitions: [{ id: 'transition', from: 'stage', to: 'success' }],
    };
    const read = vi.fn(async () => published);
    const pipeline = new QueryObserver(cache, {
      queryKey: ['pipelines', 'Task'],
      queryFn: read,
      staleTime: Infinity,
    });
    const recordsRead = vi.fn(async () => ({ items: [] }));
    const records = new QueryObserver(cache, {
      queryKey: ['records', 'Unrelated', 'page'],
      queryFn: recordsRead,
      staleTime: Infinity,
    });
    const stop = pipeline.subscribe(() => {});
    const stopRecords = records.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    expect(recordsRead).toHaveBeenCalledOnce();
    socket.frame('records.changed', 1, { Task: ['one'] }, {});
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledOnce();
    expect(recordsRead).toHaveBeenCalledOnce();

    published = {
      revision: 2,
      stages: [{ id: 'stage', label: 'Published label' }],
      transitions: [{ id: 'new-transition', from: 'stage', to: 'failure' }],
    };
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
    socket.frame('metadata.changed', 2);
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(pipeline.getCurrentResult().data).toEqual(published);
    // Metadata publications already reconcile all record projections once.
    expect(recordsRead).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(recordsRead).toHaveBeenCalledTimes(2);
    stop();
    stopRecords();
  },
);

it('discards an initial pipeline response begun before a metadata publication', async () => {
  const { ready, socket } = preparedSetup();
  socket.frame('connected', 0);
  await ready;
  let finishOld!: (value: object) => void;
  const published = { revision: 2, stages: [{ id: 'stage', label: 'Published' }] };
  const read = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<object>((resolve) => {
          finishOld = resolve;
        }),
    )
    .mockResolvedValue(published);
  const observer = new QueryObserver(cache, {
    queryKey: ['pipelines', 'Task'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  socket.frame('metadata.changed', 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(observer.getCurrentResult().data).toEqual(published);
  finishOld({ revision: 1, stages: [{ id: 'stage', label: 'Old' }] });
  await vi.advanceTimersByTimeAsync(100);
  expect(observer.getCurrentResult().data).toEqual(published);
  expect(read).toHaveBeenCalledTimes(2);
  stop();
});

it('reconciles cached pipeline configurations after a missed publication during reconnect', async () => {
  const { ready, socket } = preparedSetup();
  socket.frame('connected', 0);
  await ready;
  let revision = 1;
  const read = vi.fn(async () => ({ revision }));
  const observer = new QueryObserver(cache, {
    queryKey: ['pipelines', 'Task'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledOnce();
  socket.close(1006);
  revision = 2;
  await vi.advanceTimersByTimeAsync(5000);
  Socket.instances[1]!.frame('connected', 0);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(observer.getCurrentResult().data).toEqual({ revision: 2 });
  stop();
});

it('captures hydrated root dependencies before the committed target clears them, then refreshes once in the existing window', async () => {
  vi.useFakeTimers();
  Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  cache = new QueryClient();
  const editing = new FieldEditing(cache, new FieldHighlights());
  live = new LiveUpdates(cache, { current: () => authenticated, expire: vi.fn() }, editing);
  const ready = live.prepare();
  const socket = Socket.instances[0]!;
  socket.frame('connected', 0);
  await ready;
  const target: RecordEnvelope = {
    ...authenticated.user,
    objectKey: 'Payment',
    values: { name: 'Before' },
  };
  const root: RecordEnvelope = {
    ...target,
    objectKey: 'WorkItem',
    id: crypto.randomUUID(),
    relationPreviews: {
      payments: {
        items: [],
        total: 0,
        complete: true,
        atVersion: 1,
        policyRevision: 1,
        modelRevision: 'revision',
        dependencies: ['Payment'],
      },
    },
  };
  const rootKey = ['records', root.objectKey, 'one', root.id];
  cache.setQueryData(rootKey, root);
  cache.setQueryData(['records', target.objectKey, 'one', target.id], target);
  const read = vi.fn().mockResolvedValue(root);
  const observer = new QueryObserver(cache, {
    queryKey: rootKey,
    queryFn: read,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  socket.onmessage?.({
    data: JSON.stringify({
      type: 'records.changed',
      sequence: 1,
      records: { Payment: [target.id] },
      relations: {},
      fields: [
        {
          objectKey: target.objectKey,
          recordId: target.id,
          fieldKey: 'name',
          generation: 1,
          exclusive: null,
          revoked: [],
          editors: [],
          value: 'After',
          record: { ...target, version: 2, values: { name: 'After' } },
        },
      ],
    }),
  });
  const retained = cache.getQueryData<RecordEnvelope>(rootKey)?.relationPreviews?.['payments'];
  expect(retained).toMatchObject({ items: [], dependencies: ['Payment'] });
  expect(retained && relationPreviewDisplayOnly(retained)).toBe(true);
  expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(10000);
  expect(read).toHaveBeenCalledOnce();
  stop();
});

it('keeps active projection dependencies subscribed while invalidation clears previews', async () => {
  const { ready, socket } = preparedSetup();
  socket.send.mockImplementation((wire: string) => {
    const frame = JSON.parse(wire);
    if (frame.type === 'records.subscribe')
      socket.onmessage?.({
        data: JSON.stringify({ type: 'records.subscribed', objects: frame.objects }),
      });
  });
  socket.frame('connected', 0);
  await ready;
  const read = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return {
      items: [
        {
          objectKey: 'Task',
          id: 'one',
          relationPreviews: {
            payments: { dependencies: ['Payment'], items: [] },
          },
        },
      ],
    };
  });
  const observer = new QueryObserver(cache, {
    queryKey: ['records', 'Task', 'page'],
    queryFn: read,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(1500);
  expect(read.mock.calls.length).toBeLessThanOrEqual(2);
  const settled = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1500);
  expect(read).toHaveBeenCalledTimes(settled);
  stop();
  await vi.advanceTimersByTimeAsync(50);
  expect(JSON.parse(socket.send.mock.lastCall![0])).toEqual({
    type: 'records.subscribe',
    objects: ['Payment', 'Task'],
  });
});

it('starts prepared preferences once after socket coverage instead of cancelling and repeating the GET', async () => {
  const { ready, socket } = preparedSetup();
  const request = vi.fn(async () => ({ version: 1, values: {} }));
  const observer = new QueryObserver(cache, {
    queryKey: ['preferences'],
    meta: { initialLivePrepared: true },
    queryFn: async ({ signal }) => {
      await live.prepare();
      signal.throwIfAborted();
      return request();
    },
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);
  await vi.advanceTimersByTimeAsync(100);
  expect(request).not.toHaveBeenCalled();
  socket.frame('connected', 0);
  await ready;
  await vi.advanceTimersByTimeAsync(300);
  expect(request).toHaveBeenCalledOnce();
  socket.frame('resync', 1);
  await vi.advanceTimersByTimeAsync(300);
  expect(request).toHaveBeenCalledTimes(2);
  stop();
});
