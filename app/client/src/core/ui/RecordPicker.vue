<script setup lang="ts">
import FieldTheme from '@core/fields/FieldTheme.vue';
import { translateUi } from '@core/i18n/ui-text';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import { recordsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useObject } from '@core/records/use-record-queries';
import type { Filter, RecordEnvelope, RecordQuery } from '@core/records/contracts';
import ErrorState from './ErrorState.vue';
import type { RecordSearchOption } from '@core/ui/record-picker';
import RecordSearchMenu from './RecordSearchMenu.vue';
import RecordSearchPopover from './RecordSearchPopover.vue';
import type { RecordPickerValue } from './record-picker';

defineOptions({ inheritAttrs: false });
const props = withDefaults(
  defineProps<{
    objectKey: string;
    modelValue?: RecordPickerValue | RecordPickerValue[];
    multiple?: boolean;
    disabled?: boolean;
    invalid?: boolean;
    placeholder?: string;
    scope?: 'active' | 'trash';
    filters?: Filter[];
    size?: 'sm' | 'md';
    variant?: 'outline' | 'ghost';
  }>(),
  {
    placeholder: translateUi('uiSelectARecord'),
    scope: 'active',
    size: 'md',
    variant: 'outline',
  },
);
const emit = defineEmits<{
  'update:modelValue': [value: RecordPickerValue | RecordPickerValue[] | undefined];
}>();
const api = requireInjection(recordsPort);
const quickOpen = ref(false);
const expanded = ref(false);
const control = ref<InstanceType<typeof UFieldGroup>>();
const reference = computed<HTMLElement | undefined>(() => control.value?.$el);
const menu = ref<InstanceType<typeof RecordSearchMenu>>();
const query = ref('');
const delayedQuery = ref('');
const offset = ref(0);
const limit = 20;
const objectKey = computed(() => props.objectKey);
const metadata = useObject(objectKey);
let debounce: ReturnType<typeof setTimeout> | undefined;
let restoringFocus = false;

watch(query, (value) => {
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    delayedQuery.value = value.trim();
    offset.value = 0;
  }, 180);
});
onBeforeUnmount(() => clearTimeout(debounce));
watch(objectKey, () => {
  offset.value = 0;
});

const selected = computed<RecordPickerValue[]>(() =>
  Array.isArray(props.modelValue) ? props.modelValue : props.modelValue ? [props.modelValue] : [],
);
const titleField = computed(() => metadata.data.value?.titleField ?? undefined);
const candidates = useQuery({
  queryKey: computed(() => [
    'record-picker',
    props.objectKey,
    props.scope,
    props.filters,
    delayedQuery.value,
    offset.value,
  ]),
  enabled: computed(() => (quickOpen.value || expanded.value) && Boolean(metadata.data.value)),
  queryFn: ({ signal }) => {
    const request: RecordQuery = {
      limit,
      offset: offset.value,
      filters: [...(props.filters ?? [])],
    };
    const title = titleField.value;
    if (title) {
      request.sortField = title;
      request.sortDirection = 'asc';
      if (delayedQuery.value)
        request.filters!.push({ field: title, op: 'contains', value: delayedQuery.value });
    }
    return props.scope === 'trash'
      ? api.trash(props.objectKey, request, signal)
      : api.query(props.objectKey, request, signal);
  },
});
function value(record: RecordEnvelope): RecordPickerValue {
  const title = titleField.value ? record.values[titleField.value] : undefined;
  return {
    objectKey: record.objectKey,
    id: record.id,
    label: typeof title === 'string' && title.trim() ? title : record.id,
  };
}
const identity = (item: RecordPickerValue) => `${item.objectKey}:${item.id}`;
function option(item: RecordPickerValue): RecordSearchOption {
  return { id: identity(item), label: item.label };
}
const page = computed(() => (candidates.data.value?.items ?? []).map(value));
const choices = computed(() => page.value.map(option));
const loading = computed(
  () =>
    query.value.trim() !== delayedQuery.value ||
    metadata.isPending.value ||
    candidates.isFetching.value,
);
const byIdentity = computed(
  () => new Map([...selected.value, ...page.value].map((item) => [identity(item), item])),
);
function update(next: RecordSearchOption | RecordSearchOption[] | undefined) {
  if (props.disabled) return;
  if (props.multiple) {
    if (!Array.isArray(next)) return;
    emit(
      'update:modelValue',
      next.flatMap((item) => {
        const current = byIdentity.value.get(item.id);
        return current ? [current] : [];
      }),
    );
  } else {
    emit(
      'update:modelValue',
      next && !Array.isArray(next) ? byIdentity.value.get(next.id) : undefined,
    );
  }
  query.value = '';
}
function focusInput() {
  restoringFocus = true;
  void nextTick(() => {
    menu.value?.focus();
    restoringFocus = false;
  });
}
function toggleQuick(value: boolean) {
  if (value && (expanded.value || restoringFocus)) return;
  quickOpen.value = value;
  if (value) offset.value = 0;
}
function toggleExpanded() {
  expanded.value = !expanded.value;
  quickOpen.value = false;
  if (expanded.value) offset.value = 0;
  else focusInput();
}
function choose(id: string) {
  const item = byIdentity.value.get(id);
  if (!item || props.disabled) return;
  if (props.multiple && !selected.value.some((entry) => identity(entry) === id))
    emit('update:modelValue', [...selected.value, item]);
  else if (!props.multiple) emit('update:modelValue', item);
  expanded.value = false;
  query.value = '';
  focusInput();
}
</script>

