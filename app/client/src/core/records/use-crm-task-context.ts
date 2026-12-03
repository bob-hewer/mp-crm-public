import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { RecordReference } from '@core/relations/contracts';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';

export function useCrmTaskRoot(anchor: () => RecordReference, enabled: () => boolean) {
  const records = requireInjection(recordsPort);
  return useQuery({
    queryKey: computed(() => ['records', anchor().objectKey, 'root-task', anchor().recordId]),
    enabled: computed(enabled),
    queryFn: ({ signal }) => records.crmRootTask(anchor().objectKey, anchor().recordId, signal),
  });
}
