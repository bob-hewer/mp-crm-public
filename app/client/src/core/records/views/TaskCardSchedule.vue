<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  inject,
  nextTick,
  onScopeDispose,
  provide,
  ref,
  shallowRef,
  watch,
} from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { Temporal } from 'temporal-polyfill';
import TaskCompletionControl from './TaskCompletionControl.vue';
import TaskSchedulePopover from './TaskSchedulePopover.vue';
import EnumEditor from '@core/fields/views/EnumEditor.vue';
import { fieldRuleState } from '@core/filters/field-rules';
import { isEditableField } from '@core/forms/editable-fields';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import { recordFieldValues } from '@core/layouts/record-layout';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useLabels } from '@core/i18n/use-labels';
import { usePreferences } from '@core/preferences/use-preferences';
import { useMinuteSignal } from '@core/ui/use-minute-signal';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '../contracts';
import { taskRowDates } from '../task-row-dates';
import { useRecordActions } from '../use-record-actions';
import { workflowTaskState } from '../workflow-task-state';
import RecordField from './RecordField.vue';
import TaskReminderControl from './TaskReminderControl.vue';
import TaskRepeatControl from './TaskRepeatControl.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useInlineRecordValidation } from '@core/forms/record-validation';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { LocalizedError } from '@core/i18n/localized-error';

