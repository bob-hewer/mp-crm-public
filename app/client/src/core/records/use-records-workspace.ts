import { computed, nextTick, onScopeDispose, ref, watch, type MaybeRefOrGetter } from 'vue';
import { useQueryClient, type QueryClient } from '@tanstack/vue-query';
import { sessionKey, type Session } from '@core/auth/contracts';
import { toValue } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import type { LayoutDocument } from '@core/layouts/contracts';
import { layoutFields } from '@core/layouts/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues, RelationHydration } from './contracts';
import { recordDetailRoute, recordsRoute } from '@core/routing/routes';
import type { RecordView } from './record-workspace-preferences';
import { useRecordPreferences } from '@core/preferences/use-record-preferences';
import { useRecordList } from './use-record-list';
import { recordTableColumns, selectableTableColumns } from './record-schedule';
import {
  recordOpeningContexts,
  recordOpeningMode,
  recordOpeningModeSchema,
  recordOpeningParts,
  recordOpeningValue,
  type RecordOpeningContext,
} from './record-opening';
interface ListContext {
  list: ReturnType<ReturnType<typeof useRecordList>['snapshot']>;
  selection: ReadonlyMap<string, number>;
  scroll: { left: number; top: number };
}
// Only navigation state; server records remain owned by Query.
const contexts = new WeakMap<QueryClient, Map<string, ListContext>>();

