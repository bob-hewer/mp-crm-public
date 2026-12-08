<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import { effectiveZone, TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { useSession } from '@core/auth/use-session';
import type { WorkflowDefinition } from '../application/workflows-api';
import { workflowValidationAttemptKey } from '../application/workflow-validation';
const uiText = useUiText();
const props = defineProps<{
  trigger: WorkflowDefinition['trigger'];
  objects: ObjectDescriptor[];
}>();
const emit = defineEmits<{
  change: [trigger: WorkflowDefinition['trigger']];
  invalid: [boolean];
}>();
const session = useSession();
const validationAttempted = inject(workflowValidationAttemptKey, ref(false));
const labels = useLabels();
const startField = configuredFieldDescriptor('workflowStartAt', {
  type: 'datetime',
  required: true,
});
const handler = new TemporalHandler('datetime');
const temporalContext = computed(() => ({
  field: startField,
  timeZone: labels.timeZone.value,
  locale: labels.locale.value,
}));
const startInput = ref('');
const startError = ref('');
const startIncomplete = ref(false);
const validationError = computed(() => (startIncomplete.value ? 'invalidDate' : startError.value));
const timer = computed<Record<string, unknown>>(() => {
  const value = props.trigger.config['timer'];
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
});
const fields = computed(
  () =>
    props.objects
      .find((object) => object.key === props.trigger.object_key)
      ?.fields.filter((field) => ['date', 'datetime'].includes(field.type)) ?? [],
);
watch(
  [() => timer.value['startAt'], temporalContext, () => props.trigger.kind],
  ([value]) => {
    try {
      startInput.value = value ? handler.toInput(value, temporalContext.value) : '';
      startError.value = !startInput.value && props.trigger.kind === 'schedule' ? 'required' : '';
    } catch {
      startInput.value = String(value ?? '');
      startError.value = 'invalidDate';
    }
  },
  { immediate: true },
);
watch(validationError, (value) => emit('invalid', Boolean(value)), { immediate: true });
onBeforeUnmount(() => emit('invalid', false));
function changeStart(value: string | boolean) {
  startInput.value = String(value);
  try {
    const instant = handler.fromInput(value, temporalContext.value);
    startError.value = '';
    update('startAt', instant);
  } catch {
    startError.value = value ? 'invalidDate' : 'required';
  }
}
function update(key: string, value: unknown) {
  const defaults =
    props.trigger.kind === 'schedule'
      ? { startAt: new Date().toISOString(), intervalSeconds: null }
      : {
          fieldKey: fields.value[0]?.key ?? '',
          offsetSeconds: 0,
          timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
        };
  emit('change', {
    ...props.trigger,
    config: {
      ...props.trigger.config,
      timer: { actorId: session.user.value?.id ?? '', ...defaults, ...timer.value, [key]: value },
    },
  });
}
</script>
<template>
  <section class="mb-4 grid gap-4 rounded-xl border border-default p-4">
    <p class="text-sm text-muted">{{ labels.t('workflowSystemExecutor') }}</p>
    <template v-if="trigger.kind === 'schedule'">
      <div
        role="group"
        :aria-label="uiText('automationsFirstRun')"
        :aria-invalid="validationAttempted && Boolean(validationError)"
        class="grid gap-1 text-sm"
      >
        <span>{{ uiText('automationsFirstRun') }}</span>
        <DateEditor
          :field="startField"
          :input="startInput"
          :label="uiText('automationsFirstRun')"
          @change="changeStart"
          @incomplete="startIncomplete = $event"
        />
        <p v-if="validationAttempted && validationError" role="alert" class="text-sm text-error">
          {{ labels.t(validationError) }}
        </p>
        <span class="text-xs text-muted"
          >{{ uiText('automationsTimeZone') }} {{ effectiveZone(labels.timeZone.value) }}</span
        >
      </div>
      <UFormField :label="uiText('automationsRepeatEveryNMinutesLeaveBlankFor')">
        <NumericInput
          min="1"
          max="525600"
          :model-value="
            typeof timer['intervalSeconds'] === 'number'
              ? String(timer['intervalSeconds'] / 60)
              : ''
          "
          @update:model-value="
            update(
              'intervalSeconds',
              $event !== '' && $event !== undefined ? Number($event) * 60 : null,
            )
          "
        />
      </UFormField>
    </template>
    <template v-else>
      <UFormField :label="uiText('automationsDateField')">
        <USelect
          :model-value="String(timer['fieldKey'] ?? '')"
          :items="
            fields.map((field) => ({
              value: field.key,
              label: labels.field(trigger.object_key ?? '', field.key),
            }))
          "
          :placeholder="uiText('importChooseField')"
          :aria-label="uiText('automationsDateField')"
          @update:model-value="update('fieldKey', $event)"
        />
      </UFormField>
      <UFormField :label="uiText('automationsOffsetInMinutesNegativeForBeforePositive')">
        <NumericInput
          min="-525600"
          max="525600"
          :model-value="String(Number(timer['offsetSeconds'] ?? 0) / 60)"
          @update:model-value="update('offsetSeconds', Number($event) * 60)"
        />
      </UFormField>
      <UFormField :label="uiText('automationsTimeZoneForDatesWithoutATime')">
        <NumericInput
          min="-840"
          max="840"
          :model-value="String(timer['timezoneOffsetMinutes'] ?? -new Date().getTimezoneOffset())"
          @update:model-value="update('timezoneOffsetMinutes', Number($event))"
        />
      </UFormField>
    </template>
  </section>
</template>
<style scoped>
label {
  display: grid;
  gap: 0.25rem;
  font-size: 0.875rem;
}
</style>
