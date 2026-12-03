<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { KanbanSlot } from './use-kanban-drag';
const props = defineProps<{
  dropSlot?: KanbanSlot;
  draggingId?: string;
  headerBindings?: object;
  cardsAttrs?: Record<string, unknown>;
}>();
const shell = ref<HTMLElement>();
const cards = ref<HTMLElement>();
watch(
  [() => props.dropSlot?.before, () => props.dropSlot?.option, () => props.draggingId],
  async () => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const nodes = Array.from(
      cards.value?.querySelectorAll<HTMLElement>('.kanban-card[data-kanban-record]') ?? [],
    );
    const positions = new Map(nodes.map((node) => [node, node.getBoundingClientRect().top]));
    await nextTick();
    const connected = nodes.filter((node) => node.isConnected);
    // Cancel/write, then measure all final positions, then animate/write. The
    // previous per-card read/write sequence forced repeated layouts on crossing.
    for (const node of connected) node.getAnimations?.().forEach((animation) => animation.cancel());
    const deltas = connected.map(
      (node) => [node, positions.get(node)! - node.getBoundingClientRect().top] as const,
    );
    for (const [node, delta] of deltas) {
      if (delta)
        node
          .animate?.([{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }], {
            duration: 160,
            easing: 'ease-out',
          })
          .finished.catch(() => undefined);
    }
  },
);
defineExpose({ shell, cards });
</script>
<template>
  <section
    ref="shell"
    class="kanban-column kanban-column--expanded flex shrink-0 flex-col rounded-md border border-border bg-muted/30"
  >
    <header class="shrink-0 px-3 pt-2 text-sm" v-bind="headerBindings">
      <slot name="header" />
    </header>
    <div ref="cards" class="kanban-cards relative overflow-y-auto grow min-h-0" v-bind="cardsAttrs">
      <slot />
    </div>
  </section>
</template>
