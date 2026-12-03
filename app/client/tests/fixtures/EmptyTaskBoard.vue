<script setup lang="ts">
import { ref } from 'vue';
import SidebarMenuActions from '@core/shell/SidebarMenuActions.vue';
import { taskListSettingsAction } from '@core/records/use-task-lists';
import TaskListTypeSettings from '@platform/tasks/TaskListTypeSettings.vue';
import UApp from '@nuxt/ui/components/App.vue';
import { useLayoutEditorMode } from '@core/shell/use-layout-editor-mode';
import TaskQuickEntry from '@core/records/views/TaskQuickEntry.vue';
import LayoutEditorActions from '@platform/configuration/views/LayoutEditorActions.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';

defineProps<{ metadata: ObjectDescriptor }>();
const owner = ref<'list' | 'crm'>();
const mode = useLayoutEditorMode();
</script>
<template>
  <UApp
    ><header>
      <button v-if="!mode" @click="mode = true">Edit layout</button><LayoutEditorActions v-else />
    </header>
    <SidebarMenuActions
      v-for="type in ['list', 'crm'] as const"
      :key="type"
      :label="type"
      :items="[taskListSettingsAction(() => (owner = type))]" />
    <TaskListTypeSettings
      v-if="owner"
      :crm-object="owner === 'crm' ? 'Album' : undefined"
      :list-id="owner === 'list' ? '00000000-0000-4000-8000-000000000011' : undefined"
      @close="owner = undefined" />
    <TaskQuickEntry
      :metadata="metadata"
      list-id="00000000-0000-4000-8000-000000000011"
      :board-entry="{
        boardId: '00000000-0000-4000-8000-000000000012',
        stageId: 'queue',
        types: [],
      }"
  /></UApp>
</template>
