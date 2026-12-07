<script setup lang="ts">
import { computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import ExpressionInsertMenu from './ExpressionInsertMenu.vue';
import { sourceMenuItems } from './expression-menu';
const props = defineProps<{
  items: readonly { label: string; value: string }[];
  modelValue?: string;
  placeholder?: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const menu = computed(() =>
  sourceMenuItems(props.items, ({ value }) => emit('update:modelValue', value)),
);
</script>
<template>
  <ExpressionInsertMenu :items="menu">
    <UButton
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
