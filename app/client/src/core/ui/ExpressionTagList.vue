<script setup lang="ts" generic="T extends { id: string }">
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useUiText } from '@core/i18n/ui-text';
import { useSortableList } from './use-sortable-list';
const props = defineProps<{
  tags: readonly T[];
  label: (tag: T) => string;
  disabled?: boolean;
}>();
const emit = defineEmits<{
  reorder: [ids: string[]];
  edit: [tag: T];
  remove: [tag: T];
}>();
const t = useUiText();
const list = ref<HTMLElement>();
const order = computed(() => props.tags.map((tag) => tag.id));
const sort = useSortableList({
  list,
  order: () => order.value,
  axis: 'any',
  disabled: () => Boolean(props.disabled),
  change: (ids) => emit('reorder', ids),
});
function keyboard(event: KeyboardEvent, index: number) {
  if (!event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  event.preventDefault();
  sort.move(index, index + (event.key === 'ArrowLeft' ? -1 : 1));
}
</script>

<template>
  <div
    ref="list"
    class="flex min-w-0 flex-wrap items-center gap-1"
    role="list"
    :aria-label="t('expressionTags')"
  >
    <div
      v-for="(tag, index) in tags"
      :key="tag.id"
      :ref="(element) => sort.bind(tag.id, element)"
      class="inline-flex max-w-full items-center rounded-md bg-elevated"
      role="listitem"
    >
      <UButton
        data-sortable-handle
        color="neutral"
        variant="ghost"
        size="xs"
        :disabled="disabled"
        class="min-w-0 cursor-grab active:cursor-grabbing"
        :title="label(tag)"
        @click="emit('edit', tag)"
        @keydown="keyboard($event, index)"
        ><span class="truncate">{{ label(tag) }}</span></UButton
      >
      <UButton
        color="neutral"
        variant="ghost"
        size="xs"
        icon="i-tabler-x"
        :aria-label="t('expressionRemoveTag1', label(tag))"
        :disabled="disabled"
        @click="emit('remove', tag)"
      />
    </div>
  </div>
</template>
