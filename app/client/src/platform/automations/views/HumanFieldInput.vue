<script setup lang="ts">
import { computed } from 'vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import {
  draftValue,
  inputEntry,
  requiredFieldError,
  type DraftEntry,
} from '@core/forms/record-draft';
import UFormField from '@nuxt/ui/components/FormField.vue';
import { FieldInputError } from '@core/fields/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { humanDescriptor, humanText } from '../application/human-field';
import type { HumanField } from '../application/human-tasks-api';
import WorkflowRecordPicker from './WorkflowRecordPicker.vue';
const props = defineProps<{
  field: HumanField;
  modelValue: unknown;
  disabled?: boolean;
  requiredError?: boolean;
  hideLabel?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [unknown]; invalid: [boolean] }>();
const runtime = requireInjection(fieldsPort),
  labels = useLabels();
const descriptor = computed(() => humanDescriptor(props.field, labels.t));
const label = computed(() =>
  props.field.labelObject
    ? labels.field(props.field.labelObject, props.field.key)
    : humanText(props.field.label, props.field.labelKey, labels.t),
);
const pending = defineModel<DraftEntry>('draft');
const error = defineModel<string>('draftError');
const errorKey = computed(
  () => error.value ?? (props.requiredError ? requiredFieldError : undefined),
);
const entry = computed(
  () =>
    pending.value ??
    inputEntry(
      descriptor.value,
      props.modelValue,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    ),
);
function change(value: DraftEntry) {
  pending.value = value;
  try {
    let result = draftValue(
      descriptor.value,
      value,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    );
    if (props.field.kind === 'number' && result !== null) result = Number(result);
    error.value = undefined;
    emit('invalid', false);
    emit('update:modelValue', result);
  } catch (reason) {
    error.value = reason instanceof FieldInputError ? reason.key : 'invalidValue';
    emit('invalid', true);
  }
}
</script>
<template>
  <UFormField
    v-if="['relation', 'relation_many'].includes(field.kind)"
    :label="label"
    :required="field.required"
    :error="requiredError ? labels.t(requiredFieldError) : undefined"
    size="sm"
    :ui="hideLabel ? { labelWrapper: 'sr-only' } : undefined"
  >
    <WorkflowRecordPicker
      size="sm"
      :objects="field.allowedObjects"
      :multiple="field.kind === 'relation_many'"
      :model-value="modelValue"
      :disabled="disabled"
      @update:model-value="emit('update:modelValue', $event)"
    />
  </UFormField>
  <FieldEditor
    v-else
    size="sm"
    :field="descriptor"
    :label="label"
    :hide-label="hideLabel"
    :entry="entry"
    :error="errorKey ? labels.t(errorKey) : undefined"
    :disabled="disabled"
    @change="change"
  />
</template>
