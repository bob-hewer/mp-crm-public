import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { relationsPort } from '@core/runtime/ports';
import type { RelationAddress } from './contracts';

/** Commit notifications refresh this stable page in the background. */
export function useRelationPage(
  address: () => RelationAddress,
  offset: () => number = () => 0,
  enabled: () => boolean = () => true,
  search: () => string = () => '',
) {
  const api = requireInjection(relationsPort);
  return useQuery({
    queryKey: computed(() => ['records', 'relation', address(), offset(), search()]),
    enabled: computed(enabled),
    queryFn: async ({ signal }) => {
      const value = address();
      const pages = await Promise.all(
        value.descriptor.relatedObjects.map((relatedObject) =>
          api.query(
            { ...value, relatedObject, query: { limit: 50, offset: offset(), search: search() } },
            signal,
          ),
        ),
      );
      return {
        items: pages.flatMap((page) => page.items),
        total: pages.reduce((sum, page) => sum + page.total, 0),
        complete: pages.every((page) => page.items.length === page.total),
      };
    },
  });
}
