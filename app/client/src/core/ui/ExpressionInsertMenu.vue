<script setup lang="ts">
import { computed, provide, ref } from 'vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import { formFieldInjectionKey, inputIdInjectionKey } from '@nuxt/ui/composables/useFormField';
import { ScrollAreaRoot } from 'reka-ui';
import { settingsFieldAnchor, type FieldSize } from '@core/fields/field-theme';
import { useUiText } from '@core/i18n/ui-text';
import DropdownMenuScrollbar from './DropdownMenuScrollbar.vue';
import { searchMenuItems, type ExpressionMenuItem } from './expression-menu';

const props = defineProps<{
  items: ExpressionMenuItem[];
  disabled?: boolean;
  editor?: boolean;
  reference?: HTMLElement;
  size?: FieldSize;
}>();
const emit = defineEmits<{ 'escape-key-down': [] }>();
const open = defineModel<boolean>('open', { default: false });
const t = useUiText();
// The catalog search is independent of the expression’s label and form events.
provide(formFieldInjectionKey, undefined);
provide(inputIdInjectionKey, ref());
const search = ref('');
function escape() {
  emit('escape-key-down');
}
function withEditorEscape(items: ExpressionMenuItem[]): ExpressionMenuItem[] {
  return items.map((item) =>
    item.children?.length
      ? {
          ...item,
          content: { ...item.content, onEscapeKeyDown: escape },
          children: withEditorEscape(item.children),
        }
      : item,
  );
}
const displayed = computed(() => {
  const items = searchMenuItems(props.items, search.value);
  return props.editor ? withEditorEscape(items) : items;
});
const filter = computed(() => ({
  'aria-label': t('automationsSearchFieldsOrResults'),
  placeholder: t('automationsFindAFieldOrStep'),
  type: 'search' as const,
  icon: 'i-tabler-search',
}));
const settingsAnchor = computed(() => settingsFieldAnchor(props.reference));
const content = computed(() => ({
  reference: settingsAnchor.value ?? props.reference,
  align: props.editor || settingsAnchor.value ? ('start' as const) : ('end' as const),
  side: 'bottom' as const,
  sideOffset: 5,
  class: props.editor
    ? settingsAnchor.value
      ? 'expression-catalog w-(--reka-popper-anchor-width) max-w-(--reka-popper-available-width)'
      : 'expression-catalog w-80'
    : settingsAnchor.value
      ? 'w-(--reka-popper-anchor-width) max-w-(--reka-popper-available-width)'
      : undefined,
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
    :size="size"
    :disabled="disabled"
    :modal="false"
    :content="content"
    :filter="filter"
    :ui="{ content: 'relative z-50 max-w-[calc(100vw-2rem)]', viewport: 'menu-overlay-viewport' }"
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
      <p v-if="editor && !sub" class="border-t border-default p-2 text-xs text-muted">
        {{ t('automationsPressCtrlSpaceForExpressionSuggestions') }}
      </p>
      <ScrollAreaRoot as-child type="auto">
        <DropdownMenuScrollbar :search="sub ? '' : search" />
      </ScrollAreaRoot>
    </template>
  </UDropdownMenu>
</template>
