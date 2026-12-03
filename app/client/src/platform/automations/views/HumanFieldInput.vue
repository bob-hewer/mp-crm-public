<script setup lang="ts">
import { computed, ref } from 'vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import { inputEntry, type DraftEntry } from '@core/forms/record-draft';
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
const pending = ref<DraftEntry>();
const error = ref<string>();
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
    let result =
      value.state === 'null'
        ? null
        : runtime.resolve(descriptor.value).handler.fromInput(value.input, {
            field: descriptor.value,
            timeZone: labels.timeZone.value,
            locale: labels.locale.value,
          });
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
  <div
    v-if="['relation', 'relation_many'].includes(field.kind)"
    class="grid min-w-0 content-start items-start gap-2"
  >
    <span class="text-sm">{{ label }}{{ field.required ? ' *' : '' }}</span
    ><WorkflowRecordPicker
      :objects="field.allowedObjects"
      :multiple="field.kind === 'relation_many'"
      :model-value="modelValue"
      :disabled="disabled"
      @update:model-value="emit('update:modelValue', $event)"
    />
  </div>
  <FieldEditor
    v-else
    :field="descriptor"
    :label="label"
    :entry="entry"
    :error="error"
    :disabled="disabled"
    @change="change"
  />
  <p v-if="requiredError" class="text-sm text-error" role="alert">
    {{ label }} — {{ labels.t('required') }}
  </p>
</template>
