<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { RouteLocationRaw } from 'vue-router';
import TaskCompletionControl from './TaskCompletionControl.vue';
import type { DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { useLabels } from '@core/i18n/use-labels';
import { usePreferences } from '@core/preferences/use-preferences';
import { useMinuteSignal } from '@core/ui/use-minute-signal';
import { useViewActivity } from '@core/runtime/view-activity';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import OptionPill from '@core/ui/OptionPill.vue';
import type { RecordEnvelope } from '../contracts';
import { recordTitle } from '../record-title';
import { useRecordActions } from '../use-record-actions';
import { sharedTagRelation } from '../tags';
import { workflowTaskState } from '../workflow-task-state';
import { taskRowDates } from '../task-row-dates';
import { useTaskDrag } from '@core/shell/ui-state';
import { projectedTaskRows, type TaskTreeMove } from '../task-tree-move';
import RecordTagRow from './RecordTagRow.vue';
import TaskChildren from './TaskChildren.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import RecordActionMenu from './RecordActionMenu.vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    metadata: ObjectDescriptor;
    records: readonly RecordEnvelope[];
    recordRoute?: (id: string) => RouteLocationRaw;
    extraItems?: (record: RecordEnvelope) => DropdownMenuItem[];
    draggable?: boolean;
    sourceListId?: string;
    crmTree?: boolean;
    sourceBoardOwnerId?: string;
    manualOrder?: boolean;
    depth?: number;
    parentRecord?: RecordEnvelope;
    expandedIds?: Set<string>;
    pendingMoves?: readonly TaskTreeMove[];
    persistMove?: (move: TaskTreeMove) => Promise<boolean>;
    maxDepth?: number;
  }>(),
  { depth: 0, maxDepth: 4 },
);
const emit = defineEmits<{
  open: [id: string];
}>();
const labels = useLabels();
const actions = useRecordActions();
const drag = useTaskDrag();
const rows = computed(() =>
  (props.pendingMoves ?? []).reduce<readonly RecordEnvelope[]>(
    (rows, move) => projectedTaskRows(rows, props.parentRecord?.id, move),
    props.records,
  ),
);
const canParent = computed(
  () =>
    props.depth < props.maxDepth &&
    props.metadata.fields.some((field) => field.key === 'parent' && field.api.write),
);
const acceptsChild = (record: RecordEnvelope) =>
  canParent.value && record.values.completed !== true && record.values.taskOutcome !== 'failure';
const canDrag = (record: RecordEnvelope) =>
  props.draggable && !!props.metadata.actions['update'] && !workflowTaskState(record);
let ownDrag: HTMLElement | undefined;
const completion = computed(() => props.metadata.fields.find((field) => field.key === 'completed'));
const canComplete = computed(() => props.metadata.actions['update'] && completion.value?.api.write);
const tagRelation = computed(() => sharedTagRelation(props.metadata));
const children = computed(() => props.metadata.relations.find((rel) => rel.field === 'subtasks'));
const localExpanded = ref(new Set<string>());
const expanded = computed(() => props.expandedIds ?? localExpanded.value);
function toggle(id: string) {
  if (expanded.value.has(id)) expanded.value.delete(id);
  else expanded.value.add(id);
}
const priorities = computed(() =>
  enumOptions(props.metadata.fields.find((field) => field.key === 'priority')?.config ?? {}),
);
const preferences = usePreferences();
const active = useViewActivity();
const now = useMinuteSignal(() => active() && props.records.length > 0);
const dates = computed(() => {
  const format = taskRowDates({
    locale: labels.locale.value,
    timeZone: effectiveZone(labels.timeZone.value),
    dayStart: preferences.values.value.taskDayStart,
    now: now.value || Date.now(),
  });
  return new Map(rows.value.map((record) => [record.id, format(record.values)]));
});

function complete(record: RecordEnvelope, completed: boolean) {
  if (canComplete.value && !workflowTaskState(record))
    void actions.taskOutcome(record, completed ? 'success' : 'open', props.metadata.modelRevision);
}

