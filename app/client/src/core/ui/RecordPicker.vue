<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UInputMenu from '@nuxt/ui/components/InputMenu.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useObject } from '@core/records/use-record-queries';
import type { Filter, RecordEnvelope, RecordQuery } from '@core/records/contracts';
import AppIcon from './AppIcon.vue';
import ErrorState from './ErrorState.vue';
import type { RecordPickerValue } from './record-picker';
const uiText = useUiText();

const props = withDefaults(
  defineProps<{
    objectKey: string;
    modelValue?: RecordPickerValue | RecordPickerValue[];
    multiple?: boolean;
    disabled?: boolean;
    placeholder?: string;
    scope?: 'active' | 'trash';
    filters?: Filter[];
  }>(),
  {
    multiple: false,
    disabled: false,
    placeholder: translateUi('uiSelectARecord'),
    scope: 'active',
  },
);
const emit = defineEmits<{
  'update:modelValue': [value: RecordPickerValue | RecordPickerValue[] | undefined];
}>();
const api = requireInjection(recordsPort);
const open = ref(false);
const query = ref('');
const delayedQuery = ref('');
const objectKey = computed(() => props.objectKey);
const metadata = useObject(objectKey);
let debounce: number | undefined;

watch(query, (value) => {
  if (debounce !== undefined) window.clearTimeout(debounce);
  debounce = window.setTimeout(() => {
    delayedQuery.value = value;
    debounce = undefined;
  }, 180);
});
onBeforeUnmount(() => {
  if (debounce !== undefined) window.clearTimeout(debounce);
});

const selected = computed<RecordPickerValue[]>(() =>
  Array.isArray(props.modelValue) ? props.modelValue : props.modelValue ? [props.modelValue] : [],
);
const selectedIds = computed(() => new Set(selected.value.map((item) => item.id)));
const titleField = computed(() => metadata.data.value?.titleField ?? undefined);
const candidates = useQuery({
  queryKey: computed(() => [
    'record-picker',
    props.objectKey,
    props.scope,
    props.filters,
    delayedQuery.value,
  ]),
  enabled: computed(() => open.value && Boolean(metadata.data.value)),
  queryFn: ({ signal }) => {
    const request: RecordQuery = { limit: 20, offset: 0, filters: [...(props.filters ?? [])] };
    const title = titleField.value;
    const text = delayedQuery.value.trim();
    if (title) {
      request.sortField = title;
      request.sortDirection = 'asc';
      if (text) request.filters!.push({ field: title, op: 'contains', value: text });
    }
    return props.scope === 'trash'
      ? api.trash(props.objectKey, request, signal)
      : api.query(props.objectKey, request, signal);
  },
});

function label(record: RecordEnvelope): string {
  const title = titleField.value;
  const value = title ? record.values[title] : undefined;
  return typeof value === 'string' && value.trim() ? value : record.id;
}
function value(record: RecordEnvelope): RecordPickerValue {
  return { objectKey: record.objectKey, id: record.id, label: label(record) };
}
function select(record: RecordEnvelope) {
  const next = value(record);
  emit('update:modelValue', next);
  open.value = false;
}
const options = computed(() => (candidates.data.value?.items ?? []).map(value));
function clear() {
  emit('update:modelValue', undefined);
}
</script>

<template>
  <div
    class="record-picker"
    :class="{ 'relation-tag-picker': multiple }"
    :style="multiple ? { '--relation-color': metadata.data.value?.ui.color } : undefined"
  >
    <template v-if="multiple">
      <UInputMenu
        v-model:open="open"
        v-model:search-term="query"
        :model-value="selected"
        :items="options"
        by="id"
        label-key="label"
        multiple
        open-on-focus
        open-on-click
        ignore-filter
        :placeholder="placeholder"
        :aria-label="placeholder"
        :disabled="disabled"
        :loading="open && candidates.isFetching.value"
        class="w-full min-w-0"
        :ui="{
          tagsItem: 'relation-token',
          tagsItemDelete: disabled ? 'hidden' : undefined,
          tagsInput: 'min-w-12 outline-none ring-0 focus-visible:outline-none focus-visible:ring-0',
        }"
        @update:model-value="emit('update:modelValue', $event)"
      />
      <ErrorState
        v-if="candidates.error.value"
        :error="candidates.error.value"
        @retry="candidates.refetch()"
      />
    </template>
    <UPopover
      v-else
      v-model:open="open"
      :content="{ align: 'start', side: 'bottom', sideOffset: 5 }"
    >
      <UButton
        type="button"
        color="neutral"
        variant="outline"
        class="w-full justify-between"
        :disabled="disabled"
      >
        <span class="truncate">
          {{ selected[0]?.label ?? placeholder }}
        </span>
        <AppIcon name="selector" :size="16" />
      </UButton>

      <template #content>
        <div class="w-80 p-2">
          <LocalSearch
            v-model="query"
            class="mb-2"
            :placeholder="uiText('uiSearchRecords')"
            autofocus
          />
          <div class="max-h-72 overflow-y-auto">
            <p
              v-if="metadata.isPending.value || candidates.isPending.value"
              class="px-2 py-3 text-sm text-muted"
            >
              {{ uiText('loading') }}
            </p>
            <ErrorState
              v-else-if="candidates.error.value"
              :error="candidates.error.value"
              @retry="candidates.refetch()"
            />
            <template v-else>
              <UButton
                v-for="record in candidates.data.value?.items ?? []"
                :key="record.id"
                type="button"
                color="neutral"
                variant="ghost"
                class="w-full justify-start"
                :disabled="selectedIds.has(record.id)"
                @click="select(record)"
              >
                <span class="min-w-0 flex-1 truncate text-left">{{ label(record) }}</span>
                <AppIcon v-if="selectedIds.has(record.id)" name="check" :size="15" />
              </UButton>
              <p
                v-if="!(candidates.data.value?.items.length ?? 0)"
                class="px-2 py-3 text-sm text-muted"
              >
                {{ uiText('noSearchResults') }}
              </p>
            </template>
          </div>
          <div v-if="selected.length" class="mt-2 border-t border-default pt-2">
            <UButton type="button" color="neutral" variant="ghost" size="sm" @click="clear">
              {{ uiText('uiClearSelection') }}
            </UButton>
          </div>
        </div>
      </template>
    </UPopover>
  </div>
</template>
