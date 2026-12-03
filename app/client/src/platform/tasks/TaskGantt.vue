<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef, watch } from 'vue';
import {
  Gantt,
  type GanttRowData,
  type GanttMoveEvent,
  type GanttResizeEvent,
  type GanttDependencyChange,
  type GanttDependencyUpdate,
  type GanttUnit,
} from '@dizzy_yakov/vue-gantt';
import '@dizzy_yakov/vue-gantt/styles.css';
import { ru } from 'date-fns/locale/ru';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { useRecordActions } from '@core/records/use-record-actions';
import { recordTitle } from '@core/records/record-title';
import { useTaskBoards } from '@core/records/use-task-boards';
import { ganttDate, ganttMinutes, shiftGanttDate } from './gantt-dates';
import TaskGanttDeadlines from './TaskGanttDeadlines.vue';
const uiText = useUiText();

const props = defineProps<{
  rows: RecordEnvelope[];
  metadata: ObjectDescriptor;
  listId?: string;
}>();
const emit = defineEmits<{ open: [id: string]; reload: [] }>();
const actions = useRecordActions();
const labels = useLabels();
const zone = computed(() => effectiveZone(labels.timeZone.value));
const catalog = useTaskBoards(() => props.listId);
const chart = shallowRef<InstanceType<typeof Gantt>>();
const scales = {
  get month() {
    return translateUi('month');
  },
  get week() {
    return translateUi('week');
  },
  get day() {
    return translateUi('day');
  },
  get hour() {
    return translateUi('tasksHour');
  },
} as const;
const scale = ref<keyof typeof scales>('day');
const tiers = computed<GanttUnit[]>(() =>
  (
    ({
      month: ['year', 'month'],
      week: ['month', 'week'],
      day: ['month', 'day'],
      hour: ['day', 'hour'],
    }) as const
  )[scale.value].slice(),
);
const records = computed(() => new Map(props.rows.map((r) => [r.id, r])));
function date(value: unknown) {
  if (typeof value === 'string')
    return new Date(ganttDate(value, zone.value, 'hour').replace(' ', 'T'));
}
const rows = computed<GanttRowData[]>(() =>
  props.rows.map((row) => {
    const start = date(row.values.startAt) ?? date(row.values.scheduledEndAt);
    const parent = row.relationPreviews?.parent?.items[0]?.id;
    const name = recordTitle(row, props.metadata.titleField);
    return {
      id: row.id,
      name,
      parentId: parent && records.value.has(parent) ? parent : undefined,
      tasks: start
        ? [
            {
              id: row.id,
              name,
              start,
              end: date(row.values.scheduledEndAt) ?? start,
              deadline: date(row.values.dueAt),
              type: catalog.data.value?.types.some(
                (t) => t.id === row.values.typeId && t.isMilestone,
              )
                ? 'milestone'
                : 'task',
              dependencies: row.relationPreviews?.predecessors?.items
                .map((r) => r.id)
                .filter((id) => records.value.has(id)),
            },
          ]
        : [],
    };
  }),
);
const focusedTask = ref<string>();
function focusTask(id: string) {
  focusedTask.value = id;
  chart.value?.scrollToTask(id, { align: 'center', behavior: 'instant' });
}
watch(
  [chart, scale],
  () => {
    const first = rows.value.find((row) => row.tasks?.length)?.id;
    const target =
      focusedTask.value && records.value.has(focusedTask.value) ? focusedTask.value : first;
    if (target) focusTask(target);
  },
  { flush: 'post' },
);

