<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';

import USelect from '@nuxt/ui/components/Select.vue';

defineProps<{ label: string; everyone: boolean; disabled?: boolean }>();
defineEmits<{ change: [everyone: boolean] }>();
const options = [
  {
    get label() {
      return translateUi('trashAll');
    },
    value: 'all',
  },
  {
    get label() {
      return translateUi('resourcesSelectedUsers');
    },
    value: 'selected',
  },
];
</script>

<template>
  <div class="resource-grant grid gap-1">
    <label class="grid gap-1">
      <span class="text-sm font-medium">{{ label }}</span>
      <USelect
        :items="options"
        :aria-label="label"
        :model-value="everyone ? 'all' : 'selected'"
        :disabled="disabled"
        @update:model-value="$emit('change', $event === 'all')"
      />
    </label>
    <slot v-if="!everyone" />
  </div>
</template>

<style scoped>
.resource-grant :deep(.record-image),
.resource-grant :deep(.record-field-heading) {
  display: none;
}
</style>
