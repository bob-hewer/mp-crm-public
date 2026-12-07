import {
  computed,
  onScopeDispose,
  readonly,
  ref,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue';
import { hashKey, useQueryClient } from '@tanstack/vue-query';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { fieldsPort, metadataPort, presentationsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { boardQueryOptions, boardColumnsQueryOptions } from '@core/presentation/kanban/board-query';
import {
  calendarQueryOptions,
  defaultCalendarRange,
} from '@core/presentation/calendar/calendar-query';
import type { CalendarRange } from '@core/presentation/contracts';
import type { useRecordsWorkspace } from './use-records-workspace';
import { DungeonMaster, type DungeonMasterPresentation } from './dungeon-master';
import { layoutQueryOptions, useRecordPresentationPrefetch } from './use-record-queries';
import { recordOpeningMode, recordOpeningParts } from './record-opening';

/** Prepare every enabled presentation after the selected presentation's first paint. */
export function useDungeonMaster(
  descriptor: MaybeRefOrGetter<ObjectDescriptor | undefined>,
  workspace: ReturnType<typeof useRecordsWorkspace>,
  timeZone: MaybeRefOrGetter<string>,
  calendarRange?: MaybeRefOrGetter<CalendarRange | undefined>,
  additionalPresentations: MaybeRefOrGetter<readonly DungeonMasterPresentation[]> = [],
) {
  const cache = useQueryClient();
  const metadataApi = requireInjection(metadataPort);
  const api = requireInjection(presentationsPort);
  const fields = requireInjection(fieldsPort);
  const prefetchPresentation = useRecordPresentationPrefetch();
  let manager: DungeonMaster | undefined;
  let warmup: AbortController | undefined;
  let generation = 0;
  let paint: number | undefined;
  let started = false;
  // A one-way gate: later refreshes must not unmount warmed views or their drafts.
  const firstResultPainted = ref(false);
  const selection = computed(() => {
    const metadata = toValue(descriptor);
    return metadata
      ? JSON.stringify([
          metadata,
          workspace.list.queryOptions.value.queryKey,
          toValue(timeZone),
          workspace.preferences.ready.value,
        ])
      : undefined;
  });

  function activeQueryKey() {
    const metadata = toValue(descriptor);
    if (!metadata || !workspace.preferences.ready.value) return undefined;
    const view = workspace.selectedView.value;
    // Selection includes omitted search/hydration properties in its exact key.
    return view === 'table'
      ? workspace.list.queryOptions.value.queryKey
      : view === 'kanban'
        ? boardQueryOptions(
            api,
            metadata.key,
            workspace.list.filters.value,
            workspace.list.search.value,
            undefined,
            cache,
          ).queryKey
        : metadata.ui.recordViews.calendar.enabled
          ? calendarQueryOptions(
              cache,
              api,
              metadata.key,
              toValue(calendarRange) ??
                defaultCalendarRange(
                  metadata.ui.recordViews.calendar.defaultView,
                  toValue(timeZone),
                ),
              workspace.list.filters.value,
              workspace.list.search.value,
              undefined,
              metadata.ui.recordViews.calendar.cardFields,
            ).queryKey
          : undefined;
  }
  function activeReady(): boolean {
    const keys = activeQueryKey();
    if (!keys) return false;
    const state = cache.getQueryState(keys);
    return state?.data !== undefined && !state.isInvalidated && state.status === 'success';
  }

  async function prepare(current: number) {
    if (current !== generation) return;
    const metadata = toValue(descriptor);
    if (!metadata) return;
    const dm: DungeonMaster = new DungeonMaster(cache, () =>
      cache
        .getQueryCache()
        .findAll({ type: 'active' })
        .some((query) => query.state.fetchStatus === 'fetching' && !dm.owns(query.queryHash)),
    );
    manager = dm;
    const controller = new AbortController();
    warmup = controller;
    const objectKey = metadata.key;
    const filters = workspace.list.filters.value;
    const search = workspace.list.search.value || undefined;
    // Structural responses are small. Finish these before reading any hidden view's records.
    await dm.prepare(layoutQueryOptions(metadataApi, objectKey, 'detail'));
    if (current !== generation) return;
    const presentations: DungeonMasterPresentation[] = [
      {
        key: 'table',
        prepareStructure: async (manager) => {
          const layoutOptions = layoutQueryOptions(metadataApi, objectKey, 'list');
          await manager.prepare(layoutOptions);
          const layout = cache.getQueryData<Awaited<ReturnType<typeof layoutOptions.queryFn>>>(
            layoutOptions.queryKey,
          );
          if (current !== generation || !layout || !metadata.actions['update']) return;
          const visible = new Set(workspace.visibleColumns(layout));
          const editable = metadata.fields.filter(
            (field) => visible.has(field.key) && field.uiEditable && field.inlineEditable,
          );
          if (editable.length)
            void Promise.resolve(fields.preload?.(editable, controller.signal)).catch(
              () => undefined,
            );
        },
        prepareData: (manager) => manager.prepare(workspace.list.queryOptions.value),
      },
    ];
    if (metadata.ui.recordViews.kanban.enabled) {
      presentations.push({
        key: 'kanban',
        prepareStructure: async (manager) => {
          await manager.prepare(layoutQueryOptions(metadataApi, objectKey, 'kanban'));
          await manager.prepare(boardColumnsQueryOptions(api, objectKey, filters, search));
        },
        prepareData: (manager) =>
          manager.prepare(boardQueryOptions(api, objectKey, filters, search, undefined, cache)),
      });
    }
    const calendar = metadata.ui.recordViews.calendar;
    if (calendar.enabled) {
      presentations.push({
        key: 'calendar',
        prepareData: (manager) =>
          manager.prepare(
            calendarQueryOptions(
              cache,
              api,
              objectKey,
              defaultCalendarRange(calendar.defaultView, toValue(timeZone)),
              filters,
              search,
              undefined,
              calendar.cardFields,
            ),
          ),
      });
    }
    await dm.preparePresentations([...presentations, ...toValue(additionalPresentations)]);
    if (current !== generation) return;
    const preferred = recordOpeningParts(
      recordOpeningMode(metadata.ui.recordOpening, workspace.selectedView.value),
    ).full
      ? 'full'
      : 'compact';
    await prefetchPresentation(metadata, preferred, controller.signal).catch(() => undefined);
    if (current !== generation) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 32));
    if (current !== generation) return;
    await prefetchPresentation(
      metadata,
      preferred === 'full' ? 'compact' : 'full',
      controller.signal,
    ).catch(() => undefined);
  }

  function attempt() {
    if (started || paint !== undefined || !selection.value || !activeReady()) return;
    const current = generation;
    paint = requestAnimationFrame(() => {
      paint = requestAnimationFrame(() => {
        paint = undefined;
        if (current !== generation || !activeReady()) return;
        firstResultPainted.value = true;
        started = true;
        void prepare(current);
      });
    });
  }
  const stop = cache.getQueryCache().subscribe(attempt);
  watch(
    selection,
    () => {
      generation++;
      manager?.dispose();
      warmup?.abort();
      warmup = undefined;
      manager = undefined;
      if (paint !== undefined) cancelAnimationFrame(paint);
      paint = undefined;
      started = false;
      attempt();
    },
    { immediate: true, flush: 'post' },
  );
  watch(
    workspace.selectedView,
    () => {
      const selected = activeQueryKey();
      if (selected) manager?.promote((queryKey) => hashKey(queryKey) === hashKey(selected));
      attempt();
    },
    { flush: 'sync' },
  );
  onScopeDispose(() => {
    generation++;
    stop();
    manager?.dispose();
    warmup?.abort();
    if (paint !== undefined) cancelAnimationFrame(paint);
  });
  return { firstResultPainted: readonly(firstResultPainted) };
}
