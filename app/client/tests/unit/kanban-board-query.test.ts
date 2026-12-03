// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import KanbanBoard from '@core/presentation/kanban/KanbanBoard.vue';
import { metadataPort, presentationsPort } from '@core/runtime/ports';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import type { RecordEnvelope } from '@core/records/contracts';
import { ApiError } from '@core/http/errors';
import { commitRecord } from '@core/records/record-cache';
import { DungeonMaster } from '@core/records/dungeon-master';
import type { PresentationsApi } from '@core/presentation/presentations-api';
import { field, object } from './fixtures';
import { movedBoardRows } from '@core/presentation/kanban/board-query';

const NativeIntersectionObserver = globalThis.IntersectionObserver;
beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class extends NativeIntersectionObserver {
      constructor(
        private readonly callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        super(callback, options);
      }
      override observe(target: Element) {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
      }
    },
  );
});

it('indexes moved records once per immutable board snapshot', () => {
  const record = row(1);
  record.values.status = 'c1';
  const board = { pages: [{ optionKey: 'c0', items: [record] }] };
  const index = movedBoardRows(board, 'status');
  expect(index.get('c1')).toEqual([record]);
  expect(movedBoardRows(board, 'status')).toBe(index);
  expect(movedBoardRows({ pages: [] }, 'status').size).toBe(0);
});

it('releases offscreen card content while preserving prepared queries and column shells', async () => {
  const callbacks: IntersectionObserverCallback[] = [];
  const spy = vi
    .spyOn(IntersectionObserver.prototype, 'observe')
    .mockImplementation(function (this: IntersectionObserver) {});
  const Original = globalThis.IntersectionObserver;
  vi.stubGlobal(
    'IntersectionObserver',
    class extends Original {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super(callback, options);
        callbacks.push(callback);
      }
    },
  );
  try {
    const s = setup(2, [row(1)]);
    await flushPromises();
    expect(s.wrapper.findAll('article[data-kanban-record]')).toHaveLength(0);
    callbacks[0]!(
      [{ isIntersecting: false } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await flushPromises();
    expect(s.wrapper.findAll('article[data-kanban-record]')).toHaveLength(0);
    expect(s.wrapper.findAll('[data-kanban-option]')).toHaveLength(2);
    expect(s.cards).not.toHaveBeenCalled();
    callbacks[0]!(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await flushPromises();
    expect(s.wrapper.findAll('article[data-kanban-record]')).toHaveLength(1);
    expect(s.board).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
    vi.unstubAllGlobals();
  }
});

vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
const notifyError = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: notifyError }) }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@core/records/views/RecordActionMenu.vue', () => ({ default: { template: '<span />' } }));
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach((dispose) => dispose());
  notifyError.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function row(index: number): RecordEnvelope {
  return {
    objectKey: 'WorkItem',
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    version: 1,
    createdBy: null,
    updatedBy: null,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    values: { name: `Card ${index}`, status: 'c0' },
  };
}

