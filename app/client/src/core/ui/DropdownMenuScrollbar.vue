<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useEventListener, useResizeObserver, useTimeoutFn } from '@vueuse/core';
import { injectScrollAreaRootContext, ScrollAreaScrollbar, ScrollAreaThumb } from 'reka-ui';
import { scrollbarHideDelay } from './scrollbar';

const props = defineProps<{ search: string }>();
const overlay = ref<HTMLElement>();
const viewport = ref<HTMLElement | null>(null);
const bounds = ref({ top: '0px', height: '0px' });
const scrollArea = injectScrollAreaRootContext();
const scrolling = ref(false);
const { start: hide } = useTimeoutFn(() => (scrolling.value = false), scrollbarHideDelay, {
  immediate: false,
});

function resize() {
  const element = viewport.value;
  bounds.value = { top: `${element?.offsetTop ?? 0}px`, height: `${element?.offsetHeight ?? 0}px` };
}
function connect() {
  // Nuxt UI owns the viewport, including keyboard navigation and nested menus.
  const element = overlay.value?.parentElement?.querySelector<HTMLElement>(
    ':scope > [data-slot="viewport"]',
  );
  viewport.value = element ?? null;
  scrollArea.onViewportChange(viewport.value);
  const content = element?.firstElementChild;
  scrollArea.content.value = content instanceof HTMLElement ? content : undefined;
  resize();
}
onMounted(connect);
watch(() => props.search, connect, { flush: 'post' });
useResizeObserver(viewport, resize);
useEventListener(
  viewport,
  'scroll',
  () => {
    scrolling.value = true;
    hide();
  },
  { passive: true },
);
</script>

<template>
  <div
    ref="overlay"
    aria-hidden="true"
    class="pointer-events-none absolute! inset-x-0"
    :style="bounds"
    :data-scrolling-axis="scrolling ? 'vertical' : undefined"
  >
    <ScrollAreaScrollbar
      orientation="vertical"
      class="app-scrollbar-track"
      :class="{ 'app-scrollbar-track--active': scrolling }"
      data-menu-scrollbar
      @mousedown.prevent
    >
      <ScrollAreaThumb class="app-scrollbar-thumb" />
    </ScrollAreaScrollbar>
  </div>
</template>
