import { computed, toValue, type MaybeRefOrGetter } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { RelationAddress } from './contracts';
import { relationsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
/** To-one polymorphic values need each allowed typed collection, never an unrestricted search. */
export function useRelatedRecords(
  address: MaybeRefOrGetter<RelationAddress>,
  target: MaybeRefOrGetter<string>,
  offset: MaybeRefOrGetter<number>,
) {
  const api = requireInjection(relationsPort);
  const query = useQuery({
    queryKey: computed(() => [
      'records',
      toValue(address).anchor.objectKey,
      toValue(address).anchor.recordId,
      'relations',
      toValue(address).descriptor.key,
      toValue(address).descriptor.direction,
      toValue(target),
      toValue(offset),
    ]),
    enabled: computed(() => Boolean(toValue(target))),
    queryFn: ({ signal }) =>
      api.query(
        {
          ...toValue(address),
          relatedObject: toValue(target),
          query: { limit: 50, offset: toValue(offset) },
        },
        signal,
      ),
  });
  return { query, api };
}