// Keep the axis origin across saves, including moves of the earliest task.
const bounds = shallowRef<{ start: number; end: number }>();
watch(
  rows,
  (items) => {
    const days = items.flatMap((r) =>
      (r.tasks ?? []).flatMap((t) =>
        [t.start, t.end, t.deadline]
          .filter((d): d is Date => d instanceof Date)
          .map((d) => d.getTime()),
      ),
    );
    if (!days.length) return;
    const pad = 7 * 86400000;
    const start = Math.min(...days),
      end = Math.max(...days);
    if (!bounds.value) bounds.value = { start: start - pad, end: end + pad };
    else if (start < bounds.value.start || end > bounds.value.end)
      bounds.value = {
        start: Math.min(bounds.value.start, start - pad),
        end: Math.max(bounds.value.end, end + pad),
      };
  },
  { immediate: true },
);
const writable = computed(() => !!props.metadata.actions.update && !actions.busy.value);
async function commit(id: string, changes: RecordValues) {
  const row = records.value.get(id);
  if (!row || !Object.keys(changes).length) return;
  try {
    await actions.update(row, changes, props.metadata.modelRevision);
  } finally {
    emit('reload');
  }
}
function shifted(row: RecordEnvelope, key: string, minutes: number) {
  const original = row.values[key];
  if (typeof original !== 'string') return;
  const delta = row.values.allDay ? Math.round(minutes / 1440) * 1440 : Math.round(minutes);
  return delta ? shiftGanttDate(original, delta, zone.value) : undefined;
}
function edit(e: GanttMoveEvent | GanttResizeEvent, resize = false) {
  const row = records.value.get(e.id);
  if (!row || !writable.value) return;
  const changes: RecordValues = {};
  for (const [key, newDate, oldDate] of [
    ['startAt', e.start, e.task.start],
    ['scheduledEndAt', e.end, e.task.end],
  ] as const) {
    const after = shifted(row, key, ganttMinutes(oldDate, newDate));
    if (after) changes[key] = after;
  }
  if (resize && changes.startAt && !changes.scheduledEndAt && row.values.scheduledEndAt)
    changes.scheduledEndAt = row.values.scheduledEndAt;
  void commit(e.id, changes);
}
function deadline(id: string, minutes: number) {
  const row = records.value.get(id);
  if (!row || !writable.value) return;
  const after = shifted(row, 'dueAt', minutes);
  if (after) void commit(id, { dueAt: after });
}
function link(e: GanttDependencyChange, remove = false) {
  if (props.metadata.actions.relate)
    void commit(e.to, {
      predecessors: { add: remove ? [] : [e.from], remove: remove ? [e.from] : [] },
    });
}
function reroute(edge: GanttDependencyUpdate) {
  if (!props.metadata.actions.relate) return;
  if (edge.to === edge.previous.to && edge.from !== edge.previous.from) {
    void commit(edge.to, { predecessors: { remove: [edge.previous.from], add: [edge.from] } });
  } else if (edge.from === edge.previous.from && edge.to !== edge.previous.to) {
    void commit(edge.from, { successors: { remove: [edge.previous.to], add: [edge.to] } });
  }
}
</script>
<template>
  <div class="min-w-0">
    <div class="mb-2 flex gap-1" role="group" :aria-label="uiText('tasksTimeScale')">
      <UButton
        v-for="(label, key) in scales"
        :key="key"
        color="neutral"
        :variant="scale === key ? 'soft' : 'ghost'"
        :aria-pressed="scale === key"
        @click="scale = key"
        >{{ label }}</UButton
      >
    </div>
    <Gantt
      ref="chart"
      class="task-gantt"
      :rows="rows"
      :locale="labels.locale.value.startsWith('ru') ? ru : undefined"
      :tiers="tiers"
      :start-date="bounds?.start"
      :end-date="bounds?.end"
      :height="'clamp(24rem,65vh,55rem)'"
      :column-width="scale === 'month' ? 140 : scale === 'week' ? 96 : 48"
      :sidebar-width="190"
      :draggable="writable"
      :resizable="writable"
      :linkable="!!metadata.actions.relate"
      keyboard
      @move="edit"
      @resize="edit($event, true)"
      @dependency-create="link"
      @dependency-update="reroute"
      @dependency-remove="link($event, true)"
      @row-click="focusTask($event.row.id)"
      @row-dblclick="emit('open', $event.row.id)"
      @task-dblclick="emit('open', $event.task.id)"
      @milestone-dblclick="emit('open', $event.task.id)"
    >
      <template #deadlines><TaskGanttDeadlines :editable="writable" @shift="deadline" /></template>
    </Gantt>
  </div>
</template>
<style scoped>
.task-gantt {
  --gantt-surface: var(--ui-bg);
  --gantt-fg: var(--ui-text);
  --gantt-grid-color: var(--ui-border);
  --gantt-bar-bg: var(--ui-primary);
  --gantt-bar-color: var(--ui-bg);
  --gantt-group-header-bg: var(--ui-bg-muted);
}
</style>
