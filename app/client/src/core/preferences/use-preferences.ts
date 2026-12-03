import { computed } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { preferencesPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useSession } from '@core/auth/use-session';
import { initialAppearance } from './contracts';
import { sharedQueryState } from '@core/query/shared-query-state';
import { latestPreferencesSnapshot, preferencesWriter } from './preferences-writer';

const preferencesState = sharedQueryState((generation) => {
  const api = requireInjection(preferencesPort);
  const writer = preferencesWriter(useQueryClient(), api);
  const { authenticated } = useSession();
  const query = useQuery({
    queryKey: computed(() => {
      void generation.value;
      return ['preferences'];
    }),
    meta: { initialLivePrepared: true },
    queryFn: ({ signal }) => api.get(signal),
    structuralSharing: latestPreferencesSnapshot,
    enabled: authenticated,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  return {
    ...query,
    values: computed(() => writer.values(query.data.value?.values ?? initialAppearance)),
    api,
    writer,
  };
}, 'preferences');

export function usePreferences() {
  return preferencesState();
}
