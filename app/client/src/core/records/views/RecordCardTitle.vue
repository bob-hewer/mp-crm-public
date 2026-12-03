<script setup lang="ts">
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '../contracts';
import RecordField from './RecordField.vue';
defineProps<{
  field?: FieldDescriptor;
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  disabled: boolean;
  automatic?: boolean;
  title: string;
}>();
</script>
<template>
  <div class="record-card-title min-w-0">
    <RecordField
      v-if="field"
      heading
      :field="field"
      :metadata="metadata"
      :record="record"
      :disabled="disabled"
      :automatic="automatic"
    />
    <h1 v-else class="truncate text-lg font-semibold">{{ title }}</h1>
  </div>
</template>
