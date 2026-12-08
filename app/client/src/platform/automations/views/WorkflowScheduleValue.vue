<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import CalendarScheduleFields from '@core/presentation/calendar/CalendarScheduleFields.vue';
import TaskDeadlineEditor from '@core/records/views/TaskDeadlineEditor.vue';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordValues } from '@core/records/contracts';
import type { ReferenceOption } from '../application/reference-options';
import { workflowBinding } from '../application/workflow-expression';
import { scheduleFieldKeys, scheduleMapping } from '../application/task-node-presets';
import WorkflowRecordValue from './WorkflowRecordValue.vue';
const uiText = useUiText();
const props = defineProps<{
  object: ObjectDescriptor;
  values: Record<string, unknown>;
  sources: ReferenceOption[];
  mode: 'create' | 'patch';
}>();
const emit = defineEmits<{
  change: [RecordValues, string];
  remove: [string[]];
  invalid: [boolean];
}>();
const labels = useLabels();
const mapping = computed(() => scheduleMapping(props.object));
const keys = computed(() => scheduleFieldKeys(props.object));
const fields = computed(() =>
  keys.value.flatMap((key) => props.object.fields.find((field) => field.key === key) ?? []),
);
const deadline = computed(() =>
  fields.value.find(
    (field) =>
      field.key === (props.object.key === 'Task' ? 'dueAt' : props.object.ui.taskDeadlineField),
  ),
);
const expanded = ref(keys.value.some((key) => Object.hasOwn(props.values, key)));
const individually = ref(false);
const dynamic = computed(() => keys.value.some((key) => !!workflowBinding(props.values[key])));
const partial = computed(() => {
  const spec = mapping.value;
  return (
    spec?.enabled &&
    [spec.startField, spec.endField, spec.durationField, spec.allDayField].some(
      (key) => key && !keys.value.includes(key),
    )
  );
});
const individual = computed(() => individually.value || dynamic.value || partial.value);
const errors = ref<Record<string, boolean>>({});
watch(individual, () => {
  errors.value = {};
});
watch(
  () => Object.values(errors.value).some(Boolean),
  (value) => emit('invalid', value),
);
watch(
  () => props.values,
  (values) => {
    if (keys.value.some((key) => Object.hasOwn(values, key))) expanded.value = true;
  },
);
onBeforeUnmount(() => emit('invalid', false));
function change(values: RecordValues) {
  emit('change', values, effectiveZone(labels.timeZone.value));
}
function remove(keys: string[]) {
  for (const key of keys) delete errors.value[key];
  emit('remove', keys);
}
</script>

<template>
  <section
    v-if="mapping?.enabled && keys.length"
    class="rounded border border-default p-3 space-y-3"
    :aria-label="uiText('automationsStepSchedule')"
  >
    <div class="flex items-center justify-between gap-2">
      <h4 class="text-sm font-medium">{{ labels.t('recordSchedule') }}</h4>
      <UButton
        type="button"
        size="xs"
        color="neutral"
        variant="ghost"
        @click="expanded = !expanded"
      >
        {{ expanded ? uiText('presentationCollapseLabel') : uiText('automationsSetDates') }}
      </UButton>
    </div>
    <template v-if="expanded">
      <UButton
        type="button"
        size="xs"
        color="neutral"
        variant="link"
        :disabled="dynamic || partial"
        @click="individually = !individually"
      >
        {{
          individual
            ? uiText('automationsUnifiedDateEditor')
            : uiText('automationsFieldsAndExpressions')
        }}
      </UButton>
      <template v-if="individual">
        <div v-for="field in fields" :key="field.key" class="space-y-1">
          <WorkflowRecordValue
            :object="object"
            :field="field"
            :model-value="values[field.key]"
            :sources="sources"
            @update:model-value="change({ [field.key]: $event })"
            @invalid="errors[field.key] = $event"
          />
          <UButton
            v-if="Object.hasOwn(values, field.key)"
            type="button"
            color="neutral"
            variant="link"
            size="xs"
            @click="remove([field.key])"
            >{{ uiText('automationsLeaveThisFieldUnset') }}</UButton
          >
        </div>
      </template>
      <template v-else>
        <CalendarScheduleFields
          size="md"
          :metadata="object"
          :spec="mapping"
          :initial-values="values"
          :disabled="false"
          :mode="mode"
          @change="change"
          @invalid="errors['interval'] = $event"
        />
        <TaskDeadlineEditor
          size="md"
          v-if="deadline"
          :field="deadline"
          :label="labels.field(object.key, deadline.key)"
          :value="values[deadline.key]"
          :disabled="false"
          @change="change({ [deadline!.key]: $event })"
          @invalid="errors['deadline'] = $event"
        />
      </template>
      <UButton
        v-if="keys.some((key) => Object.hasOwn(values, key))"
        type="button"
        color="neutral"
        variant="link"
        size="xs"
        @click="
          remove(keys);
          expanded = false;
          errors = {};
        "
        >{{ uiText('automationsDoNotSetDatesInThisStep') }}</UButton
      >
    </template>
  </section>
</template>
