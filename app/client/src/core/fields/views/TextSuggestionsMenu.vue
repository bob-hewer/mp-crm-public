<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useAvailableOptions } from '../use-available-options';
import type { ControlProps } from './control-props';
const uiText = useUiText();
const props = defineProps<ControlProps>();
const emit = defineEmits<{ change: [value: string | boolean] }>();
const choices = useAvailableOptions(props, [], 'suggest');
function choose(key: string) {
  const option = choices.available.value.find((item) => item.key === key);
  if (option) emit('change', option.label);
}
</script>
<template>
  <div class="grid gap-1 justify-items-start">
    <USelectMenu
      :items="choices.available.value"
      value-key="key"
      :model-value="undefined"
      :size="size"
      :aria-label="uiText('fieldsSuggestionsForValue1', label ?? field.key)"
      :placeholder="uiText('fieldsSuggestions')"
      :disabled="disabled || choices.pending.value || !!choices.error.value"
      @update:model-value="choose"
    />
    <ErrorState v-if="choices.error.value" :error="choices.error.value" />
  </div>
</template>
