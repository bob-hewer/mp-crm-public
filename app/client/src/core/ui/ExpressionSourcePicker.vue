<script setup lang="ts">
import { computed, ref } from 'vue';
import { injectThemeContext } from '@nuxt/ui/composables/useComponentProps';
import UButton from '@nuxt/ui/components/Button.vue';
import { useFormField } from '@nuxt/ui/composables/useFormField';
import type { FieldSize } from '@core/fields/field-theme';
import ExpressionInsertMenu from './ExpressionInsertMenu.vue';
import { sourceMenuItems } from './expression-menu';
const props = defineProps<{
  items: readonly { label: string; value: string }[];
  modelValue?: string;
  placeholder?: string;
  size?: FieldSize;
}>();
const { defaults } = injectThemeContext();
const trigger = ref<InstanceType<typeof UButton>>();
const { id, size: formSize, ariaAttrs } = useFormField<{ size?: FieldSize }>(props);
const resolvedSize = computed(() => {
  if (formSize.value === 'sm') return 'sm';
  return formSize.value ? 'md' : undefined;
});
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const menu = computed(() =>
  sourceMenuItems(props.items, ({ value }) => emit('update:modelValue', value)),
);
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
      color="neutral"
      variant="outline"
      trailing-icon="i-tabler-chevron-down"
      class="w-full justify-between text-left"
      :aria-label="placeholder"
    >
      {{ items.find((item) => item.value === modelValue)?.label ?? (modelValue || placeholder) }}
    </UButton>
  </ExpressionInsertMenu>
</template>
