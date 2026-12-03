import { effectScope, getCurrentScope, onScopeDispose, ref, type EffectScope, type Ref } from 'vue';
import { useQueryClient, type QueryClient } from '@tanstack/vue-query';

/** Share resource observers within a Query runtime, never component-local editor state. */
export function sharedQueryState<T>(
  setup: (generation: Ref<number>) => T,
  resource?: string,
): () => T {
  const instances = new WeakMap<QueryClient, { scope: EffectScope; value: T; users: number }>();
  return () => {
    if (!getCurrentScope()) throw new Error('Shared query state requires an active effect scope');
    const cache = useQueryClient();
    let instance = instances.get(cache);
    if (!instance) {
      // The first consumer may disappear before the others. Its component scope
      // must not own the shared observers or their nested resource dependencies.
      const scope = effectScope(true);
      try {
        const value = scope.run(() => {
          const generation = ref(0);
          if (resource) {
            const unsubscribe = cache.getQueryCache().subscribe((event) => {
              if (event.type === 'removed' && event.query.queryKey[0] === resource)
                generation.value++;
            });
            onScopeDispose(unsubscribe);
          }
          return setup(generation);
        })!;
        instance = { scope, value, users: 0 };
        instances.set(cache, instance);
      } catch (error) {
        scope.stop();
        throw error;
      }
    }
    const current = instance;
    current.users++;
    onScopeDispose(() => {
      if (--current.users === 0) {
        instances.delete(cache);
        current.scope.stop();
      }
    });
    return current.value;
  };
}
