// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, inject, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, QueryObserver, VueQueryPlugin, type QueryKey } from '@tanstack/vue-query';
import { useRecordActions } from '@core/records/use-record-actions';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import { invalidateRecords } from '@core/query/invalidation';
import { recordQueryOwnedBy } from '@core/query/record-scopes';
import { ApiError } from '@core/http/errors';
import { LiveUpdates } from '@core/runtime/live-updates';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object, runtime } from './fixtures';

const notices = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('UTC'), locale: ref('ru') }),
}));

let view: VueWrapper;
let cache: QueryClient;
let live: LiveUpdates | undefined;
const stops: Array<() => void> = [];
afterEach(() => {
  live?.stop();
  live = undefined;
  view?.unmount();
  for (const stop of stops.splice(0)) stop();
  cache?.clear();
  notices.error.mockClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const row: RecordEnvelope = {
  objectKey: 'Test',
  id: 'removed',
  version: 1,
  values: { name: 'Saved' },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
};
const detail = ['records', 'Test', 'one', row.id];
const comments = ['records', 'Test', row.id, 'comments'];
const list = ['records', 'Test', 'page'];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function setup(remove: () => Promise<unknown>) {
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  let actions!: ReturnType<typeof useRecordActions>;
  const draft = defineComponent({
    setup() {
      const owner = inject(inlineDraftContext)!;
      owner.change('name', 'Unsaved local draft', true, {
        state: 'value',
        input: 'Unsaved local draft',
      });
      return () => h('input', { value: owner.get?.('name')?.value });
    },
  });
  const descriptor = { ...object([field()]), key: 'Test' };
  view = mount(
    defineComponent({
      setup() {
        actions = useRecordActions();
        return () => h(RecordDraftScope, { record: row, metadata: descriptor }, () => h(draft));
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: { delete: remove }, [fieldsPort as symbol]: runtime },
      },
    },
  );
  return actions;
}
function observe(key: QueryKey, read: (signal: AbortSignal) => Promise<unknown>) {
  cache.setQueryData(key, key === detail ? row : {});
  const observer = new QueryObserver(cache, {
    queryKey: key,
    staleTime: Infinity,
    retry: false,
    queryFn: ({ signal }) => read(signal),
  });
  const errors: unknown[] = [];
  stops.push(
    observer.subscribe((result) => {
      if (result.error) errors.push(result.error);
    }),
  );
  return { observer, errors };
}

it('retires owned reads after delete while refreshing lists and external relation dependencies', async () => {
  const actions = setup(async () => undefined);
  const gone = vi.fn(async () => {
    throw new ApiError(404, 'NOT_FOUND', 'Missing');
  });
  const reads = [
    detail,
    comments,
    ['records', 'Test', 'changes', row.id, 1],
    ['records', 'authors', 'Test', row.id],
    ['records', 'Test', 'pipeline', row.id],
    ['records', 'Test', row.id, 'feed'],
    ['records', 'Test', row.id, 'attachments'],
    [
      'records',
      'relation',
      {
        anchor: { objectKey: 'Test', recordId: row.id },
        descriptor: { relatedObjects: ['Target'] },
      },
      'value',
    ],
  ].map((key) => observe(key, gone));
  const listRead = vi.fn(async () => ({ items: [], total: 0 }));
  observe(list, listRead);
  const external = vi.fn(async () => ({ items: [], total: 0 }));
  const externalKey = [
    'records',
    'relation',
    {
      anchor: { objectKey: 'Other', recordId: 'alive' },
      descriptor: { relatedObjects: ['Test'] },
    },
  ];
  observe(externalKey, external);
  const other = vi.fn(async () => ({}));
  const otherKey = ['records', 'Test', 'one', 'other'];
  observe(otherKey, other);
  expect(await actions.remove(row, 'model')).toBe(true);
  expect(gone).not.toHaveBeenCalled();
  expect(reads.flatMap((read) => read.errors)).toEqual([]);
  expect(listRead).toHaveBeenCalledOnce();
  expect(external).toHaveBeenCalledOnce();
  expect(other).not.toHaveBeenCalled();
  expect(cache.getQueryData(otherKey)).toBeDefined();
  expect(cache.getQueryData(externalKey)).toBeDefined();
  expect(
    cache
      .getQueryCache()
      .findAll()
      .some((query) => recordQueryOwnedBy(query.queryKey, 'Test', row.id)),
  ).toBe(false);
  expect(notices.error).not.toHaveBeenCalled();
});

it('reports successful removal before list refresh can unmount the row action menu', async () => {
  const actions = setup(async () => undefined);
  const removed = vi.fn();
  const refresh = vi.fn(async () => {
    expect(removed).toHaveBeenCalledOnce();
    return {};
  });
  observe(list, refresh);
  expect(await actions.remove(row, 'model', removed)).toBe(true);
  expect(refresh).toHaveBeenCalledOnce();
});

it('keeps deletion successful and refreshes lists if its navigation callback throws', async () => {
  const command = vi.fn(async () => undefined);
  const actions = setup(command);
  const refresh = vi.fn(async () => ({}));
  observe(list, refresh);
  const failure = new Error('Navigation failed');
  expect(
    await actions.remove(row, 'model', () => {
      throw failure;
    }),
  ).toBe(true);
  expect(command).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
  expect(notices.error).toHaveBeenCalledExactlyOnceWith(failure);
});

it.each(['scoped', 'resync'])(
  'holds record reads through an early %s invalidation before HTTP completes',
  async (mode) => {
    const response = deferred<unknown>();
    const remove = vi.fn(() => response.promise);
    const actions = setup(remove);
    const gone = vi.fn(async () => {
      throw new ApiError(404, 'NOT_FOUND', 'Missing');
    });
    observe(detail, gone);
    observe(comments, gone);
    const listRead = vi.fn(async () => ({}));
    observe(list, listRead);
    const pending = actions.remove(row, 'model');
    await flushPromises();
    expect(remove).toHaveBeenCalledOnce();
    // LiveUpdates dispatches this same shared invalidation before HTTP completes.
    await invalidateRecords(cache, mode === 'scoped' ? { Test: [row.id] } : undefined, {});
    expect(gone).not.toHaveBeenCalled();
    expect(listRead).toHaveBeenCalledOnce();
    response.resolve(undefined);
    expect(await pending).toBe(true);
    await invalidateRecords(cache, { Test: [row.id] }, {});
    expect(gone).not.toHaveBeenCalled();
    expect(notices.error).not.toHaveBeenCalled();
  },
);

it('does not retain a deletion fence when the same identity is later restored and reopened', async () => {
  const actions = setup(async () => undefined);
  const old = vi.fn(async () => row);
  observe(detail, old);
  expect(await actions.remove(row, 'model')).toBe(true);
  const current = vi.fn(async () => ({ ...row, version: 3 }));
  const reopened = observe(detail, current);
  await invalidateRecords(cache, { Test: [row.id] }, {});
  expect(current).toHaveBeenCalledOnce();
  expect(reopened.observer.getCurrentResult().data).toEqual({ ...row, version: 3 });
});

it('handles an actual early LiveUpdates socket frame and its delayed duplicate', async () => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  class Socket {
    static instances: Socket[] = [];
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = Socket.CONNECTING;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number }) => void;
    constructor() {
      Socket.instances.push(this);
    }
    open() {
      this.readyState = Socket.OPEN;
      this.onopen?.();
    }
    send(raw: string) {
      const message = JSON.parse(raw) as { type: string; objects?: unknown };
      if (message.type === 'records.subscribe')
        this.frame({ type: 'records.subscribed', objects: message.objects });
    }
    close(code = 1005) {
      if (this.readyState === Socket.CLOSED) return;
      this.readyState = Socket.CLOSED;
      this.onclose?.({ code });
    }
    frame(body: object) {
      this.onmessage?.({ data: JSON.stringify(body) });
    }
  }
  vi.stubGlobal('WebSocket', Socket);
  const response = deferred<unknown>();
  let deleted = false;
  const actions = setup(() => {
    deleted = true;
    return response.promise;
  });
  live = new LiveUpdates(cache, {
    current: () => ({
      authenticated: true,
      csrfToken: 'csrf',
      expiresAt: '',
      user: { ...row, objectKey: 'User' as const },
    }),
    expire: vi.fn(),
  });
  const ready = live.prepare();
  const socket = Socket.instances[0]!;
  socket.open();
  socket.frame({ type: 'connected', sequence: 0 });
  await ready;
  const read = vi.fn(async () => {
    if (deleted) throw new ApiError(404, 'NOT_FOUND', 'Missing');
    return row;
  });
  const detailRead = observe(detail, read);
  const commentRead = observe(comments, read);
  const listRead = vi.fn(async () => ({}));
  observe(list, listRead);
  await vi.advanceTimersByTimeAsync(250);
  read.mockClear();
  listRead.mockClear();
  const pending = actions.remove(row, 'model');
  await vi.advanceTimersByTimeAsync(0);
  socket.frame({
    type: 'records.changed',
    sequence: 1,
    records: { Test: [row.id] },
    relations: {},
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(read).not.toHaveBeenCalled();
  expect(listRead).toHaveBeenCalledOnce();
  response.resolve(undefined);
  expect(await pending).toBe(true);
  socket.frame({
    type: 'records.changed',
    sequence: 2,
    records: { Test: [row.id] },
    relations: {},
  });
  await vi.advanceTimersByTimeAsync(150);
  expect(read).not.toHaveBeenCalled();
  expect([...detailRead.errors, ...commentRead.errors]).toEqual([]);
  expect(notices.error).not.toHaveBeenCalled();
});

it('releases a failed delete fence and preserves the mounted unsaved draft', async () => {
  const response = deferred<unknown>();
  const actions = setup(() => response.promise);
  const read = vi.fn(async () => ({ ...row, version: 2, values: { name: 'Current server' } }));
  observe(detail, read);
  const before = view.getComponent(RecordDraftScope).vm.snapshot();
  const removed = vi.fn();
  const pending = actions.remove(row, 'model', removed);
  await flushPromises();
  await invalidateRecords(cache, { Test: [row.id] }, {});
  expect(read).not.toHaveBeenCalled();
  const failure = new ApiError(409, 'CONFLICT', 'Changed');
  response.reject(failure);
  expect(await pending).toBe(false);
  expect(removed).not.toHaveBeenCalled();
  expect(notices.error).toHaveBeenCalledExactlyOnceWith(failure);
  expect(view.getComponent(RecordDraftScope).vm.snapshot()).toEqual(before);
  expect(view.get('input').element.value).toBe('Unsaved local draft');
  await invalidateRecords(cache, { Test: [row.id] }, {});
  expect(read).toHaveBeenCalled();
});

it('cancels a pre-delete in-flight read without publishing a late 404', async () => {
  const response = deferred<unknown>();
  const actions = setup(() => response.promise);
  let aborted = false;
  const read = vi.fn(
    (signal: AbortSignal) =>
      new Promise<unknown>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      }),
  );
  const { observer, errors } = observe(detail, read);
  const original = observer.refetch();
  await flushPromises();
  const pending = actions.remove(row, 'model');
  await flushPromises();
  expect(aborted).toBe(true);
  response.resolve(undefined);
  expect(await pending).toBe(true);
  await original;
  expect(errors).toEqual([]);
  expect(notices.error).not.toHaveBeenCalled();
});
