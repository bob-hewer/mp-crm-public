<script setup lang="ts">
import { computed, ref } from 'vue';
import { injectThemeContext } from '@nuxt/ui/composables/useComponentProps';
import UButton from '@nuxt/ui/components/Button.vue';
import { useFormField } from '@nuxt/ui/composables/useFormField';
import type { FieldSize } from '@core/fields/field-theme';
import ExpressionInsertMenu from './ExpressionInsertMenu.vue';
import { sourceMenuItems, type ExpressionMenuItem } from './expression-menu';
const props = defineProps<{
  items: readonly { label: string; value: string }[];
  modelValue?: string;
  placeholder?: string;
  actions?: ExpressionMenuItem[];
  icon?: string;
  size?: FieldSize;
}>();
const { defaults } = injectThemeContext();
const trigger = ref<InstanceType<typeof UButton>>();
const { id, size: formSize, ariaAttrs } = useFormField<{ size?: FieldSize }>(props);
const resolvedSize = computed(() => {
  if (formSize.value === 'sm') return 'sm';
  return formSize.value ? 'md' : undefined;
});
const selectedLabel = computed(
  () => props.items.find((item) => item.value === props.modelValue)?.label,
);
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const menu = computed(() => [
  ...sourceMenuItems(props.items, ({ value }) => emit('update:modelValue', value)),
  ...(props.actions ?? []),
]);
</script>
<template>
  <ExpressionInsertMenu :items="menu" :size="resolvedSize" :reference="trigger?.$el">
    <UButton
      ref="trigger"
      :class="defaults.select?.class"
      :id="id"
      :size="resolvedSize"
      v-bind="ariaAttrs"
      type="button"
      :icon="icon"
      color="neutral"
      variant="outline"
      trailing-icon="i-tabler-chevron-down"
      class="w-full justify-between text-left"
      :aria-label="placeholder"
    >
      <span class="truncate" :title="selectedLabel">
        {{ selectedLabel ?? (modelValue || placeholder) }}
      </span>
    </UButton>
  </ExpressionInsertMenu>
</template>
