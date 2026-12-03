<script setup lang="ts">
defineProps<{
  modelValue: string;
  choices: readonly { value: string; label: string; lines: number }[];
  label: string;
}>();
defineEmits<{ 'update:modelValue': [value: string] }>();
</script>
<template>
  <div class="segmented-choices" role="group" :aria-label="label">
    <button
      v-for="choice in choices"
      :key="choice.value"
      type="button"
      :title="choice.label"
      :aria-label="choice.label"
      :aria-pressed="modelValue === choice.value"
      @click="$emit('update:modelValue', choice.value)"
    >
      <span class="row-height-icon" aria-hidden="true"
        ><i v-for="line in choice.lines" :key="line"
      /></span>
    </button>
  </div>
</template>
