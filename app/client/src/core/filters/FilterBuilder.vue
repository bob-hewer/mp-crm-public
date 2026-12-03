<script setup lang="ts">
import FilterBuilderEditor from './FilterBuilderEditor.vue';
import type { ConditionMetadata, ConditionSourceField } from './condition-types';
import type { Filter } from '@core/records/contracts';

// Ordinary record filters keep their concrete public contract. Authoring
// surfaces opt into the generic editor when their operands contain bindings.
defineProps<{
  metadata: ConditionMetadata;
  modelValue: Filter[];
  sourceFields?: ConditionSourceField[];
  validate?: (filters: Filter[]) => void;
  label?: string;
  size?: 'sm' | 'md';
  embedded?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [Filter[]] }>();
</script>
<template>
  <FilterBuilderEditor
    :metadata="metadata"
    :model-value="modelValue"
    :source-fields="sourceFields"
    :validate="validate"
    :label="label"
    :size="size"
    :embedded="embedded"
    @update:model-value="emit('update:modelValue', $event)"
  />
</template>
