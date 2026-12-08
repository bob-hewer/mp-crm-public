<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UTooltip from '@nuxt/ui/components/Tooltip.vue';
import { fieldRuleState } from '@core/filters/field-rules';
import { isEditableField } from '@core/forms/editable-fields';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor, FieldDescriptor } from '@core/metadata/contracts';
import CalendarScheduleFields from '@core/presentation/calendar/CalendarScheduleFields.vue';
import { pointerAnchor } from '@core/ui/pointer-anchor';
import type { RecordEnvelope, RecordValues } from '../contracts';
import { useInlineRecordValidation } from '@core/forms/record-validation';
import { useRecordActions } from '../use-record-actions';
import TaskDeadlineEditor from './TaskDeadlineEditor.vue';

const props = defineProps<{
  metadata: ObjectDescriptor;
  record?: RecordEnvelope;
  values: RecordValues;
  disabled: boolean;
  deadline?: FieldDescriptor;
  canSchedule: boolean;
  summary?: { text: string; tone: string } | null;
  label?: string;
  compact?: boolean;
  mode?: 'create' | 'patch';
}>();
const emit = defineEmits<{ change: [values: RecordValues]; invalid: [value: boolean] }>();
const labels = useLabels();
const scheduleInvalid = ref(false);
const deadlineInvalid = ref(false);
let deadlineRevision = 0;
watch(
  () => scheduleInvalid.value || deadlineInvalid.value,
  (value) => emit('invalid', value),
);
onBeforeUnmount(() => emit('invalid', false));
function setDeadlineInvalid(value: boolean) {
  if (value) deadlineRevision++;
  deadlineInvalid.value = value;
}
const validation = useInlineRecordValidation(() => props.metadata.key);
const actions = useRecordActions();
const deadlineDraft = ref<string | null>();
watch(
  () => props.record?.id,
  () => {
    deadlineRevision++;
    deadlineDraft.value = undefined;
  },
);
const calendar = computed(
  () => props.metadata.ui.schedule ?? props.metadata.ui.recordViews.calendar,
);
const reference = shallowRef<ReturnType<typeof pointerAnchor>>();
const deadlineRules = computed(
  () => props.deadline && fieldRuleState(props.deadline, props.values, props.metadata.fields),
);
async function setDeadline(value: string | null) {
  const field = props.deadline;
  if (!field) return;
  validation.clear(field.key);
  const values = { [field.key]: value };
  const record = props.record;
  if (!record) emit('change', values);
  else {
    const before = record.values[field.key];
    const revision = ++deadlineRevision;
    deadlineDraft.value = value;
    const saved = await actions.updateQueued(
      () => props.record ?? record,
      values,
      props.metadata.modelRevision,
      (latest) => latest.values[field.key] === before,
      undefined,
      { canDispatch: () => !deadlineInvalid.value && deadlineRevision === revision },
    );
    if (saved && revision === deadlineRevision) deadlineDraft.value = undefined;
  }
}
</script>

<template>
  <UPopover
    :reference="reference"
    :content="{
      align: 'start',
      collisionPadding: 8,
      onOpenAutoFocus: (event: Event) => event.preventDefault(),
    }"
    :ui="{
      content:
        'w-[30rem] max-w-[var(--reka-popper-available-width)] max-h-[var(--reka-popper-available-height)] overflow-auto p-3',
    }"
  >
    <UTooltip :text="label ?? labels.t('taskDatesAndReminders')">
      <UButton
        size="sm"
        variant="ghost"
        icon="i-tabler-calendar-event"
        :aria-label="label ?? labels.t('taskDatesAndReminders')"
        :color="summary?.tone === 'overdue' ? 'error' : 'neutral'"
        class="task-schedule-trigger inline-flex min-w-0 items-center leading-none"
        :class="{ 'text-blue-600 dark:text-blue-400': summary?.tone === 'today' }"
        :disabled="disabled"
        @click="reference = pointerAnchor($event)"
      >
        <span v-if="summary || !compact" class="block truncate leading-none">{{
          summary?.text ?? label ?? labels.t('taskDatesAndReminders')
        }}</span>
      </UButton>
    </UTooltip>
    <template #content>
      <CalendarScheduleFields
        v-if="canSchedule && calendar.enabled"
        :key="record?.id"
        :record="record"
        :initial-values="values"
        :metadata="metadata"
        :spec="calendar"
        :disabled="disabled"
        :mode="mode"
        @change="emit('change', $event)"
        @invalid="scheduleInvalid = $event"
      />
      <slot name="controls" />
      <div
        v-if="deadline || $slots.details"
        class="mt-2 grid gap-3 border-t border-default pt-2"
        role="group"
        :aria-label="labels.t('taskDatesAndReminders')"
      >
        <TaskDeadlineEditor
          v-if="deadline && deadlineRules?.visible"
          class="w-[min(100%,max(15rem,58%))]"
          :label="labels.field('Task', 'dueAt')"
          :field="deadline"
          :value="deadlineDraft === undefined ? values[deadline.key] : deadlineDraft"
          :error="validation.issues[deadline.key]"
          :disabled="
            disabled ||
            !deadlineRules?.editable ||
            (!!mode && !isEditableField(metadata, deadline, mode)) ||
            (!!record &&
              (!metadata.actions.update ||
                !deadline.uiEditable ||
                !deadline.inlineEditable ||
                !isEditableField(metadata, deadline, 'patch')))
          "
          @change="setDeadline"
          @invalid="setDeadlineInvalid"
        />
        <slot name="details" />
      </div>
    </template>
  </UPopover>
</template>
