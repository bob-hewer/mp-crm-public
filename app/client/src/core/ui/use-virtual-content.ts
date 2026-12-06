import {
  observeElementOffset,
  observeElementRect,
  useVirtualizer,
  type Virtualizer,
} from '@tanstack/vue-virtual';
import { computed, onScopeDispose, ref, watch, type ComponentPublicInstance, type Ref } from 'vue';

/** Keep lightweight size placeholders; mount expensive contents only near the viewport. */
export function useVirtualContent(
  root: Ref<HTMLElement | undefined>,
  keys: () => readonly string[],
  options: {
    estimate: () => number;
    gap?: number;
    scrollMargin?: () => number;
    retainVisited?: boolean;
  },
) {
  const itemKeys = computed(keys);
  const measuredEstimate = ref<number>();
  const estimatedSize = computed(() => measuredEstimate.value ?? options.estimate());
  const retained = new Set<string>();
  const pinned = ref<string>();
  let firstMeasurements: Map<string, number> | undefined;

  function measureElement(
    element: HTMLElement,
    entry: ResizeObserverEntry | undefined,
    instance: Virtualizer<HTMLElement, HTMLElement>,
  ) {
    const key = instance.options.getItemKey(instance.indexFromElement(element)) as string;
    const cached = instance.itemSizeCache.get(key);
    // Ref registration and hidden elements have no settled size. Retain the
    // estimate until the observer delivers a positive measurement.
    const height =
      entry && (entry.borderBoxSize[0]?.blockSize ?? element.getBoundingClientRect().height);
    if (!height || height < 0) return cached ?? estimatedSize.value;
    if (measuredEstimate.value === undefined) {
      if (!firstMeasurements) {
        const sample = new Map<string, number>();
        firstMeasurements = sample;
        queueMicrotask(() => {
          if (firstMeasurements !== sample) return;
          firstMeasurements = undefined;
          const heights = [...sample.values()].sort((a, b) => a - b);
          // Keep the first measured sizes even when they matched the original estimate.
          for (const [key, height] of sample) instance.itemSizeCache.set(key, height);
          measuredEstimate.value = heights[Math.floor(heights.length / 2)];
        });
      }
      firstMeasurements.set(key, height);
    }
    return height;
  }

  const virtual = useVirtualizer<HTMLElement, HTMLElement>(
    computed(() => {
      const currentKeys = itemKeys.value;
      const fallback = estimatedSize.value;
      return {
        count: currentKeys.length,
        getItemKey: (index: number) => currentKeys[index]!,
        getScrollElement: () => root.value ?? null,
        estimateSize: () => fallback,
        initialRect: { width: 0, height: 1 },
        overscan: 2,
        gap: options.gap ?? 0,
        scrollMargin: options.scrollMargin?.() ?? 0,
        indexAttribute: 'data-virtual-index',
        measureElement,
        // Changing a placeholder can expose another card at the same observer depth.
        useAnimationFrameWithResizeObserver: true,
        // Physical rows and cards control layout and native scroll anchoring.
        scrollToFn: () => {},
        observeElementRect: (instance, notify) =>
          observeElementRect(instance, ({ width }) =>
            notify({ width, height: Math.max(1, instance.scrollElement?.clientHeight ?? 0) }),
          ),
        observeElementOffset: (instance, notify) => {
          const dispose = observeElementOffset(instance, notify);
          notify(instance.scrollElement?.scrollTop ?? 0, false);
          return dispose;
        },
      };
    }),
  );
  const instance = virtual.value;
  instance.shouldAdjustScrollPositionOnItemSizeChange = () => false;

  const visible = computed(() => {
    const result = new Set(virtual.value.getVirtualItems().map((item) => item.key as string));
    if (pinned.value) result.add(pinned.value);
    if (options.retainVisited) {
      for (const key of result) retained.add(key);
      for (const key of retained) result.add(key);
    }
    return result;
  });

  watch(itemKeys, (current, previous) => {
    const present = new Set(current);
    for (const key of previous) {
      if (present.has(key)) continue;
      retained.delete(key);
      firstMeasurements?.delete(key);
      instance.itemSizeCache.delete(key);
    }
    if (pinned.value && !present.has(pinned.value)) pinned.value = undefined;
  });
  watch(options.estimate, () => {
    firstMeasurements = undefined;
    measuredEstimate.value = undefined;
    instance.measure();
  });
  onScopeDispose(() => {
    firstMeasurements = undefined;
  });

  return {
    visible,
    height: (key: string) => virtual.value.itemSizeCache.get(key) ?? estimatedSize.value,
    pin: (key: string) => {
      pinned.value = key;
    },
    measure: (element: Element | ComponentPublicInstance | null) => {
      // Function refs run while Vue patches a row, so read the stable instance
      // without subscribing each row to every virtualizer update.
      instance.measureElement(element instanceof HTMLElement ? element : null);
    },
  };
}
