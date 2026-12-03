import { computed, inject, type Ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { resourcesPort } from '@core/runtime/ports';

export function useWidgetPresets(
  metadata: Ref<ObjectDescriptor | undefined>,
  enabled: () => boolean,
) {
  const api = inject(resourcesPort, undefined);
  return useQuery({
    queryKey: computed(() => [
      'filter-presets',
      metadata.value?.key,
      metadata.value?.policyRevision,
      metadata.value?.modelRevision,
    ]),
    enabled: computed(() => Boolean(api && metadata.value && enabled())),
    queryFn: ({ signal }) => api!.presets(metadata.value!.key, signal),
  });
}
