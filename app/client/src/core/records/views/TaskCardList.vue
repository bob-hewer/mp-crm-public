<script setup lang="ts">
import { useRelationFieldRules } from '@core/forms/field-rule-context';
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { blocksCachedData } from '@core/http/errors';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import type { RecordEnvelope } from '../contracts';
import { recordTitle } from '../record-title';
import { taskSectionLabels } from '../task-sections';
import { useTaskLists } from '../use-task-lists';
import { workflowTaskState } from '../workflow-task-state';
import TaskMoveDialog from './TaskMoveDialog.vue';

const props = defineProps<{
  record: RecordEnvelope;
  metadata: ObjectDescriptor;
  disabled: boolean;
}>();
const labels = useLabels();
const { state: rules } = useRelationFieldRules(props, () => 'lists');
const api = requireInjection(recordsPort);
const { lists } = useTaskLists();
const location = useQuery({
  queryKey: computed(() => ['task-list-location', props.record.id]),
  queryFn: ({ signal }) => api.taskListLocation(props.record.id, signal),
});
const label = computed(() => {
  const value = blocksCachedData(location.error.value) ? undefined : location.data.value;
  if (value?.ambiguous) return labels.t('taskMoveAmbiguous');
  if (value?.kind === 'inbox') return taskSectionLabels.inbox;
  if (value?.crmObject) return labels.entity(value.crmObject, true);
  const list = lists.items.value.find((item) => item.id === value?.listId);
  return list ? recordTitle(list, lists.descriptor.value?.titleField) : labels.t('taskMoveList');
});
const canMove = computed(
  () =>
    props.metadata.actions['update'] === true &&
    !props.disabled &&
    rules.value?.editable !== false &&
    props.record.values.isCrmRoot !== true &&
    !workflowTaskState(props.record),
);
</script>

<template>
  <TaskMoveDialog :source="{ record, modelRevision: metadata.modelRevision }">
    <template #default="{ capture }">
      <UButton
        color="neutral"
        variant="ghost"
        size="xs"
        class="max-w-36 min-w-0"
        icon="i-tabler-list-details"
        :aria-label="labels.t('taskMoveTitle')"
        :disabled="!canMove"
        @click="capture"
      >
        <span class="truncate">{{ label }}</span>
      </UButton>
    </template>
  </TaskMoveDialog>
</template>
