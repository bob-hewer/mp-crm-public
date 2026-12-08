<script setup lang="ts">
import { computed } from 'vue';
import { useFilter } from 'reka-ui';
import AppIcon from './AppIcon.vue';
import UChip from '@nuxt/ui/components/Chip.vue';
import RecordSearchMenu from './RecordSearchMenu.vue';
import type { RecordSearchOption } from './record-picker';
import type { FieldSize, FieldVariant } from '@core/fields/field-theme';
import { useUiText } from '@core/i18n/ui-text';

defineOptions({ inheritAttrs: false });
const props = defineProps<{
  modelValue: readonly string[];
  options: readonly {
    key: string;
    label: string;
    disabled?: boolean;
    icon?: string;
    description?: string;
    color?: string;
  }[];
  required?: boolean;
  disabled?: boolean;
  loading?: boolean;
  size?: FieldSize;
  variant?: FieldVariant;
  invalid?: boolean;
  placeholder?: string;
  limit?: number;
}>();
const emit = defineEmits<{ 'update:modelValue': [keys: string[]]; unmatchedEnter: [] }>();
const open = defineModel<boolean>('open', { default: false });
const search = defineModel<string>('searchTerm', { default: '' });
const uiText = useUiText();
const filter = useFilter({ sensitivity: 'base' });
const byKey = computed(() => new Map(props.options.map((option) => [option.key, option])));
const tags = computed(() =>
  props.modelValue.slice(0, props.limit).map((key) => ({
    id: key,
    label: byKey.value.get(key)?.label ?? key,
    removable: !props.required || props.modelValue.length > 1,
    collectionRow: true,
  })),
);
const items = computed(() =>
  props.options
    .filter(
      (option) =>
        !props.modelValue.includes(option.key) &&
        filter.contains(option.label, search.value.trim()),
    )
    .map((option) => ({ ...option, id: option.key })),
);
function update(items: RecordSearchOption | RecordSearchOption[] | undefined) {
  if (props.disabled || !Array.isArray(items)) return;
  const keys = new Set(items.map((item) => item.id));
  const visible = new Set(tags.value.map((tag) => tag.id));
  const next = props.modelValue.filter((key) => !visible.has(key) || keys.has(key));
  for (const key of keys) {
    if (!props.modelValue.includes(key) && byKey.value.has(key) && !byKey.value.get(key)?.disabled)
      next.push(key);
  }
  if (!props.required || next.length) emit('update:modelValue', next);
}
</script>
<template>
  <RecordSearchMenu
    v-bind="$attrs"
    v-model:open="open"
    v-model:search-term="search"
    :model-value="tags"
    :items="items"
    :size="size ?? 'md'"
    :variant="variant"
    :invalid="invalid"
    :loading="loading"
    :disabled="disabled"
    :required="required && !modelValue.length"
    :placeholder="placeholder"
    :empty-text="uiText('settingsNoOptions')"
    multiple
    keep-open-on-select
    @unmatched-enter="emit('unmatchedEnter')"
    @update:model-value="update"
  >
    <template #item-leading="{ item }">
      <AppIcon
        v-if="byKey.get(item.id)?.icon"
        :name="byKey.get(item.id)!.icon!"
        :size="15"
        :style="{ color: byKey.get(item.id)?.color }"
      />
      <UChip
        v-else-if="byKey.get(item.id)?.color"
        standalone
        size="md"
        :style="{ '--ui-primary': byKey.get(item.id)?.color }"
      />
    </template>
    <template v-if="$slots['content-top']" #content-top><slot name="content-top" /></template>
  </RecordSearchMenu>
</template>
