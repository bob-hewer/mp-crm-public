<script setup lang="ts">
import { computed } from 'vue';
import type { FieldDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import { fieldReferenceTarget } from '@core/metadata/field-reference';
import type { ConditionMetadata } from './condition-types';
import RelationInput from '@core/relations/views/RelationInput.vue';
import { relationReferences, relationValue } from '@core/relations/relation-values';
const props = defineProps<{
  metadata: ConditionMetadata;
  field: FieldDescriptor;
  relation: RelationDescriptor;
  operator: string;
  modelValue: string | boolean;
  disabled?: boolean;
  invalid?: boolean;
  substitutionLabel?: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const scalarReference = computed(() => Boolean(fieldReferenceTarget(props.field)));
const selection = computed(() => {
  if (scalarReference.value) {
    let value: unknown = props.modelValue;
    if (pickerRelation.value.cardinality === 'many') {
      try {
        value = JSON.parse(String(value));
      } catch {
        value = [];
      }
    }
    const references = relationReferences(value || null, pickerRelation.value);
    return pickerRelation.value.cardinality === 'many' ? references : (references[0] ?? null);
  }
  try {
    return JSON.parse(String(props.modelValue)) as unknown;
  } catch {
    return null;
  }
});
const pickerRelation = computed<RelationDescriptor>(() => ({
  ...props.relation,
  cardinality: ['in', 'not_in'].includes(props.operator) ? 'many' : 'one',
}));
const showChips = computed(
  () =>
    !props.substitutionLabel &&
    (props.relation.cardinality === 'many' || pickerRelation.value.cardinality === 'many'),
);
function change(value: unknown) {
  if (!scalarReference.value) {
    emit('update:modelValue', JSON.stringify(value));
    return;
  }
  const scalar = relationValue(
    relationReferences(value, pickerRelation.value),
    pickerRelation.value,
  );
  emit(
    'update:modelValue',
    Array.isArray(scalar) ? JSON.stringify(scalar) : typeof scalar === 'string' ? scalar : '',
  );
}
</script>
<template>
  <RelationInput
    :metadata="metadata"
    :field="{ ...field, config: { ...field.config, allowCreate: false } }"
    :relation="pickerRelation"
    :model-value="selection"
    :disabled="disabled"
    :invalid="invalid"
    :substitution-label="substitutionLabel"
    :compact="showChips"
    :chips="showChips"
    inline-picker
    selection-only
    :candidate-source="scalarReference ? 'labels' : metadata.referenceCandidates?.[field.key]"
    @update:model-value="change"
  >
    <template v-if="$slots.fx" #fx><slot name="fx" /></template>
  </RelationInput>
</template>
