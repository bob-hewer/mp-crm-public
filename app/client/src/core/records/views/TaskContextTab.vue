<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { ref, watch } from 'vue';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import type { RecordReference } from '@core/relations/contracts';
import { useRelationPage } from '@core/relations/use-relation-page';
import { taskObjectKey } from '@core/routing/routes';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import TaskQuickEntry from './TaskQuickEntry.vue';
import TaskRows from './TaskRows.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
const uiText = useUiText();
const props = defineProps<{
  anchor: RecordReference;
  metadata: ObjectDescriptor;
  relation: RelationDescriptor;
  active: boolean;
  canLink: boolean;
  subtasks?: boolean;
  listId?: string;
  crmContext?: RecordReference;
  crmObject?: string;
  startOpen?: boolean;
}>();
const emit = defineEmits<{ open: [id: string] }>();
const entry = ref<InstanceType<typeof TaskQuickEntry>>();
defineExpose({ openEntry: () => entry.value?.openEntry() });
const offset = ref(0);
watch(
  () => props.anchor.recordId,
  () => {
    offset.value = 0;
  },
);
const page = useRelationPage(
  () => ({
    anchor: props.anchor,
    descriptor: props.subtasks
      ? props.relation
      : { ...props.relation, direction: 'reverse', relatedObjects: [taskObjectKey] },
  }),
  () => offset.value,
  () => props.active,
);
</script>

<template>
  <TaskQuickEntry
    v-if="canLink"
    ref="entry"
    :key="anchor.recordId"
    :start-open="startOpen"
    :crm-object="crmObject"
    :metadata="metadata"
    :context="subtasks ? crmContext : anchor"
    :list-id="listId"
    :parent-id="subtasks ? anchor.recordId : undefined"
    @created="
      offset = 0;
      page.refetch();
    "
  />
  <ErrorState v-if="page.error.value" :error="page.error.value" @retry="page.refetch()" />
  <LoadingState v-else-if="page.isPending.value" />
  <template v-else-if="page.data.value">
    <TaskRows
      v-if="page.data.value.items.length"
      :metadata="metadata"
      :records="page.data.value.items"
      @open="emit('open', $event)"
    />
    <p v-else class="py-4 text-sm text-muted">
      {{ subtasks ? uiText('recordsNoSubtasksYet') : uiText('recordsThisRecordHasNoTasksYet') }}
    </p>
    <PaginationBar
      v-if="page.data.value.total > 50"
      :total="page.data.value.total"
      :limit="50"
      :offset="offset"
      :page-sizes="[50]"
      :busy="page.isFetching.value"
      @change="offset = $event"
    />
  </template>
</template>
