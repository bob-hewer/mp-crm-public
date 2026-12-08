<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import { useQueries, useQuery } from '@tanstack/vue-query';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import { useTaskLists } from '@core/records/use-task-lists';
import { metadataPort, recordsPort, resourcesPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
const uiText = useUiText();
const props = defineProps<{ field: string; multiple: boolean }>();
const input = defineModel<string | boolean>({ required: true });
const records = requireInjection(recordsPort);
const metadata = requireInjection(metadataPort);
const resources = requireInjection(resourcesPort);
const { lists } = useTaskLists();
const navigation = useQuery({
  queryKey: ['navigation'],
  queryFn: ({ signal }) => resources.navigation(signal),
});
const crmObjects = useQueries({
  queries: computed(() =>
    (navigation.data.value?.entries ?? []).flatMap((entry) => {
      const key = entry.objectKey;
      return entry.tasksEnabled && key
        ? [
            {
              queryKey: ['metadata', 'object', key],
              queryFn: ({ signal }: { signal: AbortSignal }) => metadata.object(key, signal),
            },
          ]
        : [];
    }),
  ),
});
const owners = computed(() => [
  ...lists.items.value.map((list) => ({ id: list.id, label: String(list.values.name ?? '') })),
  ...crmObjects.value.flatMap((query) =>
    query.data?.objectId ? [{ id: query.data.objectId, label: query.data.key }] : [],
  ),
]);
const catalogs = useQueries({
  queries: computed(() =>
    owners.value.map(({ id }) => ({
      queryKey: ['task-boards', id],
      queryFn: ({ signal }: { signal: AbortSignal }) => records.taskBoards(id, signal),
    })),
  ),
});
const options = computed(() => {
  const items = new Map<string, string>();
  catalogs.value.forEach(({ data }, index) => {
    if (!data) return;
    if (props.field === 'typeId') {
      for (const type of data.types) items.set(type.id, type.name);
      return;
    }
    for (const board of data.boards) {
      const label = [owners.value[index]?.label, board.name].filter(Boolean).join(' › ');
      if (props.field === 'boardId') items.set(board.id, label);
      else for (const stage of board.stages) items.set(stage.id, label + ' › ' + stage.label);
    }
  });
  return Array.from(items, ([value, label]) => ({ value, label }));
});
const selected = computed(() =>
  props.multiple
    ? (JSON.parse(String(input.value || '[]')) as string[])
    : String(input.value || ''),
);
</script>
<template>
  <USelectMenu
    :items="options"
    value-key="value"
    :multiple="multiple"
    :model-value="selected"
    :placeholder="uiText('choose')"
    variant="outline"
    class="w-full"
    @update:model-value="input = multiple ? JSON.stringify($event) : String($event)"
  />
</template>