const ScheduleResourceCalendar = defineAsyncComponent(
  () => import('@core/resources/ScheduleResourceCalendar.vue'),
);
const props = defineProps<{
  record?: RecordEnvelope;
  values?: RecordValues;
  metadata: ObjectDescriptor;
  disabled: boolean;
  fieldKey?: 'priority';
  mode?: 'create' | 'patch';
  table?: boolean;
  boardOwnerId?: string | null;
}>();
const emit = defineEmits<{ change: [values: RecordValues]; invalid: [value: boolean] }>();
const labels = useLabels();
const validation = useInlineRecordValidation(() => props.metadata.key);
const preferences = usePreferences();
const now = useMinuteSignal(true);
const actions = useRecordActions();
const calendar = computed(
  () => props.metadata.ui.schedule ?? props.metadata.ui.recordViews.calendar,
);
const inheritedContext = inject(fieldRuleContext, undefined);
const contextRecord = computed(() =>
  props.mode === 'create' ? undefined : (props.record ?? inheritedContext?.record?.value),
);
const values = computed(() =>
  recordFieldValues(
    props.metadata.fields,
    contextRecord.value,
    props.mode
      ? (props.values ?? props.record?.values ?? {})
      : (inheritedContext?.values.value ?? props.values ?? props.record?.values ?? {}),
  ),
);
provide(fieldRuleContext, {
  values,
  fields: computed(() => props.metadata.fields),
  metadata: computed(() => props.metadata),
  record: contextRecord,
  persisted: computed(() =>
    recordFieldValues(
      props.metadata.fields,
      contextRecord.value,
      props.mode === 'create'
        ? {}
        : (props.record?.values ?? inheritedContext?.persisted?.value ?? {}),
    ),
  ),
});
const isTask = computed(() => props.metadata.key === 'Task');
function field(key: string | undefined, resultType?: string) {
  return props.metadata.fields.find(
    (item) =>
      item.key === key &&
      item.api.read &&
      (!resultType || item.resultType === resultType) &&
      fieldRuleState(item, values.value, props.metadata.fields).visible,
  );
}
function writable(item?: FieldDescriptor) {
  const mode = props.mode ?? 'patch';
  return (
    !props.disabled &&
    !!item &&
    props.metadata.actions[mode === 'create' ? 'create' : 'update'] &&
    (!props.record || item.inlineEditable) &&
    isEditableField(props.metadata, item, mode) &&
    fieldRuleState(item, values.value, props.metadata.fields).editable
  );
}
const priority = computed(() => {
  const value = field('priority', 'enum');
  return (
    value && {
      ...value,
      required: fieldRuleState(value, values.value, props.metadata.fields).required,
    }
  );
});
const priorityControl = ref<InstanceType<typeof EnumEditor>>();
const priorityDraft = ref<string>();
const priorityError = ref('');
const prioritySaving = ref(false);
const priorityCommitted = shallowRef<RecordEnvelope>();
let priorityGeneration = 0;
watch(
  [
    () => props.metadata.key,
    () => props.record?.objectKey,
    () => props.record?.id,
    () => props.mode,
  ],
  () => {
    priorityGeneration++;
    priorityDraft.value = undefined;
    priorityError.value = '';
    priorityCommitted.value = undefined;
  },
  { flush: 'sync' },
);
onScopeDispose(() => priorityGeneration++);
const priorityRecord = computed(() => {
  const record = props.record;
  const committed = priorityCommitted.value;
  return record &&
    committed &&
    committed.objectKey === record.objectKey &&
    committed.id === record.id &&
    committed.version > record.version
    ? committed
    : record;
});
const priorityInput = computed(() => {
  const value =
    priorityRecord.value !== props.record
      ? priorityRecord.value?.values.priority
      : values.value.priority;
  return priorityDraft.value ?? (typeof value === 'string' ? value : '');
});
async function setPriority(selected: string | boolean) {
  if (!writable(priority.value) || prioritySaving.value || actions.busy.value) return;
  if (typeof selected !== 'string' || (!selected && priority.value?.required)) return;
  validation.clear('priority');
  const patch = { priority: selected || null };
  const record = priorityRecord.value;
  if (!record) {
    emit('change', patch);
    return;
  }
  const generation = priorityGeneration;
  priorityDraft.value = selected;
  priorityError.value = '';
  prioritySaving.value = true;
  emit('invalid', false);
  try {
    const saved = await actions.updateQueued(
      () => priorityRecord.value ?? record,
      patch,
      props.metadata.modelRevision,
      (latest) => latest.values.priority === record.values.priority,
      undefined,
      { errorMode: 'throw' },
    );
    if (generation !== priorityGeneration) return;
    if (!saved) throw new LocalizedError('inlineSaveFailed');
    validation.accepted('priority');
    priorityCommitted.value = saved;
    priorityDraft.value = undefined;
  } catch (reason) {
    if (generation !== priorityGeneration) return;
    const fieldFailure = validation.report(reason, 'priority');
    priorityError.value = fieldFailure
      ? (validation.issues.priority ?? '')
      : publicErrorDescription(reason);
    emit('invalid', true);
  } finally {
    prioritySaving.value = false;
    if (generation === priorityGeneration && priorityError.value) {
      await nextTick();
      const root = priorityControl.value?.$el;
      if (root instanceof HTMLElement)
        root.querySelector<HTMLElement>('.pill-menu-trigger')?.focus();
    }
  }
}
const deadline = computed(() =>
  field(isTask.value ? 'dueAt' : props.metadata.ui.taskDeadlineField),
);
const scheduleVisible = computed(() => isTask.value || !!props.metadata.ui.schedule);
const details = computed(() => {
  if (calendar.value.enabled || !isTask.value) return [];
  const keys = ['allDay', 'startAt', 'scheduledEndAt', 'duration'];
  return keys.flatMap((key) => field(key) ?? []);
});
const completion = computed(() => (props.table ? undefined : field('completed', 'boolean')));
const workflow = computed(() => props.record && workflowTaskState(props.record));
const canComplete = computed(() => !workflow.value && writable(completion.value));
function scheduleValues() {
  const spec = calendar.value;
  if (!spec.enabled) return {};
  const start = values.value[spec.startField];
  const end = spec.endField && values.value[spec.endField];
  const dateOnly = props.metadata.fields.some(
    (field) => field.key === spec.startField && field.resultType === 'date',
  );
  const localDate = (value: unknown, inclusiveEnd: boolean) => {
    if (typeof value !== 'string') return undefined;
    return Temporal.PlainDate.from(value)
      .add({ days: inclusiveEnd ? 1 : 0 })
      .toZonedDateTime(effectiveZone(labels.timeZone.value))
      .toInstant()
      .toString();
  };
  return {
    startAt: dateOnly ? localDate(start, false) : start,
    scheduledEndAt: dateOnly ? localDate(end, true) : end,
    allDay: dateOnly || Boolean(spec.allDayField && values.value[spec.allDayField]),
    dueAt: deadline.value && values.value[deadline.value.key],
  };
}
const summary = computed(() =>
  taskRowDates({
    locale: labels.locale.value,
    timeZone: effectiveZone(labels.timeZone.value),
    now: now.value,
    dayStart: preferences.values.value.taskDayStart,
  })(isTask.value ? values.value : scheduleValues()),
);
function complete(value: boolean) {
  if (!canComplete.value) return;
  const record = props.record;
  if (!record) emit('change', { completed: value });
  else if (isTask.value)
    void actions.taskOutcome(record, value ? 'success' : 'open', props.metadata.modelRevision);
  else void actions.update(record, { completed: value }, props.metadata.modelRevision);
}
</script>

