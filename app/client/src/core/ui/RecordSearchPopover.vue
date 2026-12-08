<script setup lang="ts">
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UCommandPalette from '@nuxt/ui/components/CommandPalette.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import { useUiText } from '@core/i18n/ui-text';
import { settingsFieldAnchor } from '@core/fields/field-theme';
import ErrorState from './ErrorState.vue';
import type { RecordSearchOption } from './record-picker';

const props = defineProps<{
  reference?: HTMLElement;
  quick?: boolean;
  listId?: string;
  emptyText?: string;
  items: RecordSearchOption[];
  size: 'sm' | 'md';
  label: string;
  disabled?: boolean;
  loading?: boolean;
  error?: unknown;
  offset: number;
  limit: number;
  total: number;
}>();
const emit = defineEmits<{
  choose: [id: string];
  retry: [];
  page: [offset: number];
  restore: [];
}>();
const open = defineModel<boolean>('open', { required: true });
const searchTerm = defineModel<string>('searchTerm', { required: true });
const uiText = useUiText();
const searchInput = computed(() => ({
  type: 'search' as const,
  'aria-label': uiText('relationsSearchRecords'),
}));
const panel = ref<HTMLElement>();
function focusList() {
  panel.value?.querySelector<HTMLElement>('[role="listbox"]')?.focus();
}
defineExpose({ focusList });
const content = computed(() => ({
  side: 'bottom' as const,
  align: 'start' as const,
  sideOffset: 4,
  'aria-label': props.label,
  ...(props.listId && { id: props.listId }),
  onOpenAutoFocus: (event: Event) => {
    if (props.quick) event.preventDefault();
  },
  onInteractOutside: (event: CustomEvent<{ originalEvent: Event }>) => {
    const target = event.detail.originalEvent.target;
    if (props.quick && target instanceof Node && props.reference?.contains(target))
      event.preventDefault();
  },
  onEscapeKeyDown: () => emit('restore'),
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
}));
defineSlots<{
  tools?: () => unknown;
  'item-leading'?: (scope: { item: RecordSearchOption }) => unknown;
}>();
const groups = computed(() => [
  {
    id: 'records',
    items: props.error || props.loading ? [] : props.items,
  },
]);
</script>

<template>
  <UPopover
    v-model:open="open"
    :reference="settingsFieldAnchor(reference) ?? reference"
    :content="content"
    :ui="{
      content: settingsFieldAnchor(reference)
        ? 'z-50 w-(--reka-popper-anchor-width) max-w-(--reka-popper-available-width)'
        : 'z-50 w-[max(18rem,var(--reka-popper-anchor-width))] max-w-(--reka-popper-available-width)',
    }"
  >
    <template #content>
      <div ref="panel" :aria-label="label">
        <div v-if="$slots.tools" class="flex flex-wrap items-center gap-2 p-2">
          <slot name="tools" />
        </div>
        <UCommandPalette
          v-model:search-term="searchTerm"
          :size="size"
          :groups="groups"
          :input="quick ? false : searchInput"
          :placeholder="uiText('relationsSearchRecords')"
          :loading="loading"
          value-key="id"
          ignore-filter
          :fuse="{ resultLimit: limit }"
          :ui="{ root: 'max-h-72' }"
          @update:model-value="(id) => !disabled && typeof id === 'string' && emit('choose', id)"
        >
          <template v-if="$slots['item-leading']" #item-leading="scope">
            <slot name="item-leading" :item="scope.item as RecordSearchOption" />
          </template>
          <template #empty>
            <ErrorState v-if="error" :error="error" @retry="emit('retry')" />
            <p v-else>
              {{
                loading
                  ? uiText('loading')
                  : (emptyText ?? uiText('collaborationNoAvailableRecords'))
              }}
            </p>
          </template>
        </UCommandPalette>
        <div
          v-if="offset || total > limit"
          class="flex items-center justify-between border-t border-default p-2 text-sm text-muted"
        >
          <UButton
            type="button"
            color="neutral"
            variant="ghost"
            :size="size"
            :disabled="loading || !offset"
            :aria-label="uiText('relationsPreviousPage')"
            icon="i-tabler-chevron-left"
            @click="emit('page', Math.max(0, offset - limit))"
          />
          <span>{{ uiText('total') }}: {{ total }}</span>
          <UButton
            type="button"
            color="neutral"
            variant="ghost"
            :size="size"
            :disabled="loading || offset + limit >= total"
            :aria-label="uiText('relationsNextPage')"
            icon="i-tabler-chevron-right"
            @click="emit('page', offset + limit)"
          />
        </div>
      </div>
    </template>
  </UPopover>
</template>
