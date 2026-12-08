<script setup lang="ts">
import { computed, provide, ref } from 'vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UTree, { type TreeItem } from '@nuxt/ui/components/Tree.vue';
import { FieldGroupReset } from '@nuxt/ui/composables/useFieldGroup';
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
const displayed = computed(() => searchMenuItems(props.items, search.value));
type CatalogItem = TreeItem & { key: string; source?: string };
function catalogItems(items: ExpressionMenuItem[], prefix = ''): CatalogItem[] {
  return items.map((item, index) => {
    const key = `${prefix}/${index}`;
    return {
      key,
      label: item.label,
      source: item.source,
      icon: item.icon,
      disabled: item.disabled,
      children: item.children ? catalogItems(item.children, key) : undefined,
      onSelect: (event) => {
        event.preventDefault();
        if (item.children) return;
        item.onSelect?.(event);
        open.value = false;
      },
    };
  });
}
const catalog = computed(() => catalogItems(displayed.value));
const filter = computed(() => ({
  'aria-label': t('automationsSearchFieldsOrResults'),
  placeholder: t('automationsFindAFieldOrStep'),
  icon: 'i-tabler-search',
}));
const settingsAnchor = computed(() => settingsFieldAnchor(props.reference));
const content = computed(() => ({
  reference: settingsAnchor.value,
  align: props.editor || settingsAnchor.value ? ('start' as const) : ('end' as const),
  side: 'bottom' as const,
  sideOffset: 5,
  onCloseAutoFocus: (event: Event) => {
    if (props.editor) event.preventDefault();
  },
  onEscapeKeyDown: escape,
}));
</script>

<template>
  <UPopover
    v-if="editor"
    v-model:open="open"
    :reference="settingsAnchor ?? reference"
    :content="content"
    :ui="{
      content: settingsAnchor
        ? 'expression-catalog z-50 w-(--reka-popper-anchor-width) max-w-(--reka-popper-available-width)'
        : 'expression-catalog z-50 w-80 max-w-[calc(100vw-2rem)]',
    }"
    @update:open="search = ''"
  >
    <slot />
    <template #content>
      <FieldGroupReset>
        <div class="grid gap-1 p-2">
          <UInput v-model="search" v-bind="filter" :size="size" type="search" autofocus />
          <UTree
            v-if="catalog.length"
            :items="catalog"
            :get-key="(item) => item.key"
            :size="size"
            :aria-label="t('automationsSearchFieldsOrResults')"
            class="max-h-64 overflow-auto"
          >
            <template #item-label="{ item }">
              <span :data-source="item.source" :title="item.label">{{ item.label }}</span>
            </template>
          </UTree>
          <p v-else class="p-2 text-sm text-muted">
            {{ t('automationsNoMatchingFieldsFound') }}
          </p>
        </div>
        <p class="border-t border-default p-2 text-xs text-muted">
          {{ t('automationsPressCtrlSpaceForExpressionSuggestions') }}
        </p>
      </FieldGroupReset>
    </template>
  </UPopover>
  <UDropdownMenu
    v-else
    v-model:open="open"
    v-model:search-term="search"
    :items="displayed"
    :disabled="disabled"
    :modal="false"
    :content="content"
    :filter="filter"
    :ui="{
      content: settingsAnchor
        ? 'relative z-50 w-(--reka-popper-anchor-width) max-w-(--reka-popper-available-width)'
        : 'relative z-50 max-w-[calc(100vw-2rem)]',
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
    <template #content-bottom>
      <ScrollAreaRoot as-child type="scroll" :scroll-hide-delay="700">
        <DropdownMenuScrollbar :search="search" />
      </ScrollAreaRoot>
    </template>
  </UDropdownMenu>
</template>
