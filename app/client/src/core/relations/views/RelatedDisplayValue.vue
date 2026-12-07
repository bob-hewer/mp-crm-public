<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import { scheduleColumn } from '@core/records/record-schedule';
import FieldValue from '@core/fields/FieldValue.vue';
import { recordFieldValue } from '@core/layouts/record-layout';
import type { RecordEnvelope } from '@core/records/contracts';
import type { RelatedDisplayField } from '../related-display-fields';
const TaskCardSchedule = defineAsyncComponent(
  () => import('@core/records/views/TaskCardSchedule.vue'),
);
defineProps<{
  option: RelatedDisplayField;
  record?: RecordEnvelope;
  control?: boolean;
  copy?: boolean;
}>();
</script>
<template>
  <TaskCardSchedule
    v-if="record && option.field.key === scheduleColumn(option.target)"
    :metadata="option.target"
    :record="record"
    mode="patch"
    disabled
    table
  />
  <FieldValue
    v-else-if="record"
    :control="control"
    :copy="copy"
    :field="option.field"
    :object-key="option.target.key"
    :value="recordFieldValue(option.field, record)"
  />
  <span v-else class="text-muted">—</span>
</template>
