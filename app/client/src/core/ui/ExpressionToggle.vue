<script setup lang="ts">
import FieldSegmentButton from './FieldSegmentButton.vue';

defineProps<{ active?: boolean; disabled?: boolean; label: string }>();
</script>
<template>
  <FieldSegmentButton
    class="workflow-fx-segment"
    icon="i-tabler-math-function"
    :label="label"
    :disabled="disabled"
    :active="active"
    :aria-pressed="Boolean(active)"
  />
</template>
