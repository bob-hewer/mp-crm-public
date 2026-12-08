<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import FieldControl from '@core/fields/FieldControl.vue';
import { FieldInputError } from '@core/fields/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { inputEntry, draftValue, type DraftEntry } from '@core/forms/record-draft';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { ReferenceOption } from '../application/reference-options';
import RelationInput from '@core/relations/views/RelationInput.vue';
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import { fieldType } from '../application/reference-options';
import WorkflowValue from './WorkflowValue.vue';

const props = defineProps<{
  modelValue: unknown;
  field: FieldDescriptor;
  object: ObjectDescriptor;
  sources: ReferenceOption[];
}>();
const emit = defineEmits<{ 'update:modelValue': [unknown]; invalid: [boolean] }>();
const runtime = requireInjection(fieldsPort),
  labels = useLabels();
const relation = computed(() =>
  props.object.relations.find((item) => item.field === props.field.key),
);
const error = ref<string>(),
  pending = ref<DraftEntry>();
const bindingInvalid = ref(false);
const entry = computed(
  () =>
    pending.value ??
    inputEntry(props.field, props.modelValue, runtime, labels.timeZone.value, labels.locale.value),
);
watch(
  () => props.modelValue,
  () => {
    const hadError = !!error.value;
    pending.value = undefined;
    error.value = undefined;
    if (hadError) emit('invalid', bindingInvalid.value);
  },
);
onBeforeUnmount(() => emit('invalid', false));
function invalid(value: boolean) {
  bindingInvalid.value = value;
  emit('invalid', value || !!error.value);
}
function change(value: DraftEntry) {
  pending.value = value;
  try {
    const result = draftValue(
      props.field,
      value,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
    );
    error.value = undefined;
    emit('invalid', bindingInvalid.value);
    emit('update:modelValue', result);
  } catch (reason) {
    error.value = reason instanceof FieldInputError ? reason.key : 'invalidValue';
    emit('invalid', true);
  }
}
</script>
<template>
  <WorkflowValue
    :model-value="modelValue"
    :sources="sources"
    :label="labels.field(object.key, field.key, field.labelKey)"
    :expected="fieldType(field, object)"
    :literal-error="error ? labels.t(error) : undefined"
    :literal-default="field.valueSchema?.default ?? null"
    @update:model-value="emit('update:modelValue', $event)"
    @invalid="invalid"
  >
    <template
      v-if="relation"
      #segmented-literal="{ value, update, fxLabel, toggleExpression, invalid: relationInvalid }"
    >
      <RelationInput
        :metadata="object"
        :relation="relation"
        :field="field"
        :model-value="value"
        :invalid="relationInvalid"
        @update:model-value="update"
      >
        <template #fx>
          <ExpressionToggle :label="fxLabel" @click="toggleExpression" />
        </template>
      </RelationInput>
    </template>
    <template v-else #segmented-literal="{ fxLabel, toggleExpression, invalid: literalInvalid }">
      <FieldControl
        options-purpose="authoring"
        size="md"
        :field="field"
        :label="labels.field(object.key, field.key, field.labelKey)"
        :input="entry.state === 'null' ? '' : entry.input"
        :control-draft="entry.controls"
        :invalid="literalInvalid"
        :object-key="object.key"
        :model-revision="object.modelRevision"
        @change="change({ state: 'value', input: $event })"
        @pending="change({ ...entry, controls: $event })"
      >
        <template #fx><ExpressionToggle :label="fxLabel" @click="toggleExpression" /></template>
      </FieldControl>
    </template>
  </WorkflowValue>
</template>
