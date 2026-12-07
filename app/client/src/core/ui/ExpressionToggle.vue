<script setup lang="ts">
import FieldSegmentButton from './FieldSegmentButton.vue';

defineProps<{ active?: boolean; disabled?: boolean; label: string }>();
</script>
<template>
  <FieldSegmentButton
    class="workflow-fx-segment"
    :label="label"
    :disabled="disabled"
    :aria-pressed="Boolean(active)"
  >
    fx
  </FieldSegmentButton>
</template>
<style scoped>
.workflow-fx-segment {
  border-inline-start: 1px solid var(--line);
  color: var(--field-segments-accent, var(--ink));
  font: italic 600 13px/1 monospace;
}
.workflow-fx-segment[aria-pressed='true'] {
  color: var(--field-segments-accent, var(--brand));
  background: color-mix(in srgb, var(--field-segments-accent, var(--brand)) 12%, var(--surface));
}
.workflow-fx-segment:focus-visible {
  text-decoration: underline;
}
</style>
