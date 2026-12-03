import { computed, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';

const now = ref(Date.now());
let consumers = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const minute = 60_000;
function synchronize() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  now.value = Date.now();
  if (consumers && !document.hidden) timer = setTimeout(synchronize, minute - (now.value % minute));
}

/** One visible minute clock, owned only while active display consumers need it. */
export function useMinuteSignal(enabled: MaybeRefOrGetter<boolean>) {
  watch(
    () => toValue(enabled),
    (active, _previous, cleanup) => {
      if (!active) return;
      if (++consumers === 1) {
        document.addEventListener('visibilitychange', synchronize);
        synchronize();
      }
      cleanup(() => {
        if (--consumers === 0) {
          document.removeEventListener('visibilitychange', synchronize);
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
        }
      });
    },
    { immediate: true, flush: 'sync' },
  );
  return computed(() => (toValue(enabled) ? now.value : 0));
}
