import { onlineManager, useQuery } from '@tanstack/vue-query';
import { sharedQueryState } from '@core/query/shared-query-state';
import { computed, onScopeDispose, ref, watch } from 'vue';
import { z } from 'zod';

const revisionStamp = z.object({ revision: z.string() });

export const useClientUpdate = sharedQueryState(() => {
  const updateRequired = ref(false);
  const initial = document.querySelector<HTMLMetaElement>('meta[name="mp-crm-revision"]')?.content;
  if (!initial) return updateRequired;

  const visible = ref(!document.hidden);
  const online = ref(navigator.onLine && onlineManager.isOnline());
  const enabled = computed(() => visible.value && online.value && !updateRequired.value);
  const { data, refetch } = useQuery({
    queryKey: ['client-revision', initial],
    queryFn: async ({ signal }) => {
      const response = await fetch('/client-revision.json', {
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok)
        throw new Error(`Client revision request failed with status ${response.status}`);
      return revisionStamp.parse(await response.json()).revision;
    },
    enabled,
    staleTime: 0,
    refetchInterval: 15000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    throwOnError: false,
  });

  // Keep the reload decision for the mounted application through session cache clearing.
  watch(
    data,
    (revision) => {
      if (revision !== undefined && revision !== initial) updateRequired.value = true;
    },
    { immediate: true, flush: 'sync' },
  );

  // Re-enabling the observer checks after visibility and connectivity return,
  // even when a session transition removed the query from the cache.
  const syncVisibility = () => {
    visible.value = !document.hidden;
  };
  const stopOnline = onlineManager.subscribe((connected) => {
    online.value = connected;
  });

  // The manager assumes connectivity until its first event. A page mounted
  // offline must also wake on the first native online event.
  const syncOnline = () => {
    online.value = onlineManager.isOnline();
  };

  // Vue Query detects document visibility; window focus and pageshow also need a check.
  const check = () => {
    syncVisibility();
    if (enabled.value) void refetch({ cancelRefetch: false });
  };
  document.addEventListener('visibilitychange', syncVisibility);
  window.addEventListener('online', syncOnline);
  window.addEventListener('focus', check);
  window.addEventListener('pageshow', check);
  onScopeDispose(() => {
    stopOnline();
    document.removeEventListener('visibilitychange', syncVisibility);
    window.removeEventListener('online', syncOnline);
    window.removeEventListener('focus', check);
    window.removeEventListener('pageshow', check);
  });

  return updateRequired;
});
