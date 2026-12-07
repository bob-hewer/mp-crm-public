<script setup lang="ts" generic="T extends { key: string; label: string; reorderable?: boolean }">
import { computed, onBeforeUnmount, ref, watchPostEffect } from 'vue';
import { usePointerDrag } from '@core/ui/use-pointer-drag';

const props = withDefaults(
  defineProps<{
    columns: readonly T[];
    active?: boolean;
    canReorder?: boolean;
    reorder?: (source: string, target: string) => Promise<void>;
  }>(),
  { active: true },
);
const hadVisibleLayout = ref(false);
watchPostEffect(() => {
  // A board revealed with v-show had no previous column positions to animate from.
  hadVisibleLayout.value = props.active;
});
const emit = defineEmits<{ error: [error: unknown] }>();
const surface = ref<HTMLElement>();
defineExpose({ surface });
const preview = ref<{ source: string; target: string; order: string[] }>();
const saving = ref(false);
const ordered = computed(() => {
  if (!preview.value) return props.columns;
  const byKey = new Map(props.columns.map((column) => [column.key, column]));
  return preview.value.order.flatMap((key) => {
    const column = byKey.get(key);
    return column ? [column] : [];
  });
});
const pointer = usePointerDrag();

function start(event: PointerEvent, column: T) {
  const board = surface.value;
  if (!board) return;
  pointer.start(event, board, () => {
    if (
      !props.canReorder ||
      column.reorderable === false ||
      !props.reorder ||
      saving.value ||
      (event.target instanceof Element &&
        event.target.closest(
          'button,a,input,select,textarea,[role="button"],[contenteditable=true]',
        ))
    )
      return;
    const slots = Array.from(board.children).flatMap((node, index) => {
      const item = ordered.value[index];
      if (!item || item.reorderable === false) return [];
      const rect = node.getBoundingClientRect();
      return [
        { key: item.key, left: rect.left + board.scrollLeft, right: rect.right + board.scrollLeft },
      ];
    });
    const slotAt = (event: PointerEvent) => {
      const x = event.clientX + board.scrollLeft;
      return slots.find((slot) => slot.left <= x && x <= slot.right);
    };
    const move = (event: PointerEvent) => {
      const rect = board.getBoundingClientRect();
      if (event.clientX < rect.left + 28) board.scrollLeft -= 16;
      else if (event.clientX > rect.right - 28) board.scrollLeft += 16;
      const target = slotAt(event)?.key;
      if (target && target !== preview.value?.target) {
        const order = props.columns.map((item) => item.key);
        const from = order.indexOf(column.key);
        const to = order.indexOf(target);
        if (from < 0 || to < 0) return pointer.cancel();
        order.splice(to, 0, order.splice(from, 1)[0]!);
        preview.value = { source: column.key, target, order };
      }
    };
    const finish = (event?: PointerEvent) => {
      if (!event || !preview.value || !slotAt(event)) {
        preview.value = undefined;
        return;
      }
      move(event);
      const rect = board.getBoundingClientRect();
      const change = preview.value;
      if (
        change &&
        change.source !== change.target &&
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom
      ) {
        void commit(change);
      } else preview.value = undefined;
    };
    return { move, finish };
  });
}
async function commit(change: NonNullable<typeof preview.value>) {
  try {
    saving.value = true;
    await props.reorder?.(change.source, change.target);
  } catch (error) {
    emit('error', error);
  } finally {
    preview.value = undefined;
    saving.value = false;
  }
}
onBeforeUnmount(pointer.cancel);
</script>
<template>
  <div ref="surface" class="kanban-scroll flex gap-2 overflow-x-auto">
    <TransitionGroup
      :name="active && hadVisibleLayout ? 'kanban-column' : 'kanban-column-inactive'"
    >
      <slot
        v-for="(column, index) in ordered"
        :key="column.key"
        :column="column"
        :index="index"
        :header-bindings="{
          class: canReorder && column.reorderable !== false ? 'kanban-draggable-header' : undefined,
          onPointerdown: (event: PointerEvent) => start(event, column),
        }"
      />
    </TransitionGroup>
  </div>
</template>
<style>
.kanban-draggable-header {
  cursor: grab;
  user-select: none;
  touch-action: pan-y;
}
.kanban-draggable-header:active {
  cursor: grabbing;
}
@media (prefers-reduced-motion: no-preference) {
  .kanban-column-move {
    transition: transform 160ms ease-out;
  }
}
</style>
