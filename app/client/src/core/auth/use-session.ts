import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { sessionPort } from '@core/runtime/ports';
import { administrator, administrativeAccess, sessionKey } from './contracts';
import { sharedQueryState } from '@core/query/shared-query-state';

const sessionState = sharedQueryState((generation) => {
  const ports = requireInjection(sessionPort);
  const query = useQuery({
    queryKey: computed(() => {
      // A session boundary clears Query, replacing the observed query object.
      void generation.value;
      return [...sessionKey];
    }),
    queryFn: ({ signal }) => ports.api.session(signal),
    enabled: false,
  });
  return {
    session: query.data,
    authenticated: computed(() => query.data.value?.authenticated === true),
    user: computed(() => {
      const value = query.data.value;
      return value?.authenticated ? value.user : undefined;
    }),
    administrativeAccess: (capability?: string, action = 'read') =>
      administrativeAccess(query.data.value, capability, action),
    administrator: computed(() => administrator(query.data.value)),
    coordinator: ports.coordinator,
  };
}, 'session');

export function useSession() {
  return sessionState();
}