function setup(count = 20, initial: RecordEnvelope[] = []) {
  let records = initial;
  let covered = count;
  let failure: Error | undefined;
  let pending: Promise<void> | undefined;
  let boardRevision = 1;
  const metadata = object([
    field('name'),
    field('status', 'enum', {
      config: {
        options: Array.from({ length: count }, (_, i) => ({ key: `c${i}`, label: `Column ${i}` })),
      },
    }),
  ]);
  metadata.ui.recordViews.kanban = { enabled: true, statusField: 'status', createInOptions: [] };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureLiveQueries(cache);
  const board = vi.fn(async () => {
    const snapshot = records;
    const revision = boardRevision;
    await pending;
    if (failure) throw failure;
    return {
      objectKey: metadata.key,
      statusField: 'status',
      boardRevision: revision,
      policyRevision: 1,
      columns: Array.from({ length: count }, (_, i) => ({
        kind: 'option',
        optionKey: `c${i}`,
        label: `Column ${i}`,
        count: snapshot.filter((record) => record.values['status'] === `c${i}`).length,
        canCreate: false,
        canDrop: true,
      })),
      pages: Array.from({ length: covered }, (_, i) => ({
        optionKey: `c${i}`,
        offset: 0,
        items: snapshot.filter((record) => record.values['status'] === `c${i}`).slice(0, 2),
        hasMore: snapshot.filter((record) => record.values['status'] === `c${i}`).length > 2,
        policyRevision: 1,
        boardRevision: revision,
      })),
    };
  });
  const cards = vi.fn(async (_key: string, option: string | null, offset: number) => ({
    items: option === 'c0' ? records.slice(offset, offset + 50) : [],
    offset,
    hasMore: option === 'c0' && records.length > offset + 50,
    policyRevision: 1,
    boardRevision: 1,
  }));
  const move = vi.fn<PresentationsApi['move']>(
    async (_key, id, version, _model, revision, option) => {
      if (revision !== boardRevision)
        throw new ApiError(409, 'conflict', 'The Kanban board changed; refresh it and retry');
      const record = records.find((record) => record.id === id)!;
      if (record.version !== version) throw new ApiError(409, 'conflict', 'The card changed');
      boardRevision++;
      records = records.map((row) =>
        row.id === id
          ? { ...row, version: version + 1, values: { ...row.values, status: option } }
          : row,
      );
      return { id, version: version + 1, boardRevision, changed: true };
    },
  );
  const wrapper = mount(KanbanBoard, {
    props: {
      metadata,
      filters: [],
      active: true,
      layoutOverride: { formatVersion: 3, entity: metadata.key, kind: 'kanban', fields: [] },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: {},
        [presentationsPort as symbol]: { board, cards, move },
      },
    },
  });
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  return {
    cache,
    wrapper,
    board,
    cards,
    move,
    setRows: (rows: RecordEnvelope[]) => {
      records = rows;
    },
    setRevision: (revision: number) => {
      boardRevision = revision;
    },
    setCoverage: (value: number) => {
      covered = value;
    },
    setFailure: (value: Error) => {
      failure = value;
    },
    pause: () => {
      let release!: () => void;
      pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

it.each([false, true])(
  'refreshes the board revision repeatedly with background preparation and dependent columns (hidden=%s)',
  async (hidden) => {
    const s = setup(2, [row(1)]);
    await flushPromises();
    if (hidden) await s.wrapper.setProps({ active: false });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const dm: DungeonMaster = new DungeonMaster(s.cache, () =>
      s.cache
        .getQueryCache()
        .findAll({ type: 'active' })
        .some((query) => query.state.fetchStatus === 'fetching' && !dm.owns(query.queryHash)),
    );
    cleanup.push(() => dm.dispose());
    const board = s.cache
      .getQueryCache()
      .findAll({ queryKey: ['records', 'WorkItem', 'kanban-board'] })[0]!;
    await dm.prepare({ queryKey: board.queryKey, queryFn: s.board, staleTime: Infinity });
    for (const revision of [2, 3, 4]) {
      s.setRevision(revision);
      s.setRows([
        {
          ...row(1),
          version: revision,
          values: { name: `Card ${revision}`, status: revision % 2 ? 'c0' : 'c1' },
        },
      ]);
      const refresh = invalidateRecords(s.cache, { WorkItem: [row(1).id] });
      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();
      expect(s.board).toHaveBeenCalledTimes(revision);
      expect(board.state).toMatchObject({ fetchStatus: 'idle', data: { boardRevision: revision } });
      expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(1);
      expect(s.wrapper.text()).toContain(`Card ${revision}`);
      await refresh;
    }
  },
);

it('moves repeatedly after background preparation without reloading the workspace', async () => {
  const s = setup(2, [row(1)]);
  await flushPromises();
  const dm: DungeonMaster = new DungeonMaster(s.cache, () =>
    s.cache
      .getQueryCache()
      .findAll({ type: 'active' })
      .some((query) => query.state.fetchStatus === 'fetching' && !dm.owns(query.queryHash)),
  );
  cleanup.push(() => dm.dispose());
  const board = s.cache
    .getQueryCache()
    .findAll({ queryKey: ['records', 'WorkItem', 'kanban-board'] })[0]!;
  await dm.prepare({ queryKey: board.queryKey, queryFn: s.board, staleTime: Infinity });
  for (const [index, key] of ['ArrowRight', 'ArrowLeft', 'ArrowRight'].entries()) {
    await s.wrapper.get('[data-kanban-record]').trigger('keydown', { altKey: true, key });
    await flushPromises();
    expect(s.move.mock.calls[index]?.slice(2, 6)).toEqual([
      index + 1,
      'model-revision',
      index + 1,
      index % 2 ? 'c0' : 'c1',
    ]);
    expect(board.state).toMatchObject({ fetchStatus: 'idle', data: { boardRevision: index + 2 } });
    expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(1);
  }
});

it('waits for the committed board revision before accepting the next move', async () => {
  const s = setup(2, [row(1)]);
  await flushPromises();
  const release = s.pause();
  await s.wrapper
    .get('[data-kanban-record]')
    .trigger('keydown', { altKey: true, key: 'ArrowRight' });
  await flushPromises();
  expect(s.move).toHaveBeenCalledOnce();
  await s.wrapper
    .get('[data-kanban-record]')
    .trigger('keydown', { altKey: true, key: 'ArrowLeft' });
  await flushPromises();
  expect(s.move).toHaveBeenCalledOnce();
  release();
  await flushPromises();
  await s.wrapper
    .get('[data-kanban-record]')
    .trigger('keydown', { altKey: true, key: 'ArrowLeft' });
  await flushPromises();
  expect(s.move).toHaveBeenCalledTimes(2);
  expect(s.move.mock.calls[1]?.slice(2, 6)).toEqual([2, 'model-revision', 2, 'c0']);
});

it('reports a genuine concurrent move conflict, refreshes and accepts the next explicit move', async () => {
  const s = setup(2, [row(1)]);
  await flushPromises();
  s.setRevision(2);
  await s.wrapper
    .get('[data-kanban-record]')
    .trigger('keydown', { altKey: true, key: 'ArrowRight' });
  await flushPromises();
  expect(s.move).toHaveBeenCalledOnce();
  expect(notifyError).toHaveBeenCalledWith(expect.objectContaining({ status: 409 }));
  expect(s.wrapper.get('[data-kanban-option="c0"]').findAll('[data-kanban-record]')).toHaveLength(
    1,
  );
  await s.wrapper
    .get('[data-kanban-record]')
    .trigger('keydown', { altKey: true, key: 'ArrowRight' });
  await flushPromises();
  expect(s.move).toHaveBeenCalledTimes(2);
  expect(s.move.mock.calls[1]?.slice(2, 6)).toEqual([1, 'model-revision', 2, 'c1']);
  expect(s.wrapper.get('[data-kanban-option="c1"]').findAll('[data-kanban-record]')).toHaveLength(
    1,
  );
});

it('loads twenty empty columns in one request and shares refresh after a new record', async () => {
  const s = setup();
  await flushPromises();
  expect(s.wrapper.findAll('[data-kanban-option]')).toHaveLength(20);
  expect(s.board).toHaveBeenCalledTimes(1);
  expect(s.cards).not.toHaveBeenCalled();
  s.setRows([row(1)]);
  await invalidateRecords(s.cache, { WorkItem: [row(1).id] });
  await flushPromises();
  expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(1);
  expect(s.board).toHaveBeenCalledTimes(2);
  expect(s.cards).not.toHaveBeenCalled();
  await s.wrapper.setProps({ active: false });
  await s.wrapper.setProps({ active: true });
  await flushPromises();
  expect(s.board).toHaveBeenCalledTimes(2);
});

it('continues from actual bounded page length and preserves all loaded pages on refresh', async () => {
  const s = setup(
    8,
    Array.from({ length: 123 }, (_, i) => row(i + 1)),
  );
  await flushPromises();
  const more = () =>
    s.wrapper
      .get('[data-kanban-option="c0"]')
      .findAll('button')
      .find((b) => b.text() === 'loadMore')!;
  for (let i = 0; i < 3; i++) {
    await more().trigger('click');
    await flushPromises();
  }
  expect(s.cards.mock.calls.map((call) => call[2])).toEqual([2, 52, 102]);
  expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(123);
  s.cards.mockClear();
  await invalidateRecords(s.cache, { WorkItem: null });
  await flushPromises();
  expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(123);
  expect(s.board).toHaveBeenCalledTimes(2);
  expect(s.cards.mock.calls.map((call) => call[2])).toEqual([2, 52, 102]);
});

it('refreshes first pages when only the board is refreshed and isolates selection keys', async () => {
  const s = setup(8);
  await flushPromises();
  s.setRows([row(1)]);
  await s.cache.invalidateQueries({ queryKey: ['records', 'WorkItem', 'kanban-board'] });
  await flushPromises();
  expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(1);
  expect(s.board).toHaveBeenCalledTimes(2);
  await s.wrapper.setProps({ sort: { field: 'name', direction: 'desc' }, search: 'hello' });
  await flushPromises();
  expect(s.board).toHaveBeenCalledTimes(3);
  expect(s.cards).not.toHaveBeenCalled();
});

it('fetches an uncovered column rather than treating omitted coverage as empty', async () => {
  const s = setup(8);
  await flushPromises();
  s.setCoverage(7);
  await invalidateRecords(s.cache, { WorkItem: null });
  await flushPromises();
  expect(s.cards).toHaveBeenCalledTimes(1);
  expect(s.cards.mock.calls[0]?.slice(0, 3)).toEqual(['WorkItem', 'c7', 0]);
});

it('follows a mutation during an in-flight refresh with a fresh board snapshot', async () => {
  const s = setup(8);
  await flushPromises();
  const release = s.pause();
  const first = invalidateRecords(s.cache, { WorkItem: null });
  await flushPromises();
  s.setRows([row(2)]);
  const second = invalidateRecords(s.cache, { WorkItem: [row(2).id] });
  release();
  await Promise.all([first, second]);
  await flushPromises();
  expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(1);
  expect(s.wrapper.text()).toContain('Card 2');
  expect(s.board).toHaveBeenCalledTimes(3);
});

it('hides cached cards when access is revoked instead of falling back to column requests', async () => {
  const s = setup(8, [row(1)]);
  await flushPromises();
  expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(1);
  s.setFailure(new ApiError(403, 'forbidden', 'Forbidden'));
  await invalidateRecords(s.cache, { WorkItem: null });
  await flushPromises();
  expect(s.wrapper.findAll('[data-kanban-record]')).toHaveLength(0);
  expect(s.cards).not.toHaveBeenCalled();
});

it.each([false, true])(
  'moves a card after a table commit and a late live projection (hidden=%s)',
  async (hidden) => {
    const original = row(1);
    const s = setup(2, [original]);
    await flushPromises();
    expect(s.wrapper.get('[data-kanban-option="c0"]').findAll('[data-kanban-record]')).toHaveLength(
      1,
    );
    if (hidden) await s.wrapper.setProps({ active: false });
    const updated = { ...original, version: 2, values: { ...original.values, status: 'c1' } };
    s.setRows([updated]);
    commitRecord(s.cache, updated);
    await invalidateRecords(s.cache, { WorkItem: [updated.id] }, {});
    // A duplicate committed payload must not certify the old column membership as fresh.
    commitRecord(s.cache, updated);
    if (hidden) await s.wrapper.setProps({ active: true });
    await flushPromises();
    expect(s.wrapper.get('[data-kanban-option="c0"]').findAll('[data-kanban-record]')).toHaveLength(
      0,
    );
    expect(s.wrapper.get('[data-kanban-option="c1"]').findAll('[data-kanban-record]')).toHaveLength(
      1,
    );
    expect(s.board).toHaveBeenCalledTimes(2);
  },
);

it('shows a committed status in its new column before a paused hidden refresh returns', async () => {
  const original = row(1);
  const s = setup(2, [original]);
  await flushPromises();
  await s.wrapper.setProps({ active: false });
  const release = s.pause();
  const updated = { ...original, version: 2, values: { ...original.values, status: 'c1' } };
  s.setRows([updated]);
  commitRecord(s.cache, updated);
  const refresh = invalidateRecords(s.cache, { WorkItem: [updated.id] }, {});
  await flushPromises();
  await s.wrapper.setProps({ active: true });
  expect(s.wrapper.get('[data-kanban-option="c0"]').findAll('[data-kanban-record]')).toHaveLength(
    0,
  );
  expect(s.wrapper.get('[data-kanban-option="c1"]').findAll('[data-kanban-record]')).toHaveLength(
    1,
  );
  release();
  await refresh;
  await flushPromises();
  expect(s.wrapper.get('[data-kanban-option="c1"]').findAll('[data-kanban-record]')).toHaveLength(
    1,
  );
});
