<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useTaskBoards } from '../use-task-boards';
const uiText = useUiText();
const props = defineProps<{ ownerId: string }>();
const type = defineModel<string>();
const catalog = useTaskBoards(() => props.ownerId);
const options = computed(() => {
  const config = catalog.data.value;
  if (!config?.boards.some((board) => board.autoTypeIds?.length)) return [];
  return config.types
    .filter((t) => !config.listAllowedTypeIds || config.listAllowedTypeIds.includes(t.id))
    .map((t) => ({ label: t.name, value: t.id }));
});
</script>
<template>
  <USelect
    v-if="options.length"
    v-model="type"
    :items="options"
    :placeholder="uiText('recordsTaskType')"
    :aria-label="uiText('recordsTaskType')"
    size="sm"
  />
</template>
