<script setup lang="ts">
import type { Filter, RecordValues } from '../contracts';
import RecordOpeningHost from './RecordOpeningHost.vue';
defineProps<{
  objectKey: string;
  recordId?: string;
  values?: RecordValues;
  filters?: Filter[];
  crmObject?: string;
  taskPlacement?: { boardId: string; stageId: string; typeId: string };
}>();
const emit = defineEmits<{ close: [] }>();
</script>
<template>
  <RecordOpeningHost
    context="calendar"
    :object-key="objectKey"
    :record-id="recordId"
    :values="values"
    :filters="filters"
    :crm-object="crmObject"
    :task-placement="taskPlacement"
    @close="emit('close')"
  />
</template>
