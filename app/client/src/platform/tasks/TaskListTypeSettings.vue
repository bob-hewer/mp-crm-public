<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import { useObject } from '@core/records/use-record-queries';
import { useTaskBoards } from '@core/records/use-task-boards';
import UModal from '@nuxt/ui/components/Modal.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import TaskBoardSettings from './TaskBoardSettings.vue';
const uiText = useUiText();
const props = defineProps<{ listId?: string; crmObject?: string }>();
const emit = defineEmits<{ close: [] }>();
const metadata = useObject(() => props.crmObject ?? '');
const ownerId = computed(
  () =>
    props.listId ??
    (metadata.data.value?.ui.tasksEnabled ? metadata.data.value.objectId : undefined),
);
const catalog = useTaskBoards(() => ownerId.value);
</script>

<template>
  <TaskBoardSettings
    v-if="
      ownerId &&
      catalog.data.value?.canConfigure &&
      !catalog.isError.value &&
      !metadata.isError.value
    "
    :key="ownerId"
    :list-id="ownerId"
    board-id=""
    :catalog="catalog.data.value"
    types
    @close="emit('close')"
  />
  <UModal
    v-else
    open
    :title="uiText('tasksTaskListSettings')"
    @update:open="!$event && emit('close')"
  >
    <template #body>
      <ErrorState
        v-if="metadata.isError.value"
        :error="metadata.error.value"
        @retry="metadata.refetch()"
      />
      <ErrorState
        v-else-if="catalog.isError.value"
        :error="catalog.error.value"
        @retry="catalog.refetch()"
      />
      <LoadingState
        v-else-if="(crmObject && metadata.isLoading.value) || (ownerId && catalog.isPending.value)"
      />
      <p v-else>{{ uiText('tasksYouDoNotHavePermissionToConfigure') }}</p>
    </template>
  </UModal>
</template>
