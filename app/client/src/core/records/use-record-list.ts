import { computed, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { dynamicRefreshInterval } from '@core/filters/live-condition';
import type { Filter, TableRecordQuery, RelationHydration } from './contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { recordListQueryOptions } from './list-query';
export function useRecordList(
  key: MaybeRefOrGetter<string>,
  enabled: MaybeRefOrGetter<boolean> = true,
  metadata?: MaybeRefOrGetter<ObjectDescriptor | undefined>,
  hydration?: () => RelationHydration | undefined,
  taskWorkspace?: () => TableRecordQuery['taskWorkspace'],
  scopeFilters?: () => Filter[],
  taskTreeRoots?: () => boolean,
) {
  const api = requireInjection(recordsPort);
  const cache = useQueryClient();
  const offset = ref(0);
  const limit = ref(50);
  const filters = ref<Filter[]>([]);
  const searchInput = ref('');
  const search = ref('');
  const sortField = ref<string>();
  const sortDirection = ref<'asc' | 'desc'>('asc');
  const queryFilters = computed(() => [...(scopeFilters?.() ?? []), ...filters.value]);
  const query = computed<TableRecordQuery>(() => ({
    offset: offset.value,
    limit: limit.value,
    filters: queryFilters.value,
    ...(search.value ? { search: search.value } : {}),
    ...(sortField.value ? { sortField: sortField.value, sortDirection: sortDirection.value } : {}),
    ...(hydration?.() ? { hydrateRelations: hydration() } : {}),
    taskWorkspace: taskWorkspace?.(),
    ...(taskTreeRoots?.() && !queryFilters.value.length && !search.value
      ? { taskTreeRoots: true }
      : {}),
  }));
  const queryOptions = computed(() =>
    recordListQueryOptions(cache, api, toValue(key), query.value),
  );
  const page = useQuery(
    computed(() => ({
      ...queryOptions.value,
      enabled: toValue(enabled),
      refetchInterval: (current: { state: { data?: { items: readonly unknown[] } } }) =>
        toValue(enabled)
          ? dynamicRefreshInterval(
              queryFilters.value,
              current.state.data?.items.length ? (toValue(metadata)?.fields ?? []) : [],
            )
          : false,
      placeholderData: (
        previous: Awaited<ReturnType<typeof api.page>> | undefined,
        previousQuery: { readonly queryKey: readonly unknown[] } | undefined,
      ) => {
        const previousRequest = previousQuery?.queryKey[3] as TableRecordQuery | undefined;
        return previous?.layout.entity === toValue(key) &&
          JSON.stringify(previousRequest?.taskWorkspace) ===
            JSON.stringify(query.value.taskWorkspace)
          ? previous
          : undefined;
      },
    })),
  );
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let restoring = false;
  watch(
    searchInput,
    (value) => {
      if (restoring) return;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        search.value = value.trim();
        offset.value = 0;
      }, 250);
    },
    { flush: 'sync' },
  );
  onScopeDispose(() => clearTimeout(searchTimer));
  function sort(field: string) {
    if (sortField.value === field)
      sortDirection.value = sortDirection.value === 'asc' ? 'desc' : 'asc';
    else {
      sortField.value = field;
      sortDirection.value = 'asc';
    }
    offset.value = 0;
  }
  function applyFilters(value: Filter[]) {
    filters.value = value;
    offset.value = 0;
  }
  function setLimit(value: number) {
    if (![10, 20, 50, 100].includes(value)) return;
    limit.value = value;
    offset.value = 0;
  }
  return {
    page,
    queryOptions,
    currentQuery: query,
    selectionSnapshot: (signal: AbortSignal) =>
      api.selectionSnapshot(toValue(key), query.value, signal),
    offset,
    limit,
    setLimit,
    filters,
    searchInput,
    search,
    sortField,
    sortDirection,
    sort,
    applyFilters,
    snapshot: () => ({
      searchInput: searchInput.value,
      search: search.value,
      filters: JSON.parse(JSON.stringify(filters.value)) as Filter[],
      offset: offset.value,
      limit: limit.value,
    }),
    restore: (context: {
      searchInput: string;
      search: string;
      filters: Filter[];
      offset: number;
      limit?: number;
    }) => {
      restoring = true;
      clearTimeout(searchTimer);
      searchInput.value = context.searchInput;
      search.value = context.search;
      filters.value = context.filters;
      offset.value = context.offset;
      if (context.limit !== undefined) {
        const supported = [10, 20, 50, 100].includes(context.limit);
        limit.value = supported ? context.limit : 100;
        if (!supported) offset.value = 0;
      }
      restoring = false;
    },
  };
}