<template>
  <FieldTheme :size="size">
    <div v-bind="$attrs" class="record-picker min-w-0">
      <UFieldGroup ref="control" :size="size" class="w-full items-stretch">
        <slot name="before" />
        <UInput
          v-if="disabled && !multiple"
          disabled
          variant="none"
          :model-value="selected[0]?.label"
          :placeholder="placeholder"
          :aria-label="placeholder"
          :ui="{
            base: 'disabled:cursor-default disabled:opacity-100 caret-transparent focus-visible:outline-0',
          }"
          class="min-w-0 flex-1"
        />
        <RecordSearchMenu
          v-else
          ref="menu"
          v-model:search-term="query"
          :open="quickOpen"
          :model-value="
            multiple ? selected.map(option) : selected[0] ? option(selected[0]) : undefined
          "
          :items="choices"
          :multiple="multiple"
          :size="size"
          :variant="disabled ? 'none' : variant"
          :disabled="disabled"
          :invalid="invalid"
          :loading="quickOpen && loading"
          :placeholder="placeholder"
          :aria-label="placeholder"
          :aria-invalid="invalid || undefined"
          class="min-w-0 flex-1"
          @update:open="toggleQuick"
          @update:model-value="update"
        >
          <template v-if="candidates.error.value" #content-top>
            <ErrorState :error="candidates.error.value" @retry="candidates.refetch()" />
          </template>
        </RecordSearchMenu>
        <UButton
          type="button"
          :color="invalid ? 'error' : 'neutral'"
          :variant="variant"
          :size="size"
          class="shrink-0 self-stretch"
          square
          icon="i-tabler-list-search"
          :aria-label="selected.length && !multiple ? selected[0]?.label : placeholder"
          :disabled="disabled"
          aria-haspopup="dialog"
          :aria-expanded="expanded"
          @click="toggleExpanded"
        />
        <UButton
          v-if="!multiple && selected.length && !disabled"
          type="button"
          color="neutral"
          :variant="variant"
          :size="size"
          square
          icon="i-tabler-x"
          :aria-label="translateUi('uiClearSelection')"
          @click="update(undefined)"
        />
        <slot name="fx" />
      </UFieldGroup>
      <RecordSearchPopover
        v-model:open="expanded"
        v-model:search-term="query"
        :reference="reference"
        :size="size"
        :label="placeholder"
        :items="choices"
        :loading="loading"
        :disabled="disabled"
        :error="metadata.error.value ?? candidates.error.value"
        :offset="offset"
        :limit="limit"
        :total="candidates.data.value?.total ?? 0"
        @choose="choose"
        @restore="focusInput"
        @retry="metadata.error.value ? metadata.refetch() : candidates.refetch()"
        @page="offset = $event"
      />
    </div>
  </FieldTheme>
</template>
