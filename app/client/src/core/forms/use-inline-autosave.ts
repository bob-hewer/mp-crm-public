import { onScopeDispose, ref } from 'vue';

/** Scheduling only: the existing field draft and record command own data and writes. */
export function useInlineAutosave(save: () => Promise<boolean>, delay: number | null = 800) {
  const status = ref<'saved' | 'pending' | 'saving' | 'error'>('saved');
  const saving = ref(false);
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<boolean> | undefined;
  let disposed = false;

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  function schedule() {
    clearTimer();
    status.value = 'pending';
    if (delay !== null) timer = setTimeout(() => void flush(), delay);
  }
  function changed() {
    generation++;
    clearTimer();
    if (active || status.value === 'error') return;
    schedule();
  }
  function discardPending() {
    clearTimer();
    if (!active) status.value = 'saved';
  }
  function flush(): Promise<boolean> {
    if (active) {
      const waiting = active;
      return waiting.then((success) =>
        success && !disposed && status.value === 'pending' ? flush() : success,
      );
    }
    clearTimer();
    const submitted = generation;
    status.value = 'saving';
    saving.value = true;
    active = Promise.resolve()
      .then(save)
      .catch(() => false)
      .then((success) => {
        if (!disposed) {
          if (!success) status.value = 'error';
          else if (submitted !== generation) schedule();
          else status.value = 'saved';
        }
        return success;
      })
      .finally(() => {
        active = undefined;
        saving.value = false;
      });
    return active;
  }
  onScopeDispose(() => {
    disposed = true;
    clearTimer();
  });
  return { status, saving, changed, flush, discardPending };
}
