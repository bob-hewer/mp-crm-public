import { capturePayloadReuse } from '../payload-reuse';
import { queryOptions, type QueryClient } from '@tanstack/vue-query';
import type { Filter } from '@core/records/contracts';
import type { PresentationsApi, TaskKanbanScope } from '../presentations-api';
import { reconcileRecordPage, reconcileRecordPages } from '@core/records/record-cache';
import type { RecordEnvelope } from '@core/records/contracts';

type BoardRows = {
  pages: readonly { optionKey: string | null; items: readonly RecordEnvelope[] }[];
};
const movedIndexes = new WeakMap<BoardRows, Map<string, Map<unknown, RecordEnvelope[]>>>();
/** Immutable Query snapshots share a single moved-row scan across all columns. */
export function movedBoardRows(board: BoardRows, statusField: string) {
  let fields = movedIndexes.get(board);
  if (!fields) movedIndexes.set(board, (fields = new Map()));
  let index = fields.get(statusField);
  if (index) return index;
  index = new Map();
  for (const page of board.pages)
    for (const row of page.items) {
      const target = row.values[statusField] ?? null;
      if (target === page.optionKey) continue;
      let rows = index.get(target);
      if (!rows) index.set(target, (rows = []));
      rows.push(row);
    }
  fields.set(statusField, index);
  return index;
}

/** Structural columns are ready before the board's bounded card pages arrive. */
export function boardColumnsQueryOptions(
  api: Pick<PresentationsApi, 'columns'>,
  objectKey: string,
  filters: readonly Filter[],
  search?: string,
) {
  return queryOptions({
    queryKey: ['records', objectKey, 'kanban-columns', filters, search || undefined],
    queryFn: ({ signal }) => api.columns(objectKey, filters, signal, search || undefined),
    staleTime: Infinity,
  });
}

/** One canonical Query owns each board selection and its bounded first pages. */
export function boardQueryOptions(
  api: Pick<PresentationsApi, 'board'>,
  objectKey: string,
  filters: readonly Filter[],
  search?: string,
  sort?: { field: string; direction: 'asc' | 'desc' },
  cache?: QueryClient,
  taskWorkspace?: TaskKanbanScope,
) {
  return queryOptions({
    queryKey: [
      'records',
      objectKey,
      'kanban-board',
      filters,
      search || undefined,
      sort,
      ...(taskWorkspace ? [taskWorkspace] : []),
    ],
    queryFn: async ({ signal }) => {
      const board = await api.board(
        objectKey,
        filters,
        signal,
        search,
        sort,
        capturePayloadReuse(cache, objectKey),
        ...(taskWorkspace ? ([taskWorkspace] as const) : []),
      );
      signal.throwIfAborted();
      return cache
        ? {
            ...board,
            pages: reconcileRecordPages(cache, objectKey, board.pages),
          }
        : board;
    },
    staleTime: Infinity,
  });
}

export async function boardColumnPage(
  cache: QueryClient,
  api: Pick<PresentationsApi, 'board' | 'cards'>,
  selection: {
    objectKey: string;
    optionKey: string | null;
    offset: number;
    filters: readonly Filter[];
    taskWorkspace?: TaskKanbanScope;
    search?: string;
    sort?: { field: string; direction: 'asc' | 'desc' };
  },
  signal: AbortSignal,
) {
  const { objectKey, optionKey, offset, filters, search, sort, taskWorkspace } = selection;
  if (offset === 0) {
    const board = await cache.fetchQuery(
      boardQueryOptions(api, objectKey, filters, search, sort, cache, taskWorkspace),
    );
    signal.throwIfAborted();
    const page = board.pages.find((page) => page.optionKey === optionKey);
    if (page) return page;
  }
  // Large boards may leave a column outside the bounded initial response.
  const page = await api.cards(
    objectKey,
    optionKey,
    offset,
    filters,
    signal,
    search,
    sort,
    capturePayloadReuse(cache, objectKey),
    ...(taskWorkspace ? ([taskWorkspace] as const) : []),
  );
  signal.throwIfAborted();
  return reconcileRecordPage(cache, objectKey, page);
}
