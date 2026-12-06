<script setup lang="ts" generic="T extends { key: string; label: string; reorderable?: boolean }">
import { computed, onBeforeUnmount, ref, watchPostEffect } from 'vue';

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
let gesture:
  | {
      id: number;
      x: number;
      y: number;
      key: string;
      slots: { key: string; left: number; right: number }[];
    }
  | undefined;
function clear() {
  gesture = undefined;
  window.removeEventListener('pointermove', move);
  window.removeEventListener('pointerup', finish);
  window.removeEventListener('pointercancel', cancel);
  window.removeEventListener('blur', cancel);
  window.removeEventListener('keydown', keydown);
}
function cancel() {
  if (!gesture) return;
  clear();
  preview.value = undefined;
}
function keydown(event: KeyboardEvent) {
  if (event.key === 'Escape') cancel();
}
function start(event: PointerEvent, column: T) {
  const board = surface.value;
  if (
    !board ||
    !props.canReorder ||
    column.reorderable === false ||
    !props.reorder ||
    saving.value ||
    gesture ||
    event.button !== 0 ||
    (event.target instanceof Element &&
      event.target.closest('button,a,input,select,textarea,[role="button"],[contenteditable=true]'))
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
  gesture = { id: event.pointerId, key: column.key, x: event.clientX, y: event.clientY, slots };
  window.addEventListener('pointermove', move, { passive: false });
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('blur', cancel);
  window.addEventListener('keydown', keydown);
}
function move(event: PointerEvent) {
  const board = surface.value;
  if (!board || !gesture || event.pointerId !== gesture.id) return;
  if (!preview.value && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5)
    return;
  event.preventDefault();
  const rect = board.getBoundingClientRect();
  if (event.clientX < rect.left + 28) board.scrollLeft -= 16;
  else if (event.clientX > rect.right - 28) board.scrollLeft += 16;
  const x = event.clientX + board.scrollLeft;
  const target = gesture.slots.find((slot) => slot.left <= x && x <= slot.right)?.key;
  if (target && target !== preview.value?.target) {
    const order = props.columns.map((column) => column.key);
    const from = order.indexOf(gesture.key);
    const to = order.indexOf(target);
    if (from < 0 || to < 0) return cancel();
    order.splice(to, 0, order.splice(from, 1)[0]!);
    preview.value = { source: gesture.key, target, order };
  }
}
async function finish(event: PointerEvent) {
  if (!gesture || event.pointerId !== gesture.id) return;
  const board = surface.value;
  const x = event.clientX + (board?.scrollLeft ?? 0);
  const overColumn = gesture.slots.some((slot) => slot.left <= x && x <= slot.right);
  if (overColumn && preview.value) move(event);
  const change = preview.value;
  const rect = board?.getBoundingClientRect();
  clear();
  try {
    if (
      change &&
      change.source !== change.target &&
      overColumn &&
      rect &&
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom
    ) {
      saving.value = true;
      await props.reorder?.(change.source, change.target);
    }
  } catch (error) {
    emit('error', error);
  } finally {
    preview.value = undefined;
    saving.value = false;
  }
}
onBeforeUnmount(cancel);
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
