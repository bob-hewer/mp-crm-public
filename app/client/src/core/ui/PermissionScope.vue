<script setup lang="ts">
import USelect from '@nuxt/ui/components/Select.vue';
const props = defineProps<{
  modelValue: string;
  items: { value: string; label: string }[];
  readonly?: boolean;
  disabled?: boolean;
}>();
defineEmits<{ 'update:modelValue': [value: string] }>();
const colors: Record<string, string> = {
  denied: 'text-red-600',
  all: 'text-green-700',
  own: 'text-black',
  group: 'text-blue-600',
};
</script>
<template>
  <span v-if="readonly" :class="colors[modelValue]">{{
    props.items.find((item) => item.value === modelValue)?.label ?? modelValue
  }}</span>
  <USelect
    v-else
    :model-value="modelValue"
    :items="items"
    :disabled="disabled"
    class="w-full"
    :ui="{ value: colors[modelValue] }"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <template #item-label="{ item }"
      ><span :class="colors[item.value]">{{ item.label }}</span></template
    >
  </USelect>
</template>
