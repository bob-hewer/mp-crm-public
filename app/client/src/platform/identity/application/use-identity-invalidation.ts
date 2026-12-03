import { useQueryClient } from '@tanstack/vue-query';
import { invalidateConfiguration } from '@core/query/invalidation';
import { useSession } from '@core/auth/use-session';
export function useIdentityInvalidation() {
  const cache = useQueryClient();
  const { coordinator } = useSession();
  return async () => {
    await cache.invalidateQueries({ queryKey: ['identity'] });
    await invalidateConfiguration(cache);
    const session = await coordinator.refresh();
    if (!session.authenticated) coordinator.expire();
  };
}
