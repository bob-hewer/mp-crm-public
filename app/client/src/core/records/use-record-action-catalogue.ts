import { computed, inject, toValue, type MaybeRefOrGetter } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { recordActionsPort } from './action-port';
import { actionScope } from './action-scope';

/** Preload the visible surface; controls share the same Query-owned catalogue. */
export function useRecordActionCatalogue(
  object: MaybeRefOrGetter<string>,
  surface: MaybeRefOrGetter<string>,
  enabled: MaybeRefOrGetter<boolean> = true,
) {
  const api = inject(recordActionsPort, undefined);
  return useQuery({
    enabled: computed(() => toValue(enabled)),
    queryKey: computed(() => ['record-actions', toValue(object), actionScope(toValue(surface))]),
    queryFn: async ({ signal }) => {
      const objectKey = toValue(object);
      return api ? api.list(objectKey, actionScope(toValue(surface)), signal) : { items: [] };
    },
    staleTime: Infinity,
  });
}
