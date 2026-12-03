import { computed, nextTick, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';

/** Keep lightweight size placeholders; mount expensive contents only near the viewport. */
export function useVirtualContent(
  root: Ref<HTMLElement | undefined>,
  keys: () => readonly string[],
  options: { estimate: () => number; gap?: number; offset?: number; retainVisited?: boolean },
) {
  const top = ref(0);
  const viewport = ref(0);
  const sizes = shallowRef(new Map<string, number>());
  const measuredEstimate = ref<number>();
  const retained = new Set<string>();
  const pinned = ref<string>();
  let observer: ResizeObserver | undefined;
  const elements = new Map<string, HTMLElement>();
  const offsets = computed(() => {
    let position = options.offset ?? 0;
    return keys().map((key) => {
      const height = sizes.value.get(key) ?? measuredEstimate.value ?? options.estimate();
      const item = { key, start: position, end: position + height };
      position = item.end + (options.gap ?? 0);
      return item;
    });
  });
  const visible = computed(() => {
    const items = offsets.value;
    let first = items.findIndex((item) => item.end >= top.value);
    if (first < 0) first = Math.max(0, items.length - 1);
    let last = first;
    while (last < items.length && items[last]!.start <= top.value + viewport.value) last++;
    const result = new Set(items.slice(Math.max(0, first - 2), last + 2).map((item) => item.key));
    if (pinned.value) result.add(pinned.value);
    if (options.retainVisited) {
      for (const key of result) retained.add(key);
      for (const key of retained) result.add(key);
    }
    return result;
  });
  function sync() {
    if (!root.value) return;
    top.value = root.value.scrollTop;
    viewport.value = root.value.clientHeight;
  }
  function measure(entries: ResizeObserverEntry[]) {
    let next: Map<string, number> | undefined;
    for (const entry of entries) {
      const key = (entry.target as HTMLElement).dataset['virtualItem'];
      if (!key) {
        sync();
        continue;
      }
      const height =
        entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
      if (height > 0 && sizes.value.get(key) !== height) {
        next ??= new Map(sizes.value);
        next.set(key, height);
      }
    }
    if (next) {
      if (measuredEstimate.value === undefined) {
        const heights = [...next.values()].sort((a, b) => a - b);
        measuredEstimate.value = heights[Math.floor(heights.length / 2)];
      }
      sizes.value = next;
    }
  }
  watch(
    root,
    (element, previous) => {
      if (previous) {
        previous.removeEventListener('scroll', sync);
        observer?.unobserve(previous);
      }
      if (!element) return;
      observer ??= new ResizeObserver(measure);
      observer.observe(element);
      for (const node of elements.values()) observer.observe(node);
      element.addEventListener('scroll', sync, { passive: true });
      sync();
    },
    { flush: 'post' },
  );
  watch(keys, (values) => {
    const present = new Set(values);
    for (const key of retained) if (!present.has(key)) retained.delete(key);
    if (pinned.value && !present.has(pinned.value)) pinned.value = undefined;
    void nextTick(sync);
  });
  watch(options.estimate, () => {
    sizes.value = new Map();
    measuredEstimate.value = undefined;
    void nextTick(sync);
  });
  onScopeDispose(() => {
    root.value?.removeEventListener('scroll', sync);
    observer?.disconnect();
  });
  return {
    visible,
    height: (key: string) => sizes.value.get(key) ?? measuredEstimate.value ?? options.estimate(),
    pin: (key: string) => {
      pinned.value = key;
    },
    measure: (key: string, element: Element | null) => {
      const previous = elements.get(key);
      if (previous === element) return;
      if (previous) observer?.unobserve(previous);
      if (element instanceof HTMLElement) {
        elements.set(key, element);
        observer?.observe(element);
      } else elements.delete(key);
    },
  };
}
