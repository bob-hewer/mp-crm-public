<script setup lang="ts" generic="T extends { value: string; label: string }">
import { computed, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useUiText } from '@core/i18n/ui-text';

const props = defineProps<{ items: readonly T[]; search?: string }>();
const emit = defineEmits<{ select: [item: T] }>();
const uiText = useUiText();
const trail = ref<string[]>([]);
watch(
  () => props.search,
  () => {
    trail.value = [];
  },
);
const listing = computed(() => {
  const groups = new Set<string>();
  const leaves: { item: T; title: string }[] = [];
  const query = props.search?.trim().toLocaleLowerCase();
  for (const item of props.items) {
    if (query) {
      if ((item.label + ' ' + item.value).toLocaleLowerCase().includes(query))
        leaves.push({ item, title: item.label });
      continue;
    }
    const parts = item.label.split(/\s+→\s+/);
    if (!trail.value.every((part, i) => parts[i] === part)) continue;
    const title = parts[trail.value.length];
    if (!title) continue;
    if (parts.length > trail.value.length + 1) groups.add(title);
    else leaves.push({ item, title });
  }
  return { groups: [...groups], leaves };
});
</script>
<template>
  <div class="max-h-64 overflow-auto">
    <UButton
      v-if="trail.length"
      type="button"
      color="neutral"
      variant="ghost"
      class="w-full justify-start"
      icon="i-tabler-arrow-left"
      @click="trail = trail.slice(0, -1)"
      >{{ trail.join(' → ') }}</UButton
    >
    <UButton
      v-for="group in listing.groups"
      :key="group"
      type="button"
      color="neutral"
      variant="ghost"
      class="w-full justify-between text-left"
      trailing-icon="i-tabler-chevron-right"
      @click="trail = [...trail, group]"
      >{{ group }}</UButton
    >
    <button
      v-for="{ item, title } in listing.leaves"
      :key="item.value"
      type="button"
      :data-source="item.value"
      class="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-elevated focus-visible:outline-primary"
      :title="item.value"
      @click="emit('select', item)"
    >
      {{ title }}
    </button>
    <p v-if="!listing.groups.length && !listing.leaves.length" class="p-2 text-sm text-muted">
      {{ uiText('automationsNoMatchingFieldsFound') }}
    </p>
  </div>
</template>
