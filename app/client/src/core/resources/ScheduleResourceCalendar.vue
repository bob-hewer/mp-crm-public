<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { requireInjection } from '@core/runtime/injection';
import { useTaskBoards } from '@core/records/use-task-boards';
import type { RecordEnvelope } from '@core/records/contracts';
import { resourcePlanningPort } from './resource-planning';
import ResourceCalendar from './ResourceCalendar.vue';
const uiText = useUiText();
const props = defineProps<{ ownerId: string; boardId: string; record: RecordEnvelope }>();
const boards = useTaskBoards(() => props.ownerId);
const ids = computed(
  () => boards.data.value?.boards.find((b) => b.id === props.boardId)?.autoResourceIds ?? [],
);
const api = requireInjection(resourcePlanningPort);
const catalog = useQuery({
  queryKey: ['planning', 'catalog'],
  enabled: computed(() => ids.value.length > 0),
  queryFn: ({ signal }) => api.catalog(signal),
});
const targets = computed(
  () =>
    catalog.data.value?.targets.filter((t) => ids.value.includes(t.id) && t.showInCalendar) ?? [],
);
const selected = ref<string>();
</script>
<template>
  <UButton
    v-for="target in targets"
    :key="target.id"
    icon="i-tabler-calendar"
    variant="ghost"
    size="sm"
    @click="selected = target.id"
    >{{ uiText('resourcesCalendar') }} {{ target.name }}</UButton
  >
  <UModal
    :open="!!selected"
    :title="targets.find((t) => t.id === selected)?.name"
    :ui="{ content: 'sm:max-w-[90vw] h-[85dvh]', body: 'flex min-h-0 flex-1 flex-col' }"
    @update:open="
      (value) => {
        if (!value) selected = undefined;
      }
    "
  >
    <template #body
      ><ResourceCalendar
        v-if="catalog.data.value && selected"
        :catalog="catalog.data.value"
        :target-id="selected"
        board-resource
        :task="{ id: record.id, name: String(record.values.name ?? ''), version: record.version }"
        @saved="selected = undefined"
    /></template>
  </UModal>
</template>
