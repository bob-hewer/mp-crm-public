<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import { computed } from 'vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { fieldFocusClasses } from '@core/fields/field-theme';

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
  <UCheckbox
    :model-value="cancelled ? 'indeterminate' : completed"
    size="sm"
    color="neutral"
    indeterminate-icon="i-tabler-check"
    :ui="{ base: fieldFocusClasses.button }"
    class="shrink-0"
    :disabled="disabled"
    :aria-label="accessibleLabel"
    :title="accessibleLabel"
    @update:model-value="emit('change', !cancelled && $event === true)"
  />
</template>
