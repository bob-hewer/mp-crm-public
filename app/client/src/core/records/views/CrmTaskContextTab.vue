<script setup lang="ts">
import { computed } from 'vue';
import { useCrmTaskRoot } from '../use-crm-task-context';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import type { RecordReference } from '@core/relations/contracts';
import TaskContextTab from './TaskContextTab.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';

const props = defineProps<{
  anchor: RecordReference;
  metadata: ObjectDescriptor;
  relation: RelationDescriptor;
  active: boolean;
  canLink: boolean;
  planned: boolean;
}>();
const emit = defineEmits<{ open: [id: string] }>();
const root = useCrmTaskRoot(
  () => props.anchor,
  () => props.planned && props.active,
);
const children = computed(() => props.metadata.relations.find((item) => item.field === 'subtasks'));
</script>
<template>
  <TaskContextTab
    v-if="!planned || root.data.value?.active === false"
    v-bind="props"
    @open="emit('open', $event)"
  />
  <ErrorState v-else-if="root.error.value" :error="root.error.value" @retry="root.refetch()" />
  <LoadingState v-else-if="root.isPending.value" />
  <TaskContextTab
    v-else-if="root.data.value?.taskId && children"
    subtasks
    :anchor="{ objectKey: 'Task', recordId: root.data.value.taskId }"
    :crm-context="anchor"
    :relation="children"
    :metadata="metadata"
    :can-link="canLink"
    :active="active"
    @open="emit('open', $event)"
  />
</template>
