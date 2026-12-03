import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { translateUi } from '@core/i18n/ui-text';

export function untitledTitle(number: number | undefined) {
  return number === undefined
    ? undefined
    : translateUi('recordUntitledTitle', String(number).padStart(2, '0'));
}

/** A read-only preview; the writer allocates the final number on save. */
export function useCreationTitle(
  descriptor: () => ObjectDescriptor | undefined,
  creating: () => boolean = () => true,
  recordId: () => string | undefined = () => undefined,
) {
  const api = requireInjection(recordsPort);
  const needed = computed(() => {
    const metadata = descriptor();
    return Boolean(
      creating() &&
      metadata?.fields.some((field) => field.key === metadata.titleField && !field.computed),
    );
  });
  const query = useQuery({
    queryKey: computed(() => ['creation-title', descriptor()?.key, recordId()]),
    enabled: needed,
    queryFn: ({ signal }) => api.creationTitleNumber(descriptor()!.key, signal, recordId()),
    select: (data) => data.number,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  return { ...query, needed };
}