export function useRecordsWorkspace(
  objectKey: MaybeRefOrGetter<string>,
  descriptor: MaybeRefOrGetter<ObjectDescriptor | undefined>,
  relatedColumnKeys: () => readonly string[] = () => [],
) {
  const route = useRoute();
  const router = useRouter();
  const cache = useQueryClient();
  const actor = cache.getQueryData<Session>(sessionKey);
  const contextKey = `${actor?.authenticated ? actor.user.id : 'anonymous'}:${toValue(objectKey)}`;
  const contextMap = contexts.get(cache) ?? new Map<string, ListContext>();
  contexts.set(cache, contextMap);
  const restored = contextMap.get(contextKey);
  const preferences = useRecordPreferences(objectKey);
  const preferredView = computed(() => preferences.values.value.view);
  const columnKeys = computed(() => preferences.values.value.columns);
  const selectedVersions = ref<ReadonlyMap<string, number>>(restored?.selection ?? new Map());
  const selectedIds = computed<ReadonlySet<string>>(() => new Set(selectedVersions.value.keys()));
  const selectedRecords = computed(() =>
    [...selectedVersions.value].map(([id, expectedVersion]) => ({ id, expectedVersion })),
  );
  const panelRecordId = computed<string | undefined>({
    get: () => {
      const id = route.params['recordId'] ?? route.query['record'];
      return typeof id === 'string' ? id : undefined;
    },
    set: (record) => {
      void router.push({
        ...(recordsRoute(toValue(objectKey)) as object),
        query: { ...route.query, record },
      });
    },
  });
  const opening = computed(() => {
    const explicit = recordOpeningModeSchema.safeParse(route.query['cardMode']);
    if (explicit.success) return recordOpeningParts(explicit.data);
    const requested = route.query['openContext'];
    const context: RecordOpeningContext = recordOpeningContexts.some((key) => key === requested)
      ? (requested as RecordOpeningContext)
      : 'direct';
    return recordOpeningParts(recordOpeningMode(toValue(descriptor)?.ui.recordOpening, context));
  });
  const full = computed(() => opening.value.full);
  const modal = computed(() => opening.value.modal);
  function setFull(value: boolean) {
    const id = panelRecordId.value;
    if (!id) return;
    const target = value
      ? recordDetailRoute(toValue(objectKey), id)
      : recordsRoute(toValue(objectKey));
    void router.push({
      ...(target as object),
      query: {
        ...route.query,
        record: value ? undefined : id,
        cardMode: recordOpeningValue(value, modal.value),
      },
    });
  }
  const sideDirty = ref(false);
  const createOpen = ref(false);
  const createDirty = ref(false);
  const createValues = ref<RecordValues>();
  const createOption = ref<string>();
  const pendingView = ref<RecordView>();
  let viewNavigation = 0;

  watch(
    () => toValue(objectKey),
    () => {
      selectedVersions.value = new Map();
      pendingView.value = undefined;
      viewNavigation++;
    },
  );

  const availableViews = computed<RecordView[]>(() => {
    const views: RecordView[] = ['table'];
    const recordViews = toValue(descriptor)?.ui.recordViews;
    if (recordViews?.kanban.enabled) views.push('kanban');
    if (recordViews?.calendar.enabled) views.push('calendar');
    return views;
  });

  const selectedView = computed<RecordView>({
    get() {
      if (pendingView.value && availableViews.value.includes(pendingView.value))
        return pendingView.value;
      const requested = route.query['view'];
      if (typeof requested === 'string')
        return availableViews.value.includes(requested as RecordView)
          ? (requested as RecordView)
          : 'table';
      return preferredView.value && availableViews.value.includes(preferredView.value)
        ? preferredView.value
        : 'table';
    },
    set(view) {
      if (!availableViews.value.includes(view)) return;
      const navigation = ++viewNavigation;
      pendingView.value = view;
      void router
        .push({ query: { ...route.query, view } })
        .then((failure) => {
          if (navigation !== viewNavigation) return;
          pendingView.value = undefined;
          if (failure) return;
          preferences.patch({ view });
        })
        .catch(() => {
          if (navigation === viewNavigation) pendingView.value = undefined;
        });
    },
  });

  function visibleColumns(layout: LayoutDocument): string[] {
    const metadata = toValue(descriptor);
    if (!metadata) return [];
    const related = new Set(relatedColumnKeys());
    const candidates = recordTableColumns(metadata, layoutFields(layout), related).filter(
      (key) => key !== metadata.titleField,
    );
    if (columnKeys.value === undefined) return candidates;
    const allowed = new Set(selectableTableColumns(metadata, layoutFields(layout)));
    return recordTableColumns(metadata, columnKeys.value, related).filter(
      (key) => key !== metadata.titleField && (allowed.has(key) || related.has(key)),
    );
  }

  function toggleColumn(fieldKey: string, layout: LayoutDocument): void {
    const visible = visibleColumns(layout);
    preferences.patch({
      columns: visible.includes(fieldKey)
        ? visible.filter((key) => key !== fieldKey)
        : [...visible, fieldKey],
    });
  }

  function toggleRecord(record: Pick<RecordEnvelope, 'id' | 'version'>): void {
    const next = new Map(selectedVersions.value);
    if (next.has(record.id)) next.delete(record.id);
    else next.set(record.id, record.version);
    selectedVersions.value = next;
  }

  function selectPage(records: readonly RecordEnvelope[], selected: boolean): void {
    const next = new Map(selectedVersions.value);
    for (const record of records) {
      if (!selected) next.delete(record.id);
      else if (!next.has(record.id)) next.set(record.id, record.version);
    }
    selectedVersions.value = next;
  }

  function openRecord(id: string) {
    return router.push({
      ...(recordsRoute(toValue(objectKey)) as object),
      query: { ...route.query, record: id, openContext: selectedView.value, cardMode: undefined },
    });
  }

  function openCreate(initialValues: RecordValues = {}, option?: string): void {
    createValues.value = initialValues;
    createOption.value = option;
    createOpen.value = true;
  }

  const sortInitialized = ref(false);
  const hydration = computed<RelationHydration | undefined>(() => {
    const metadata = toValue(descriptor);
    if (!metadata) return undefined;
    // Read already-cached layout only. The first response must not rewrite this request.
    const knownLayout = cache
      .getQueriesData<{ layout?: LayoutDocument }>({
        queryKey: ['records', toValue(objectKey), 'page'],
      })
      .flatMap(([, page]) => (page?.layout?.entity === metadata.key ? [page.layout] : []))[0];
    const candidates = metadata.relations
      .filter(
        (relation) =>
          relation.field !== metadata.titleField &&
          metadata.fields.some(
            (field) => field.key === relation.field && field.api.read && field.presentation.list,
          ) &&
          (!knownLayout || layoutFields(knownLayout).includes(relation.field)),
      )
      .map((relation) => relation.field);
    const selected = columnKeys.value?.filter((key) => candidates.includes(key));
    if ((selected ?? candidates).length > 50) return undefined;
    // The server selects published relation columns for default views. Keep
    // their request key stable after the layout has entered the cache.
    return { limit: 2, ...(selected ? { fields: [...new Set(selected)] } : {}) };
  });
  const list = useRecordList(
    objectKey,
    () => selectedView.value === 'table' && sortInitialized.value,
    descriptor,
    () => hydration.value,
  );
  if (restored) {
    list.restore(restored.list);
    void nextTick(() => window.scrollTo(restored.scroll));
  }
  let listScroll = restored?.scroll ?? { left: 0, top: 0 };
  watch(full, async (isFull) => {
    if (isFull) listScroll = { left: window.scrollX, top: window.scrollY };
    else {
      await nextTick();
      window.scrollTo(listScroll);
    }
  });
  onScopeDispose(() => {
    if (!full.value) listScroll = { left: window.scrollX, top: window.scrollY };
    contextMap.set(contextKey, {
      list: list.snapshot(),
      selection: selectedVersions.value,
      scroll: listScroll,
    });
    if (contextMap.size > 30) contextMap.delete(contextMap.keys().next().value!);
  });
  watch(
    [() => preferences.values.value.sort, () => toValue(descriptor), preferences.ready],
    ([sort, metadata, ready]) => {
      if (!ready || !metadata) {
        sortInitialized.value = false;
        return;
      }
      const field = metadata.fields.find((item) => item.key === sort?.field);
      list.sortField.value = field?.sortable ? sort?.field : undefined;
      list.sortDirection.value = sort?.direction ?? 'asc';
      sortInitialized.value = true;
    },
    { immediate: true, flush: 'sync' },
  );
  const selectingAll = ref(false);
  let snapshotRequest: AbortController | undefined;
  function cancelSnapshot() {
    snapshotRequest?.abort();
    selectingAll.value = false;
  }
  watch(
    [selectedVersions, selectedView, () => toValue(objectKey), list.searchInput, list.filters],
    cancelSnapshot,
    { flush: 'sync' },
  );
  onScopeDispose(cancelSnapshot);
  async function selectAll() {
    cancelSnapshot();
    const request = new AbortController();
    snapshotRequest = request;
    selectingAll.value = true;
    try {
      const pairs = await list.selectionSnapshot(request.signal);
      if (!request.signal.aborted) selectedVersions.value = new Map(pairs);
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      if (snapshotRequest === request) {
        snapshotRequest = undefined;
        selectingAll.value = false;
      }
    }
  }

  function sort(field: string) {
    list.sort(field);
    preferences.patch({ sort: { field, direction: list.sortDirection.value } });
  }
  const visitedViews = ref(new Set<RecordView>([selectedView.value]));
  const scroll = new Map<RecordView, { left: number; top: number }>();
  watch(
    selectedView,
    async (view, previous) => {
      scroll.set(previous, { left: window.scrollX, top: window.scrollY });
      visitedViews.value = new Set([...visitedViews.value, view]);
      await nextTick();
      window.scrollTo(scroll.get(view) ?? { left: 0, top: 0 });
    },
    { flush: 'pre' },
  );
  watch(
    () => [list.search.value, list.filters.value],
    () => {
      selectedVersions.value = new Map();
    },
  );

  return {
    list,
    preferences,
    sort,
    selectedView,
    availableViews,
    visitedViews,
    selectedIds,
    selectedRecords,
    clearSelection: () => (selectedVersions.value = new Map()),
    toggleRecord,
    selectPage,
    selectAll,
    selectingAll,
    columnKeys,
    visibleColumns,
    toggleColumn,
    panelRecordId,
    full,
    modal,
    setFull,
    sideDirty,
    createOpen,
    createDirty,
    createValues,
    createOption,
    openRecord,
    openCreate,
  };
}
