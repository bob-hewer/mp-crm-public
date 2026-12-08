<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
defineProps<{
  modelValue: string;
  choices: readonly { value: string; label: string; lines: number }[];
  label: string;
}>();
defineEmits<{ 'update:modelValue': [value: string] }>();
</script>
<template>
  <UFieldGroup size="sm" class="w-full" role="group" :aria-label="label">
    <UButton
      v-for="choice in choices"
      :key="choice.value"
      type="button"
      :title="choice.label"
      :aria-label="choice.label"
      :aria-pressed="modelValue === choice.value"
      :color="modelValue === choice.value ? 'primary' : 'neutral'"
      variant="outline"
      class="flex-1 justify-center"
      @click="$emit('update:modelValue', choice.value)"
    >
      <span class="row-height-icon" aria-hidden="true"
        ><i v-for="line in choice.lines" :key="line"
      /></span>
    </UButton>
  </UFieldGroup>
</template>