function startDrag(event: PointerEvent, record: RecordEnvelope) {
  if (!canDrag(record)) return;
  const control =
    event.target instanceof Element &&
    event.target.closest('a, button, input, [role="checkbox"], [contenteditable]');
  if (control && !control.hasAttribute('data-task-title')) return;
  const owner = event.currentTarget;
  if (!(owner instanceof HTMLElement)) return;
  if (
    drag.start(
      event,
      {
        record,
        treeParent: props.parentRecord,
        sourceListId: props.sourceListId,
        sourceBoardOwnerId: props.sourceBoardOwnerId,
        modelRevision: props.metadata.modelRevision,
      },
      () => rows.value.some((current) => current.id === record.id && canDrag(current)),
    )
  )
    ownDrag = owner;
}

onBeforeUnmount(() => {
  if (ownDrag) drag.cancel(ownDrag);
});

watch(
  () => drag.dropped,
  async (drop) => {
    const target = drop?.target;
    if (
      !drop ||
      (target?.kind !== 'row' && target?.kind !== 'root') ||
      !props.draggable ||
      !props.persistMove
    )
      return;
    if (target.kind === 'root' && props.depth !== 0) return;
    const anchor = rows.value.find((record) => record.id === target.id);
    if (!anchor) return;
    drag.dropped = undefined;
    if (target.kind === 'root') {
      await props.persistMove({ source: drop.source, anchor, placement: 'after', promote: true });
      return;
    }
    if (
      target.placement === 'inside'
        ? !acceptsChild(anchor)
        : !props.manualOrder || drop.source.sourceListId !== props.sourceListId
    )
      return;
    const autoExpand = target.placement === 'inside' && !expanded.value.has(anchor.id);
    if (autoExpand) expanded.value.add(anchor.id);
    const committed = await props.persistMove({
      source: drop.source,
      anchor,
      placement: target.placement,
      parent: props.parentRecord,
    });
    if (
      !committed &&
      autoExpand &&
      !rows.value.find((row) => row.id === anchor.id)?.subtaskCounts?.total
    )
      expanded.value.delete(anchor.id);
  },
);
</script>

