<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, reactive, shallowRef, watch } from 'vue';
import { useGanttContext } from '@dizzy_yakov/vue-gantt';
import AppIcon from '@core/ui/AppIcon.vue';
import { usePointerDrag } from '@core/ui/use-pointer-drag';
import { ganttMinutes } from './gantt-dates';

const uiText = useUiText();
const props = defineProps<{ editable: boolean }>();
const emit = defineEmits<{ shift: [id: string, minutes: number] }>();
const axis = useGanttContext();
const drag = shallowRef<{ id: string; offset: number }>();
const pointer = usePointerDrag(undefined, 'horizontal', { threshold: 0 });
watch(
  () => props.editable,
  (editable) => {
    if (!editable) pointer.cancel();
  },
  { flush: 'sync' },
);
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
function begin(event: PointerEvent, id: string) {
  const marker = event.currentTarget;
  if (!props.editable || !(marker instanceof HTMLButtonElement)) return;
  // The Gantt deadlines slot renders directly inside the timeline plot.
  const plot = marker.parentElement;
  if (!plot) return;
  pointer.start(event, marker, () => {
    const origin = event.clientX;
    const scroll = axis.viewport.scrollLeft;
    const offset = (clientX: number) => clientX - origin + axis.viewport.scrollLeft - scroll;
    const preview = reactive({ id, offset: 0 });
    drag.value = preview;
    return {
      move(moveEvent) {
        preview.offset = offset(moveEvent.clientX);
      },
      accepts({ clientX, clientY }) {
        return plot.contains(marker.ownerDocument.elementFromPoint(clientX, clientY));
      },
      finish(release) {
        drag.value = undefined;
        if (!release || !props.editable) return;
        const x = flags.value.find((flag) => flag.id === id)?.x;
        if (x === undefined) return;
        const minutes = Math.round(
          ganttMinutes(axis.xToDate(x), axis.xToDate(x + offset(release.clientX))),
        );
        if (minutes) emit('shift', id, minutes);
      },
    };
  });
}
</script>
<template>
  <UButton
    v-for="flag in flags"
    :key="flag.id"
    class="deadline p-0"
    type="button"
    color="error"
    variant="link"
    size="sm"
    :disabled="!editable"
    :style="{
      left: flag.x + (drag?.id === flag.id ? drag.offset : 0) + 'px',
      top: flag.top + 'px',
      height: flag.height + 'px',
    }"
    :aria-label="uiText('tasksDeadline') + flag.name"
    :title="uiText('tasksDeadline') + flag.name"
    @pointerdown.stop="begin($event, flag.id)"
    @click.stop
    @keydown.left.prevent="emit('shift', flag.id, -60)"
    @keydown.right.prevent="emit('shift', flag.id, 60)"
  >
    <AppIcon name="flag" :size="13" />
  </UButton>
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
