// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver, queryOptions } from '@tanstack/vue-query';
import { DungeonMaster } from '@core/records/dungeon-master';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';

let cache: QueryClient;
let dm: DungeonMaster;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureLiveQueries(cache);
});
afterEach(() => {
  dm?.dispose();
  cache.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('yields to foreground work and starts only one bounded background read at a time', async () => {
  let busy = true;
  dm = new DungeonMaster(cache, () => busy);
  const first = deferred<string>();
  const board = vi.fn(() => first.promise);
  const calendar = vi.fn(async () => 'calendar');
  const preparingBoard = dm.prepare(
    queryOptions({ queryKey: ['records', 'Task', 'kanban-board'], queryFn: board }),
  );
  const preparingCalendar = dm.prepare(
    queryOptions({ queryKey: ['records', 'Task', 'calendar'], queryFn: calendar }),
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(board).not.toHaveBeenCalled();
  busy = false;
  await vi.advanceTimersByTimeAsync(32);
  expect(board).toHaveBeenCalledOnce();
  expect(calendar).not.toHaveBeenCalled();
  first.resolve('board');
  await vi.advanceTimersByTimeAsync(32);
  await Promise.all([preparingBoard, preparingCalendar]);
  expect(calendar).toHaveBeenCalledOnce();
});

it('keeps prepared selections current while hidden and reuses fresh data on activation', async () => {
  dm = new DungeonMaster(cache);
  let version = 1;
  const read = vi.fn(async () => ({ version }));
  const options = queryOptions({
    queryKey: ['records', 'Task', 'kanban-board'],
    queryFn: read,
    staleTime: Infinity,
  });
  const prepared = dm.prepare(options);
  await vi.advanceTimersByTimeAsync(32);
  await prepared;
  version = 2;
  const refresh = invalidateRecords(cache, { Task: ['changed'] });
  await vi.advanceTimersByTimeAsync(64);
  await refresh;
  expect(cache.getQueryData(options.queryKey)).toEqual({ version: 2 });
  const visible = new QueryObserver(cache, {
    queryKey: options.queryKey,
    queryFn: options.queryFn,
    staleTime: Infinity,
  });
  const stop = visible.subscribe(() => {});
  expect(visible.getCurrentResult().data).toEqual({ version: 2 });
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  visible.destroy();
});

it('promotes a requested queued selection immediately while another background request is running', async () => {
  dm = new DungeonMaster(cache);
  const first = deferred<string>();
  const background = dm.prepare(
    queryOptions({ queryKey: ['records', 'Task', 'page'], queryFn: () => first.promise }),
  );
  const selected = vi.fn(async () => 'selected');
  const requested = dm.prepare(
    queryOptions({ queryKey: ['records', 'Task', 'calendar'], queryFn: selected }),
  );
  await vi.advanceTimersByTimeAsync(32);
  expect(selected).not.toHaveBeenCalled();
  dm.promote((key) => key[2] === 'calendar');
  await requested;
  expect(selected).toHaveBeenCalledOnce();
  first.resolve('background');
  await background;
});

it('lets an external fetch activate a queued selection while foreground work is busy', async () => {
  let busy = true;
  dm = new DungeonMaster(cache, () => busy);
  const response = deferred<string>();
  const read = vi.fn(() => response.promise);
  const options = queryOptions({
    queryKey: ['records', 'Task', 'kanban-board'],
    queryFn: read,
    staleTime: Infinity,
  });
  const prepared = dm.prepare(options);
  await vi.advanceTimersByTimeAsync(100);
  expect(read).not.toHaveBeenCalled();
  expect(cache.getQueryState(options.queryKey)?.fetchStatus).toBe('idle');

  const foreground = cache.fetchQuery(options);
  expect(read).toHaveBeenCalledOnce();
  response.resolve('selected');
  await expect(foreground).resolves.toBe('selected');
  busy = false;
  await vi.advanceTimersByTimeAsync(32);
  await prepared;
  expect(read).toHaveBeenCalledOnce();
  expect(cache.getQueryData(options.queryKey)).toBe('selected');
});

it('refreshes an imperative dependency without waiting for its foreground consumer to become idle', async () => {
  dm = new DungeonMaster(cache, () =>
    cache
      .getQueryCache()
      .findAll({ type: 'active' })
      .some((query) => query.state.fetchStatus === 'fetching' && !dm.owns(query.queryHash)),
  );
  let version = 1;
  const read = vi.fn(async () => ({ version }));
  const options = queryOptions({
    queryKey: ['records', 'Task', 'kanban-board'],
    queryFn: read,
    staleTime: Infinity,
  });
  const prepared = dm.prepare(options);
  await vi.advanceTimersByTimeAsync(32);
  await prepared;
  const consumer = new QueryObserver(cache, {
    queryKey: ['records', 'Task', 'kanban', 'one'],
    queryFn: async () => ({ board: await cache.fetchQuery(options) }),
    staleTime: Infinity,
  });
  const stop = consumer.subscribe(() => {});
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(consumer.getCurrentResult().data).toEqual({ board: { version: 1 } });
    // The dependency has only the DM observer; imperative consumers are not observers of it.
    expect(cache.getQueryCache().find({ queryKey: options.queryKey })?.getObserversCount()).toBe(1);
    version = 2;
    let refreshed = false;
    const refresh = invalidateRecords(cache, { Task: ['changed'] }).then(() => {
      refreshed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(refreshed).toBe(true);
    expect(consumer.getCurrentResult().data).toEqual({ board: { version: 2 } });
    await refresh;
  } finally {
    stop();
    consumer.destroy();
  }
});

it('settles discarded queued preparations without starting their readers later', async () => {
  dm = new DungeonMaster(cache, () => true);
  const read = vi.fn(async () => 'obsolete');
  const options = queryOptions({
    queryKey: ['records', 'Task', 'kanban-board'],
    queryFn: read,
    staleTime: Infinity,
  });
  const prepared = dm.prepare(options);
  await vi.advanceTimersByTimeAsync(100);
  dm.dispose();
  await prepared;
  dm.promote(() => true);
  await invalidateRecords(cache, { Task: ['changed'] });
  await vi.advanceTimersByTimeAsync(100);
  expect(read).not.toHaveBeenCalled();
  expect(cache.getQueryData(options.queryKey)).toBeUndefined();
  expect(cache.getQueryCache().findAll({ queryKey: ['records'], type: 'active' })).toHaveLength(0);
});

it('cancels discarded workspace reads and refuses a late response', async () => {
  dm = new DungeonMaster(cache);
  const late = deferred<string>();
  const options = queryOptions({
    queryKey: ['records', 'Task', 'kanban-board'],
    queryFn: () => late.promise,
  });
  const prepared = dm.prepare(options);
  await vi.advanceTimersByTimeAsync(32);
  dm.dispose();
  late.resolve('obsolete');
  await prepared;
  await vi.advanceTimersByTimeAsync(32);
  expect(cache.getQueryData(options.queryKey)).toBeUndefined();
});

it('aborts a discarded running refresh and retains its preceding successful snapshot', async () => {
  dm = new DungeonMaster(cache);
  const late = deferred<string>();
  let requestSignal: AbortSignal | undefined;
  const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
    requestSignal = signal;
    return late.promise;
  });
  const options = queryOptions({
    queryKey: ['records', 'Task', 'kanban-board'],
    queryFn: read,
    staleTime: Infinity,
  });
  cache.setQueryData(options.queryKey, 'previous');
  await dm.prepare(options);
  const refresh = invalidateRecords(cache, { Task: ['changed'] });
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledOnce();
  expect(requestSignal?.aborted).toBe(false);
  dm.dispose();
  expect(requestSignal?.aborted).toBe(true);
  late.resolve('obsolete');
  await refresh;
  await vi.advanceTimersByTimeAsync(100);
  expect(cache.getQueryState(options.queryKey)).toMatchObject({
    data: 'previous',
    error: null,
    status: 'success',
    fetchStatus: 'idle',
  });
});

it('keeps a shared running read and repeated external refreshes alive after disposing the manager', async () => {
  dm = new DungeonMaster(cache);
  const response = deferred<string>();
  let requestSignal: AbortSignal | undefined;
  const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
    requestSignal = signal;
    return response.promise;
  });
  const options = queryOptions({
    queryKey: ['records', 'Task', 'kanban-board'],
    queryFn: read,
    staleTime: Infinity,
  });
  const prepared = dm.prepare(options);
  await vi.advanceTimersByTimeAsync(32);
  const consumer = new QueryObserver(cache, {
    queryKey: options.queryKey,
    queryFn: options.queryFn,
    staleTime: Infinity,
  });
  const stop = consumer.subscribe(() => {});
  try {
    expect(read).toHaveBeenCalledOnce();
    dm.dispose();
    await prepared;
    expect(requestSignal?.aborted).toBe(false);
    expect(cache.getQueryCache().find({ queryKey: options.queryKey })?.getObserversCount()).toBe(1);
    response.resolve('shared');
    await vi.advanceTimersByTimeAsync(0);
    expect(consumer.getCurrentResult().data).toBe('shared');

    for (const value of ['second', 'third']) {
      read.mockResolvedValue(value);
      let refreshed = false;
      const refresh = invalidateRecords(cache, { Task: ['changed'] }).then(() => {
        refreshed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshed).toBe(true);
      expect(consumer.getCurrentResult().data).toBe(value);
      await refresh;
    }
    expect(read).toHaveBeenCalledTimes(3);
    expect(cache.getQueryState(options.queryKey)?.error).toBeNull();
  } finally {
    stop();
    consumer.destroy();
  }
});

it('unsubscribes prepared interests when the workspace is closed', async () => {
  dm = new DungeonMaster(cache);
  const read = vi.fn(async () => 'prepared');
  const prepared = dm.prepare(
    queryOptions({ queryKey: ['records', 'Task', 'page'], queryFn: read }),
  );
  await vi.advanceTimersByTimeAsync(32);
  await prepared;
  expect(cache.getQueryCache().findAll({ queryKey: ['records'], type: 'active' })).toHaveLength(1);
  dm.dispose();
  expect(cache.getQueryCache().findAll({ queryKey: ['records'], type: 'active' })).toHaveLength(0);
  await invalidateRecords(cache, { Task: ['changed'] });
  await vi.advanceTimersByTimeAsync(100);
  expect(read).toHaveBeenCalledOnce();
});

it('prepares every registered structure before any hidden data, including future providers', async () => {
  dm = new DungeonMaster(cache);
  const calls: string[] = [];
  await dm.preparePresentations(
    ['table', 'kanban', 'future'].map((key) => ({
      key,
      prepareStructure: async () => {
        calls.push(`${key}:structure`);
      },
      prepareData: async () => {
        calls.push(`${key}:data`);
      },
    })),
  );
  expect(calls).toEqual([
    'table:structure',
    'kanban:structure',
    'future:structure',
    'table:data',
    'kanban:data',
    'future:data',
  ]);
});
