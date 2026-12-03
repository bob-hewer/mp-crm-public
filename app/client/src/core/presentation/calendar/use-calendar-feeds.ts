import { computed, onScopeDispose, ref, type Ref } from 'vue';
import { useQueries, type QueryClient } from '@tanstack/vue-query';
import { dynamicRefreshInterval } from '@core/filters/live-condition';
import { blocksCachedData } from '@core/http/errors';
import type { CalendarRange } from '../contracts';
import type { PresentationsApi } from '../presentations-api';
import { calendarQueryOptions, reconcileCalendarFeed } from './calendar-query';
import { calendarMetadata, type CalendarSource } from './calendar-source';

/** Object and global calendars share interval fetching and committed-record reconciliation. */
export function useCalendarFeeds(
  cache: QueryClient,
  api: PresentationsApi,
  sources: () => CalendarSource[],
  range: Ref<CalendarRange>,
) {
  const queries = useQueries({
    queries: computed(() =>
      sources().map((source) => ({
        ...calendarQueryOptions(
          cache,
          api,
          source.metadata.key,
          range.value,
          source.filters,
          source.search,
          source.mapping,
          source.fields,
        ),
        refetchInterval: dynamicRefreshInterval(source.filters, source.metadata.fields),
      })),
    ),
  });
  const committedRevision = ref(0);
  const stopCommitted = cache.getQueryCache().subscribe((event) => {
    if (
      event.type === 'updated' &&
      event.action.type === 'success' &&
      event.query.queryKey[0] === 'records' &&
      event.query.queryKey[2] !== 'calendar' &&
      sources().some((source) => source.metadata.key === event.query.queryKey[1])
    )
      committedRevision.value++;
  });
  onScopeDispose(stopCommitted);
  const rows = computed(() => {
    void committedRevision.value;
    return sources().flatMap((source, index) => {
      const result = queries.value[index];
      if (!result?.data || blocksCachedData(result.error)) return [];
      return reconcileCalendarFeed(
        cache,
        calendarMetadata(source),
        result.data,
        range.value.timeZone,
      ).events.map((event) => ({ event, source }));
    });
  });
  return {
    rows,
    error: computed(() => queries.value.find((item) => item.error)?.error),
    fetching: computed(() => queries.value.some((item) => item.isFetching)),
    refetch: () => {
      for (const item of queries.value) void item.refetch();
    },
  };
}
