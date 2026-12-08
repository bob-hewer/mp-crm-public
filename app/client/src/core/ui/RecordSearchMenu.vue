<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId } from 'vue';
import RecordReferenceTags from './RecordReferenceTags.vue';
import type { RecordSearchOption } from './record-picker';
import RecordSearchPopover from './RecordSearchPopover.vue';
import UInputMenu from '@nuxt/ui/components/InputMenu.vue';
import { useUiText } from '@core/i18n/ui-text';
import { fieldFocusClasses, settingsFieldAnchor } from '@core/fields/field-theme';

defineOptions({ inheritAttrs: false });
const props = defineProps<{
  items: RecordSearchOption[];
  placeholder?: string;
  multiple?: boolean;
  keepOpenOnSelect?: boolean;
  emptyText?: string;
  disabled?: boolean;
  loading?: boolean;
  size: 'sm' | 'md';
  variant?: 'ghost' | 'outline' | 'none';
  invalid?: boolean;
}>();
const emit = defineEmits<{ unmatchedEnter: [] }>();
const value = defineModel<RecordSearchOption | RecordSearchOption[]>();
const open = defineModel<boolean>('open', { required: true });
const searchTerm = defineModel<string>('searchTerm', { required: true });
const control = ref<{ inputRef?: HTMLInputElement }>();
const tagInput = ref<{ inputRef?: HTMLInputElement; $el: HTMLElement }>();
const fieldAnchor = computed(() =>
  settingsFieldAnchor(props.multiple ? tagInput.value?.$el : control.value?.inputRef),
);
const suggestions = ref<InstanceType<typeof RecordSearchPopover>>();
const listId = useId();
const tags = computed(() => (Array.isArray(value.value) ? value.value : []));
function pickTag(id: string) {
  const item = props.items.find((candidate) => candidate.id === id);
  if (!item || item.disabled || props.disabled || tags.value.some((tag) => tag.id === id)) return;
  value.value = [...tags.value, item];
  searchTerm.value = '';
  if (!props.keepOpenOnSelect) open.value = false;
  void nextTick(focus);
}
function inputTag(event: Event) {
  if (event.target instanceof HTMLInputElement) searchTerm.value = event.target.value;
  open.value = true;
}
function tagKey(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    event.stopPropagation();
    if (open.value) {
      const first = props.items.find(
        (item) => !item.disabled && !tags.value.some((tag) => tag.id === item.id),
      );
      if (!props.loading) {
        if (first) pickTag(first.id);
        else emit('unmatchedEnter');
      }
    }
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    open.value = true;
    void nextTick(() => suggestions.value?.focusList());
  } else if (open.value && event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    open.value = false;
  }
}
const uiText = useUiText();
defineSlots<{
  leading?: () => unknown;
  'item-leading'?: (scope: { item: RecordSearchOption }) => unknown;
  'tags-item-text'?: (scope: { item: RecordSearchOption }) => unknown;
  'content-top'?: () => unknown;
}>();
const initialSearch = searchTerm.value;
let ready = false;

// InputMenu resets its search model at mount. Keep the pending form search in
// the parent and use the native display hook for the initial single preview.
onMounted(() => {
  queueMicrotask(() => {
    ready = true;
  });
});
function search(value: string) {
  if (value || !initialSearch || (ready && control.value?.inputRef?.matches(':focus'))) {
    searchTerm.value = value;
  }
}
function display(option: RecordSearchOption | undefined) {
  return searchTerm.value || option?.label || '';
}
function handleKey(event: KeyboardEvent) {
  if (!open.value || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'Escape') open.value = false;
}
function focus() {
  (props.multiple ? tagInput : control).value?.inputRef?.focus();
}
defineExpose({ focus });
</script>

<template>
  <RecordReferenceTags
    v-if="multiple"
    ref="tagInput"
    v-bind="$attrs"
    :model-value="tags"
    :value="searchTerm"
    :size="size"
    :variant="variant"
    :color="invalid ? 'error' : undefined"
    :highlight="invalid"
    :disabled="disabled"
    :placeholder="disabled ? undefined : placeholder"
    role="combobox"
    aria-haspopup="dialog"
    aria-autocomplete="list"
    :aria-expanded="open"
    :aria-controls="open ? listId : undefined"
    @input="inputTag"
    @focus="open = true"
    @click="open = true"
    @keydown="tagKey"
    @update:model-value="value = $event"
  >
    <template v-if="$slots['tags-item-text']" #item-text="scope"
      ><slot name="tags-item-text" v-bind="scope"
    /></template>
  </RecordReferenceTags>
  <RecordSearchPopover
    v-if="multiple && !disabled && open"
    v-model:open="open"
    v-model:search-term="searchTerm"
    ref="suggestions"
    :list-id="listId"
    :empty-text="emptyText"
    :reference="fieldAnchor ?? tagInput?.$el"
    :label="placeholder ?? uiText('relationsSearchRecords')"
    :items="items"
    :size="size"
    :loading="loading"
    :offset="0"
    :limit="items.length || 20"
    :total="items.length"
    quick
    @choose="pickTag"
    @restore="focus"
  >
    <template v-if="$slots['content-top']" #tools><slot name="content-top" /></template>
    <template v-if="$slots['item-leading']" #item-leading="scope"
      ><slot name="item-leading" v-bind="scope"
    /></template>
  </RecordSearchPopover>
  <UInputMenu
    v-if="!multiple"
    ref="control"
    :model-value="Array.isArray(value) ? undefined : value"
    @update:model-value="value = $event"
    v-model:open="open"
    v-bind="$attrs"
    :search-term="searchTerm"
    :display-value="display"
    :items="loading ? [] : items"
    :placeholder="placeholder"
    :size="size"
    :variant="variant ?? 'outline'"
    :color="invalid ? 'error' : undefined"
    :highlight="invalid"
    :disabled="disabled"
    :loading="loading"
    :trailing="false"
    :reset-search-term-on-blur="false"
    :reset-model-value-on-clear="false"
    :content="{ align: 'start', reference: fieldAnchor }"
    :ui="{
      content: 'z-50',
      base: [
        disabled ? fieldFocusClasses.dormant : '',
        fieldFocusClasses.input,
        fieldFocusClasses.composite,
      ].join(' '),
    }"
    by="id"
    open-on-focus
    open-on-click
    ignore-filter
    @update:search-term="search"
    @keydown.esc="handleKey"
    @keydown.enter="handleKey"
  >
    <template v-if="$slots.leading" #leading>
      <slot name="leading" />
    </template>
    <template v-if="$slots['item-leading']" #item-leading="scope">
      <slot name="item-leading" v-bind="scope" />
    </template>
    <template #empty>
      {{ uiText(loading ? 'loading' : 'collaborationNoAvailableRecords') }}
    </template>
    <template v-if="$slots['content-top']" #content-top>
      <slot name="content-top" />
    </template>
  </UInputMenu>
</template>