<template>
  <FieldErrorTooltip
    v-if="fieldKey === 'priority' && priority"
    :error="priorityError || validation.issues.priority"
    interactive
  >
    <template #default="{ invalid, describedBy }">
      <EnumEditor
        ref="priorityControl"
        data-task-priority
        :field="priority"
        :input="priorityInput"
        :object-key="metadata.key"
        :record-id="record?.id"
        :record-version="priorityRecord?.version"
        :model-revision="metadata.modelRevision"
        :label="labels.field(metadata.key, 'priority')"
        :placeholder="labels.field(metadata.key, 'priority')"
        option-icon="i-tabler-flag"
        pills
        :invalid="invalid"
        :described-by="describedBy"
        :disabled="!writable(priority) || prioritySaving || actions.busy.value"
        @change="setPriority"
      />
    </template>
    <template #actions>
      <UButton
        v-if="priorityError"
        type="button"
        color="neutral"
        variant="link"
        size="xs"
        class="justify-self-start p-0 text-white underline hover:text-white"
        data-retry-task-priority
        :disabled="!writable(priority) || prioritySaving || actions.busy.value"
        @click="priorityDraft !== undefined && setPriority(priorityDraft)"
        >{{ labels.t('retry') }}</UButton
      >
    </template>
  </FieldErrorTooltip>
  <div
    v-else-if="fieldKey !== 'priority' && (completion || scheduleVisible)"
    class="flex min-w-0 items-center gap-2"
  >
    <TaskCompletionControl
      v-if="completion"
      class="shrink-0"
      :outcome="values.taskOutcome"
      :completed="values['completed'] === true"
      :disabled="!canComplete || actions.busy.value"
      :label="labels.field('Task', 'completed')"
      @change="complete($event === true)"
    />
    <span
      v-if="completion && scheduleVisible"
      aria-hidden="true"
      class="h-3.5 border-l border-default"
    />
    <TaskSchedulePopover
      v-if="scheduleVisible"
      :metadata="metadata"
      :record="record"
      :values="values"
      :mode="mode"
      :disabled="disabled"
      :summary="summary"
      :label="table ? labels.t('recordSchedule') : undefined"
      :can-schedule="calendar.enabled"
      :deadline="deadline"
      @change="emit('change', $event)"
      @invalid="emit('invalid', $event)"
    >
      <template #controls>
        <div v-if="isTask && record" class="mt-2 grid justify-items-start gap-2">
          <TaskRepeatControl
            v-if="!workflow && metadata.actions['update'] && deadline"
            :record="record"
            :model-revision="metadata.modelRevision"
            :disabled="disabled || actions.busy.value"
          />
          <ScheduleResourceCalendar
            v-if="boardOwnerId && typeof record.values.boardId === 'string'"
            :owner-id="boardOwnerId"
            :board-id="record.values.boardId"
            :record="record"
          />
          <TaskReminderControl :key="record.id" :record="record" :metadata="metadata" />
        </div>
      </template>
      <template v-if="record && details.length" #details>
        <RecordField
          v-for="field in details"
          :key="field.key"
          :field="field"
          :metadata="metadata"
          :record="record"
          :disabled="disabled"
          :label="field.resultType === 'duration' ? labels.t('durationField') : undefined"
        />
      </template>
    </TaskSchedulePopover>
  </div>
</template>