<template>
  <ul data-task-tree-rows class="task-rows" :class="{ 'task-rows--dragging': !!drag.dragging }">
    <template v-for="record in rows" :key="record.id">
      <li
        class="task-row group"
        :class="{
          'task-row--nest-target':
            drag.target?.kind === 'row' &&
            drag.target.id === record.id &&
            drag.target.placement === 'inside',
          'select-none': canDrag(record),
        }"
        :data-task-drop="draggable && (acceptsChild(record) || manualOrder) ? record.id : undefined"
        :data-crm-tree="crmTree || undefined"
        :data-task-rank="manualOrder"
        :data-task-parent="acceptsChild(record)"
        :data-task-tree-parent="parentRecord?.id"
        :data-task-list="sourceListId"
        data-task-drop-kind="row"
        @pointerdown="startDrag($event, record)"
      >
        <div class="flex items-center gap-2 min-w-0">
          <div class="task-row-leading">
            <TaskCompletionControl
              v-if="completion?.api.read && typeof record.values.completed === 'boolean'"
              :outcome="record.values.taskOutcome"
              :completed="record.values.completed === true"
              :disabled="!canComplete || actions.busy.value || !!workflowTaskState(record)"
              :label="
                workflowTaskState(record)
                  ? uiText('recordsCompletionIsControlledByAWorkflow')
                  : record.values.completed
                    ? uiText('recordsMarkIncomplete')
                    : uiText('recordsCompleteTask')
              "
              @change="complete(record, $event === true)"
            />
          </div>
          <component
            :is="recordRoute ? 'RouterLink' : 'button'"
            v-bind="recordRoute ? { to: recordRoute(record.id) } : { type: 'button' }"
            draggable="false"
            data-task-title
            class="min-w-0 flex-1 truncate text-left hover:underline"
            :class="{ 'text-muted line-through': record.values.completed === true }"
            @click="!recordRoute && emit('open', record.id)"
          >
            {{ recordTitle(record, metadata.titleField) }}
          </component>
          <template v-if="record.values.priority">
            <OptionPill
              v-for="priority in priorities.filter((o) => o.key === record.values.priority)"
              :key="priority.key"
              icon="flag"
              :color="priority.color"
              :label="labels.enumLabel(metadata.key, 'priority', priority.key, priority.label)"
            />
          </template>
          <span
            v-if="dates.get(record.id)"
            class="max-w-[35%] shrink-0 truncate text-right text-xs"
            :class="{
              'text-error': dates.get(record.id)?.tone === 'overdue',
              'text-blue-600 dark:text-blue-400': dates.get(record.id)?.tone === 'today',
              'text-default': dates.get(record.id)?.tone === 'default',
            }"
            :title="dates.get(record.id)?.text"
            >{{ dates.get(record.id)?.text }}</span
          >
          <RecordActionMenu
            :metadata="metadata"
            :record="record"
            :extra-items="extraItems?.(record)"
          />
        </div>
        <div class="flex min-h-5 items-center gap-2">
          <div class="task-row-leading">
            <button
              v-if="children && record.subtaskCounts?.total && depth < maxDepth"
              type="button"
              :aria-expanded="expanded.has(record.id)"
              :aria-label="
                (expanded.has(record.id)
                  ? uiText('recordsCollapseSubtasks')
                  : uiText('recordsExpandSubtasks')) + recordTitle(record, metadata.titleField)
              "
              class="rounded-sm text-muted hover:text-default"
              @click="toggle(record.id)"
            >
              <AppIcon
                :name="expanded.has(record.id) ? 'chevron-down' : 'chevron-right'"
                :size="14"
                class="size-4"
              />
            </button>
          </div>
          <span
            v-if="record.subtaskCounts?.total"
            class="inline-flex shrink-0 items-center gap-1 text-xs text-muted"
            :title="uiText('recordsCompletedSubtasksTotal')"
          >
            <AppIcon name="subtask" :size="14" class="size-3.5" />{{
              record.subtaskCounts.completed
            }}/{{ record.subtaskCounts.total }}
          </span>
          <RecordTagRow
            v-if="tagRelation"
            :record="record"
            :metadata="metadata"
            :relation="tagRelation"
            :disabled="!!workflowTaskState(record)"
          />
        </div>
      </li>
      <li
        v-if="
          children && expanded.has(record.id) && record.subtaskCounts?.total && depth < maxDepth
        "
        :data-hierarchy-children="record.id"
        class="ml-4 border-l border-border pl-1 sm:ml-5"
      >
        <TaskChildren
          :record="record"
          :relation="children"
          :reveal-pending="
            pendingMoves?.some(
              (move) => move.placement === 'inside' && move.anchor.id === record.id,
            )
          "
          v-slot="{ items }"
        >
          <TaskRows
            :metadata="metadata"
            :records="items"
            :depth="depth + 1"
            :parent-record="record"
            :persist-move="persistMove"
            :pending-moves="pendingMoves"
            :expanded-ids="expanded"
            :max-depth="maxDepth"
            :draggable="draggable"
            :manual-order="manualOrder"
            :record-route="recordRoute"
            :extra-items="extraItems"
            :source-list-id="sourceListId"
            :crm-tree="crmTree"
            :source-board-owner-id="sourceBoardOwnerId"
            @open="emit('open', $event)"
          />
        </TaskChildren>
      </li>
    </template>
    <li
      v-if="depth === 0 && drag.sourceTask?.treeParent && rows.length && persistMove"
      :data-task-drop="rows[rows.length - 1]?.id"
      data-task-drop-kind="root"
      :data-crm-tree="crmTree || undefined"
      aria-hidden="true"
      class="h-10 rounded-md"
      :class="{ 'bg-elevated': drag.target?.kind === 'root' }"
    />
  </ul>
</template>
<style scoped>
.task-rows {
  display: grid;
  gap: 2px;
}
.task-row {
  min-width: 0;
  position: relative;
  isolation: isolate;
  display: grid;
  align-content: center;
  gap: 2px;
  padding: 4px 8px;
  border-radius: var(--radius-md);
}
.task-row [data-task-title]::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 1;
  cursor: pointer;
}
.task-row
  :deep(:is(a, button, input, [role='checkbox'], [role='combobox']):not([data-task-title])) {
  position: relative;
  z-index: 2;
}
.task-rows:not(.task-rows--dragging) > .task-row:hover,
.task-rows:not(.task-rows--dragging) > .task-row:focus-within {
  background-color: var(--surface-hover);
}
.task-row--nest-target {
  background-color: var(--brand-soft);
}
.task-row-leading {
  display: flex;
  width: 18px;
  flex: none;
  justify-content: center;
}
</style>
