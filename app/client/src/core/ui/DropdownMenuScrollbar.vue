<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useResizeObserver } from '@vueuse/core';
import { injectScrollAreaRootContext, ScrollAreaScrollbar, ScrollAreaThumb } from 'reka-ui';

const props = defineProps<{ search: string }>();
const overlay = ref<HTMLElement>();
const viewport = ref<HTMLElement | null>(null);
const bounds = ref({ top: '0px', height: '0px' });
const scrollArea = injectScrollAreaRootContext();

function resize() {
  const element = viewport.value;
  bounds.value = { top: `${element?.offsetTop ?? 0}px`, height: `${element?.offsetHeight ?? 0}px` };
}
function connect() {
  // Nuxt UI owns the viewport. Register it with Reka's scroll area without wrapping the menu items.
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
</script>

<template>
  <div
    ref="overlay"
    aria-hidden="true"
    class="pointer-events-none absolute! inset-x-0"
    :style="bounds"
  >
    <ScrollAreaScrollbar
      orientation="vertical"
      class="pointer-events-auto w-2 touch-none"
      data-menu-scrollbar
      @mousedown.prevent
    >
      <ScrollAreaThumb class="w-full rounded-full bg-neutral-400" />
    </ScrollAreaScrollbar>
  </div>
</template>
