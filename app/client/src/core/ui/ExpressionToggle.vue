<script setup lang="ts">
defineProps<{ active?: boolean; disabled?: boolean; label: string }>();
</script>
<template>
  <button
    type="button"
    class="workflow-fx-segment"
    :aria-label="label"
    :disabled="disabled"
    :aria-pressed="Boolean(active)"
    :title="label"
  >
    fx
  </button>
</template>
<style scoped>
.workflow-fx-segment {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 32px;
  min-height: var(--workflow-input-height, 32px);
  padding: 0;
  border: 0;
  border-inline-start: 1px solid var(--line);
  border-radius: 0;
  background: transparent;
  color: var(--ink);
  font: italic 600 13px/1 monospace;
}
.workflow-fx-segment:not(:disabled):hover {
  background: var(--surface-muted);
}
.workflow-fx-segment[aria-pressed='true'] {
  color: var(--brand);
  background: color-mix(in srgb, var(--brand) 12%, var(--surface));
}
.workflow-fx-segment:focus-visible {
  outline: 2px solid var(--ui-accent);
  outline-offset: -2px;
}
</style>
