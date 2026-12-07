<script setup lang="ts">
import { computed, ref } from 'vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import { ScrollAreaRoot } from 'reka-ui';
import { useUiText } from '@core/i18n/ui-text';
import DropdownMenuScrollbar from './DropdownMenuScrollbar.vue';
import { searchMenuItems, type ExpressionMenuItem } from './expression-menu';

const props = defineProps<{
  items: ExpressionMenuItem[];
  disabled?: boolean;
  editor?: boolean;
}>();
const emit = defineEmits<{ 'escape-key-down': [] }>();
const open = defineModel<boolean>('open', { default: false });
const t = useUiText();
const search = ref('');
function escape() {
  emit('escape-key-down');
}
function withEscape(items: ExpressionMenuItem[]): ExpressionMenuItem[] {
  return items.map((item) =>
    item.children
      ? {
          ...item,
          content: { ...item.content, onEscapeKeyDown: escape },
          children: withEscape(item.children),
        }
      : item,
  );
}
const displayed = computed(() => {
  const items = searchMenuItems(props.items, search.value);
  return props.editor ? withEscape(items) : items;
});
const filter = computed(() => ({
  'aria-label': t('automationsSearchFieldsOrResults'),
  placeholder: t('automationsFindAFieldOrStep'),
  icon: 'i-tabler-search',
}));
const content = computed(() => ({
  align: 'end' as const,
  sideOffset: 5,
  onCloseAutoFocus: (event: Event) => {
    if (props.editor) event.preventDefault();
  },
  onEscapeKeyDown: escape,
}));
</script>

<template>
  <UDropdownMenu
    v-model:open="open"
    v-model:search-term="search"
    :items="displayed"
    :disabled="disabled"
    :modal="false"
    :content="content"
    :filter="filter"
    :ui="{
      content: 'relative z-50 max-w-[calc(100vw-2rem)]',
      viewport: 'scrollbar-none',
    }"
    ignore-filter
    @update:open="search = ''"
  >
    <slot />
    <template #item-label="{ item }">
      <span :data-source="item.source" :title="item.label">{{ item.label }}</span>
    </template>
    <template #empty>
      {{ t('automationsNoMatchingFieldsFound') }}
    </template>
    <template #content-bottom="{ sub }">
      <ScrollAreaRoot as-child type="scroll" :scroll-hide-delay="700">
        <DropdownMenuScrollbar :search="search" />
      </ScrollAreaRoot>
      <p v-if="editor && !sub" class="border-t border-default px-2 py-1.5 text-xs text-muted">
        {{ t('automationsPressCtrlSpaceForExpressionSuggestions') }}
      </p>
    </template>
  </UDropdownMenu>
</template>
