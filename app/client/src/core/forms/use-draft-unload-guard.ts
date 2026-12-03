import { watch } from 'vue';

let applyingClientUpdate = false;

export function reloadForClientUpdate() {
  applyingClientUpdate = true;
  window.location.reload();
}

/** Normal browser navigation does not pass through the Vue router guards. */
export function useDraftUnloadGuard(hasDraft: () => boolean) {
  if (typeof window === 'undefined') return;
  watch(
    hasDraft,
    (active, _, cleanup) => {
      if (!active) return;
      const confirm = (event: BeforeUnloadEvent) => {
        if (applyingClientUpdate) return;
        event.preventDefault();
        event.returnValue = true;
      };
      window.addEventListener('beforeunload', confirm);
      cleanup(() => window.removeEventListener('beforeunload', confirm));
    },
    { immediate: true, flush: 'sync' },
  );
}
