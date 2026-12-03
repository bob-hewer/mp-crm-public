<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { computed } from 'vue';

const props = defineProps<{
  completed: boolean;
  outcome?: unknown;
  label: string;
  disabled?: boolean;
}>();
const emit = defineEmits<{ change: [completed: boolean] }>();
const cancelled = computed(() => props.outcome === 'failure');
const accessibleLabel = computed(() =>
  cancelled.value
    ? props.disabled
      ? translateUi('recordsTaskCanceled')
      : translateUi('recordsOpenCanceledTask')
    : props.label,
);
</script>
<template>
  <button
    type="button"
    role="checkbox"
    class="task-completion"
    :aria-checked="cancelled ? 'mixed' : completed"
    :disabled="disabled"
    :aria-label="accessibleLabel"
    :title="accessibleLabel"
    @click="emit('change', cancelled ? false : !completed)"
  >
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect
        x=".5"
        y=".5"
        width="15"
        height="15"
        rx="4"
        :fill="completed || cancelled ? '#999999' : 'none'"
        :stroke="completed || cancelled ? '#999999' : 'var(--line-strong)'"
      />
      <path
        v-if="completed || cancelled"
        d="m4 8 2.6 2.6 5.4-5.4"
        fill="none"
        stroke="#000000"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  </button>
</template>
<style scoped>
.task-completion {
  display: inline-grid;
  place-items: center;
  flex: none;
  padding: 0;
  background: transparent;
  border: 0;
  border-radius: 4px;
}
.task-completion:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: 2px;
}
</style>
