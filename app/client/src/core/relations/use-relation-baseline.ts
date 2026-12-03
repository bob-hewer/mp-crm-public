import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import type { RelationAddress } from './contracts';

interface Fence {
  expectedVersion: number;
  modelRevision: string;
  policyRevision: number;
}

/** Existing FieldEditing snapshot owns IDs; label pages remain separate reads. */
export function useRelationBaseline(
  address: () => RelationAddress,
  fence: () => Fence,
  enabled: () => boolean,
) {
  const api = requireInjection(recordsPort);
  return useQuery({
    // The existing relation key declares both anchor and target dependencies for
    // committed changes and reconnect invalidation. It cannot resemble a page0.
    queryKey: computed(() => ['records', 'relation', address(), 'value', fence()]),
    enabled: computed(enabled),
    queryFn: ({ signal }) => {
      const location = address();
      return api.fieldValue(
        {
          ...location.anchor,
          fieldKey: location.descriptor.field,
          ...fence(),
        },
        signal,
      );
    },
  });
}
