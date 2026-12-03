import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';

export function useVisibleNotifications(
  root: Ref<HTMLElement | undefined>,
  open: Ref<boolean>,
  entries: Ref<unknown>,
  read: (id: string, source: string) => void,
) {
  const visible = ref(true);
  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  const observed = new Set<HTMLElement>();
  let observer: IntersectionObserver | undefined;
  function cancel(el: HTMLElement) {
    clearTimeout(timers.get(el));
    timers.delete(el);
  }
  function reset() {
    observer?.disconnect();
    observer = undefined;
    for (const el of observed) cancel(el);
    observed.clear();
  }
  function visibility() {
    visible.value = document.visibilityState !== 'hidden';
  }
  onMounted(() => {
    visibility();
    document.addEventListener('visibilitychange', visibility);
  });
  onBeforeUnmount(() => {
    reset();
    document.removeEventListener('visibilitychange', visibility);
  });
  watch([root, open, visible], reset, { flush: 'sync' });
  watch(
    [root, open, visible, entries],
    () => {
      if (
        !open.value ||
        !visible.value ||
        !root.value ||
        typeof IntersectionObserver === 'undefined'
      )
        return;
      observer ??= new IntersectionObserver(
        (events) => {
          for (const { target, isIntersecting, intersectionRatio } of events) {
            const el = target as HTMLElement;
            if (!observed.has(el)) continue;
            if (!isIntersecting || intersectionRatio < 0.5) {
              cancel(el);
              continue;
            }
            if (timers.has(el)) continue;
            timers.set(
              el,
              setTimeout(() => {
                timers.delete(el);
                if (
                  el.dataset.id &&
                  el.dataset.source &&
                  el.dataset.read === 'false' &&
                  visible.value &&
                  open.value
                ) {
                  read(el.dataset.id, el.dataset.source);
                }
              }, 1000),
            );
          }
        },
        { root: root.value, threshold: [0, 0.5] },
      );
      const unread = new Set(root.value.querySelectorAll<HTMLElement>('[data-read="false"]'));
      for (const el of observed)
        if (!unread.has(el)) {
          cancel(el);
          observer.unobserve(el);
          observed.delete(el);
        }
      for (const el of unread)
        if (!observed.has(el)) {
          observed.add(el);
          observer.observe(el);
        }
    },
    { flush: 'post' },
  );
}
