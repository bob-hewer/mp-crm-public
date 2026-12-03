import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import { navigationPaint, type createNavigationFeedback } from '@core/routing/navigation-feedback';

/** Paint the lightweight destination before mounting its controls; retain warmed views. */
export function usePaintedSelection(
  selection: () => string,
  feedback?: ReturnType<typeof createNavigationFeedback>,
  paint: () => Promise<void> = navigationPaint,
) {
  const ready = shallowRef<ReadonlySet<string>>(new Set());
  let disposed = false;
  onScopeDispose(() => {
    disposed = true;
  });
  function mark(key: string) {
    if (!disposed && !ready.value.has(key)) ready.value = new Set([...ready.value, key]);
  }
  watch(
    selection,
    async (key, _old, onCleanup) => {
      if (ready.value.has(key)) return;
      let current = true;
      onCleanup(() => {
        current = false;
      });
      const transition = feedback?.begin();
      await (transition?.ready ?? paint());
      if (current) mark(key);
      await transition?.finish();
    },
    { immediate: true, flush: 'post' },
  );
  return {
    has: (key: string) => ready.value.has(key),
    pending: computed(() => !ready.value.has(selection())),
    async warm(key: string) {
      if (ready.value.has(key)) return;
      await paint();
      mark(key);
    },
  };
}
