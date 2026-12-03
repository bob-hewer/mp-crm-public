<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { computed, ref } from 'vue';
import { useGanttContext } from '@dizzy_yakov/vue-gantt';
import { ganttMinutes } from './gantt-dates';
import AppIcon from '@core/ui/AppIcon.vue';
const uiText = useUiText();
const props = defineProps<{ editable: boolean }>();
const emit = defineEmits<{ shift: [id: string, minutes: number] }>();
const axis = useGanttContext();
const drag = ref<{ id: string; pointer: number; origin: number; offset: number; scroll: number }>();
const flags = computed(() =>
  axis.visibleTasks.value.flatMap((task) => {
    if (!task.deadline) return [];
    const band = axis.taskBand(task);
    return [
      {
        id: task.id,
        name: task.name,
        x: axis.dateToX(task.deadline),
        top: band.top,
        height: band.height,
      },
    ];
  }),
);
function begin(e: PointerEvent, id: string) {
  if (!props.editable || e.button !== 0) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  drag.value = {
    id,
    pointer: e.pointerId,
    origin: e.clientX,
    offset: 0,
    scroll: axis.viewport.scrollLeft,
  };
}
function move(e: PointerEvent) {
  if (drag.value?.pointer === e.pointerId)
    drag.value.offset =
      e.clientX - drag.value.origin + axis.viewport.scrollLeft - drag.value.scroll;
}
function end(e: PointerEvent, x: number) {
  if (drag.value?.pointer !== e.pointerId) return;
  move(e);
  const minutes = Math.round(ganttMinutes(axis.xToDate(x), axis.xToDate(x + drag.value.offset)));
  if (minutes) emit('shift', drag.value.id, minutes);
  drag.value = undefined;
}
</script>
<template>
  <button
    v-for="flag in flags"
    :key="flag.id"
    class="deadline"
    :disabled="!editable"
    :style="{
      left: flag.x + (drag?.id === flag.id ? drag.offset : 0) + 'px',
      top: flag.top + 'px',
      height: flag.height + 'px',
    }"
    :aria-label="uiText('tasksDeadline') + flag.name"
    :title="uiText('tasksDeadline') + flag.name"
    @pointerdown.stop="begin($event, flag.id)"
    @pointermove.stop="move"
    @pointerup.stop="end($event, flag.x)"
    @pointercancel="drag = undefined"
    @click.stop
    @keydown.left.prevent="emit('shift', flag.id, -60)"
    @keydown.right.prevent="emit('shift', flag.id, 60)"
  >
    <AppIcon name="flag" :size="13" />
  </button>
</template>
<style scoped>
.deadline {
  position: absolute;
  z-index: 5;
  border-left: 2px solid var(--ui-error);
  color: var(--ui-error);
  width: 16px;
  display: flex;
  align-items: flex-start;
  cursor: ew-resize;
  touch-action: none;
  pointer-events: auto;
}
</style>
