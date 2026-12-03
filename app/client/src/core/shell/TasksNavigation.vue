<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { taskListSettingsAction } from '@core/records/use-task-lists';
import { computed, inject, ref, shallowRef, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { RouterLink, useRoute } from 'vue-router';
import { taskResourceRoute, taskCrmRoute, taskSections, tasksRoute } from '@core/routing/routes';
import { taskSectionLabels } from '@core/records/task-sections';
import { tagObjectKey } from '@core/records/tags';
import { useObject } from '@core/records/use-record-queries';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import { useSession } from '@core/auth/use-session';
import { resourcesPort, sessionPort, taskListTypeSettingsPort } from '@core/runtime/ports';
import SidebarMenuActions from './SidebarMenuActions.vue';
import CalendarRecordDialog from '@core/records/views/CalendarRecordDialog.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import TaskMoveDialog from '@core/records/views/TaskMoveDialog.vue';
import type { DraggedTask, TaskListDestination } from '@core/records/task-drag';
import TaskListsNavigation from './TaskListsNavigation.vue';
import { useTaskFolderState } from './use-task-folder-state';
import { buildMenu } from './navigation';
import { useTaskDrag } from './ui-state';
const uiText = useUiText();
const emit = defineEmits<{ navigate: [] }>();
const route = useRoute();
const session = inject(sessionPort, undefined) ? useSession() : undefined;
const TaskListTypeSettings = inject(taskListTypeSettingsPort, undefined);
const crmSettings = ref<string>();
const editResourceSection = shallowRef<string>();
const editResourceKey = ref('ResourceSection');
const resourceFolders = useTaskFolderState('resource');
const crmFolders = useTaskFolderState('crm');
const resourceOpen = (id: string) =>
  resourceFolders.isOpen(id, route.params.section === 'resources' && route.params.listId === id);
function closeSection() {
  editResourceSection.value = undefined;
  void resources.refetch();
}
const labels = useLabels();
const tags = useObject(tagObjectKey);
const resourceSection = useObject('ResourceSection');
const roomDescriptor = useObject('PlanningResource');
const performerDescriptor = useObject('Performer');
function canAddResource(kind: string) {
  return (
    (kind === 'person' ? performerDescriptor : roomDescriptor).data.value?.actions.create === true
  );
}
const drag = useTaskDrag();
const move = shallowRef<{ source: DraggedTask; destination: TaskListDestination }>();
watch(
  () => drag.dropped,
  (drop) => {
    if (
      !drop ||
      drop.target.kind === 'row' ||
      drop.target.kind === 'root' ||
      drop.target.kind === 'board' ||
      drop.target.kind === 'backlog'
    )
      return;
    drag.dropped = undefined;
    if (!move.value) move.value = { source: drop.source, destination: drop.target };
  },
);
const sections = computed(() =>
  taskSections.filter((section) => section !== 'tags' || !!tags.data.value?.actions['read']),
);
const api = requireInjection(resourcesPort);
const resourceApi = requireInjection(resourcePlanningPort);
const resources = useQuery({
  queryKey: ['planning', 'catalog'],
  queryFn: ({ signal }) => resourceApi.catalog(signal),
});
const navigation = useQuery({
  queryKey: ['navigation'],
  queryFn: ({ signal }) => api.navigation(signal),
});
const crmGroups = computed(() =>
  buildMenu(
    navigation.error.value
      ? []
      : (navigation.data.value?.entries ?? []).filter(
          (entry) =>
            (entry.tasksEnabled && !!entry.objectKey) ||
            entry.kind === 'folder' ||
            entry.kind === 'section',
        ),
  ).filter((group) => group.kind !== 'section'),
);
const crmActive = (key?: string) =>
  route.params['section'] === 'crm' && route.params['listId'] === key;
const crmOpen = (group: (typeof crmGroups.value)[number]) =>
  crmFolders.isOpen(
    group.id,
    group.items.some((item) => crmActive(item.objectKey)),
  );
const isCrmFolder = (group: (typeof crmGroups.value)[number]) =>
  group.kind === 'folder' || Boolean(group.label);
const icons = {
  inbox: 'inbox',
  mine: 'user',
  all: 'list-check',
  today: 'sun',
  tomorrow: 'sunrise',
  week: 'calendar-week',
  calendar: 'calendar',
  tags: 'tag',
};
</script>

<template>
  <nav v-bind="$attrs" :aria-label="uiText('shellTaskNavigation')" class="space-y-px overflow-auto">
    <RouterLink
      v-for="section in sections"
      :key="section"
      :to="tasksRoute(section)"
      :data-task-drop="section === 'inbox' ? section : undefined"
      :data-task-drop-kind="section === 'inbox' ? section : undefined"
      :aria-current="(route.params['section'] || 'inbox') === section ? 'page' : undefined"
      class="flex min-h-9 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-[var(--surface-hover)]"
      :class="{
        'bg-[var(--brand-soft)] font-medium': (route.params['section'] || 'inbox') === section,
        'ring-1 ring-primary': section === 'inbox' && drag.target?.kind === 'inbox',
      }"
      @click="emit('navigate')"
    >
      <AppIcon :name="icons[section]" :size="18" />
      {{ taskSectionLabels[section] }}
    </RouterLink>
    <TaskListTypeSettings
      v-if="crmSettings"
      :crm-object="crmSettings"
      @close="crmSettings = undefined"
    />
    <TaskListsNavigation @navigate="emit('navigate')" />
    <section v-if="crmGroups.length" :aria-label="uiText('shellCRMLists')" class="space-y-px pt-4">
      <h2 class="px-2 pb-1 text-xs font-medium text-muted">{{ uiText('crmWorkspace') }}</h2>
      <div v-for="group in crmGroups" :key="group.id">
        <button
          v-if="isCrmFolder(group)"
          type="button"
          class="flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-[13px] text-muted hover:bg-[var(--surface-hover)]"
          :aria-expanded="crmOpen(group)"
          @click="crmFolders.setOpen(group.id, !crmOpen(group))"
        >
          <AppIcon :name="crmOpen(group) ? 'chevron-down' : 'chevron-right'" :size="14" />
          <AppIcon :name="group.icon ?? 'folder'" :size="18" />
          {{ group.label }}
        </button>
        <div v-if="!isCrmFolder(group) || crmOpen(group)">
          <template v-for="item in group.items" :key="item.id">
            <div
              v-if="item.objectKey"
              class="flex min-h-8 items-center gap-1 rounded-md pl-2 pr-1 text-[13px] hover:bg-[var(--surface-hover)]"
              :class="{
                'bg-[var(--brand-soft)] font-medium': crmActive(item.objectKey),
                'ml-3': group.label,
                'ring-1 ring-primary':
                  drag.target?.kind === 'crm' && drag.target.id === item.objectKey,
              }"
              :data-task-drop="item.objectKey"
              data-task-drop-kind="crm"
            >
              <RouterLink
                :to="taskCrmRoute(item.objectKey)"
                :aria-current="crmActive(item.objectKey) ? 'page' : undefined"
                class="flex min-h-8 min-w-0 flex-1 items-center gap-2"
                @click="emit('navigate')"
              >
                <AppIcon :name="item.icon" :size="18" :style="{ color: item.color }" />
                <span class="truncate">{{
                  item.label === item.objectKey ? labels.entity(item.objectKey, true) : item.label
                }}</span>
              </RouterLink>
              <SidebarMenuActions
                v-if="TaskListTypeSettings && session?.administrativeAccess('settings', 'update')"
                :items="[taskListSettingsAction(() => (crmSettings = item.objectKey))]"
                :label="
                  uiText('shellActions') +
                  (item.label === item.objectKey ? labels.entity(item.objectKey, true) : item.label)
                "
              />
            </div>
          </template>
        </div>
      </div>
    </section>
    <section
      v-if="resourceSection.data.value?.actions.create || resources.data.value?.sections.length"
      class="mt-3 border-t border-border pt-2"
      :aria-label="uiText('recordsResources')"
    >
      <div class="flex items-center justify-between gap-1 rounded-md pl-2 pr-1">
        <h2 class="text-xs font-semibold text-muted">{{ uiText('recordsResources') }}</h2>
        <SidebarMenuActions
          v-if="resourceSection.data.value?.actions.create"
          :items="[
            {
              label: uiText('shellCreateResourceSection'),
              icon: 'i-tabler-folder-plus',
              to: taskResourceRoute(undefined, true),
            },
          ]"
          create
          :label="uiText('shellCreateResourceSection')"
        />
      </div>
      <template v-for="item in resources.data.value?.sections" :key="item.id">
        <div
          class="group flex min-h-8 items-center gap-1 rounded-md pl-2 pr-1 text-[13px] hover:bg-[var(--surface-hover)]"
          :class="{
            'bg-[var(--brand-soft)]':
              route.params.section === 'resources' &&
              route.params.listId === item.id &&
              !route.query.resource,
          }"
        >
          <button
            type="button"
            class="grid size-5 place-items-center"
            :aria-label="item.name"
            :aria-expanded="resourceOpen(item.id)"
            @click="resourceFolders.setOpen(item.id, !resourceOpen(item.id))"
          >
            <AppIcon :name="resourceOpen(item.id) ? 'chevron-down' : 'chevron-right'" :size="14" />
          </button>
          <RouterLink
            :to="taskResourceRoute(item.id)"
            class="flex min-w-0 flex-1 items-center gap-2 py-1"
            @click="emit('navigate')"
          >
            <AppIcon
              :name="item.kind === 'person' ? 'user' : item.kind === 'place' ? 'home' : 'archive'"
              :size="16"
            />
            <span class="truncate">{{ item.name }}</span>
          </RouterLink>
          <SidebarMenuActions
            v-if="resourceSection.data.value?.actions.update || canAddResource(item.kind)"
            :items="[
              ...(canAddResource(item.kind)
                ? [
                    {
                      label: uiText('shellCreateResource'),
                      icon: 'i-tabler-plus',
                      to: taskResourceRoute(item.id, false, undefined, true),
                    },
                  ]
                : []),
              ...(resourceSection.data.value?.actions.update
                ? [
                    {
                      label: uiText('shellSectionSettings'),
                      icon: 'i-tabler-settings',
                      onSelect: () => {
                        editResourceKey = 'ResourceSection';
                        editResourceSection = item.id;
                      },
                    },
                  ]
                : []),
            ]"
            :label="uiText('shellActions') + item.name"
          />
        </div>
        <template v-if="resourceOpen(item.id)">
          <div
            v-for="target in resources.data.value?.targets.filter((t) => t.sectionId === item.id)"
            :key="target.id"
            class="group flex h-7 items-center gap-1 rounded-md pl-8 pr-1 text-[13px] hover:bg-[var(--surface-hover)]"
            :class="{
              'bg-[var(--brand-soft)]':
                route.params.listId === item.id && route.query.resource === target.id,
            }"
          >
            <RouterLink
              v-if="target.showInCalendar"
              :to="taskResourceRoute(item.id, false, target.id)"
              class="flex min-w-0 flex-1 items-center gap-2"
              @click="emit('navigate')"
            >
              <AppIcon name="calendar" :size="14" /><span class="truncate">{{ target.name }}</span>
            </RouterLink>
            <span v-else class="min-w-0 flex-1 truncate">{{ target.name }}</span>
            <SidebarMenuActions
              v-if="
                (item.kind === 'person' ? performerDescriptor : roomDescriptor).data.value?.actions
                  .update
              "
              :items="[
                {
                  label: uiText('shellResourceSettings'),
                  icon: 'i-tabler-settings',
                  onSelect: () => {
                    editResourceKey = target.objectKey;
                    editResourceSection = target.id;
                  },
                },
              ]"
              :label="uiText('shellActions') + target.name"
            />
          </div>
        </template>
      </template>
    </section>
  </nav>
  <CalendarRecordDialog
    v-if="editResourceSection"
    :object-key="editResourceKey"
    :record-id="editResourceSection"
    @close="closeSection"
  />
  <TaskMoveDialog v-if="move" v-bind="move" @close="move = undefined" />
</template>
