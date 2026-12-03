<script setup lang="ts">
import WorkflowRecordPicker from './WorkflowRecordPicker.vue';
import WorkflowValue from './WorkflowValue.vue';
import type { ReferenceOption } from '../application/reference-options';
const props = defineProps<{
  modelValue: unknown;
  objectKey: string;
  sources: ReferenceOption[];
  label: string;
  scope?: 'active' | 'trash';
}>();
const emit = defineEmits<{ 'update:modelValue': [unknown]; invalid: [boolean] }>();
</script>
<template>
  <WorkflowValue
    :model-value="modelValue"
    :sources="sources"
    :label="label"
    :expected="{ kind: 'record_id', objects: [props.objectKey] }"
    :literal-default="null"
    @update:model-value="emit('update:modelValue', $event)"
    @invalid="emit('invalid', $event)"
  >
    <template #literal="{ value, update }">
      <WorkflowRecordPicker
        :objects="objectKey ? [objectKey] : []"
        :model-value="value"
        :scope="scope"
        @update:model-value="update"
      />
    </template>
  </WorkflowValue>
</template>
