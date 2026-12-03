import { computed, onScopeDispose, shallowReactive, watch } from 'vue';
import { useQueries } from '@tanstack/vue-query';
import { sharedQueryState } from '@core/query/shared-query-state';
import { requireInjection } from '@core/runtime/injection';
import { metadataPort } from '@core/runtime/ports';
import type { ObjectDescriptor } from './contracts';

const useDefinitions = sharedQueryState((generation) => {
  const api = requireInjection(metadataPort);
  const readers = new Map<string, { total: number; enabled: number }>();
  const demand = shallowReactive(new Map<string, boolean>());
  const queries = useQueries({
    queries: computed(() => {
      void generation.value;
      return [...demand].map(([key, enabled]) => ({
        queryKey: ['metadata', 'object', key],
        enabled,
        queryFn: ({ signal }: { signal: AbortSignal }) => api.object(key, signal),
      }));
    }),
  });
  const definitions = computed<Record<string, ObjectDescriptor | undefined>>(() =>
    Object.fromEntries(
      queries.value.flatMap(({ data }) => (data && demand.has(data.key) ? [[data.key, data]] : [])),
    ),
  );
  function adjust(key: string, total: number, enabled: number) {
    const count = readers.get(key) ?? { total: 0, enabled: 0 };
    count.total += total;
    count.enabled += enabled;
    if (!count.total) {
      readers.delete(key);
      demand.delete(key);
    } else {
      readers.set(key, count);
      // Additional cells do not invalidate the shared observer configuration.
      if (demand.get(key) !== count.enabled > 0) demand.set(key, count.enabled > 0);
    }
  }
  return { definitions, adjust };
}, 'metadata');

/** One Query observer per requested object and Query runtime, including passive readers. */
export function useObjectDefinitions(keys: () => readonly string[], enabled: () => boolean) {
  const shared = useDefinitions();
  let previous = new Set<string>();
  let wasEnabled = false;
  watch(
    () => [keys(), enabled()] as const,
    ([values, active]) => {
      const next = new Set(values.filter(Boolean));
      for (const key of new Set([...previous, ...next])) {
        shared.adjust(
          key,
          Number(next.has(key)) - Number(previous.has(key)),
          Number(next.has(key) && active) - Number(previous.has(key) && wasEnabled),
        );
      }
      previous = next;
      wasEnabled = active;
    },
    { immediate: true, flush: 'sync' },
  );
  onScopeDispose(() => {
    for (const key of previous) shared.adjust(key, -1, -Number(wasEnabled));
  });
  return shared.definitions;
}
