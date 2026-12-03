<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useAvailableOptions } from '../use-available-options';
import type { ControlProps } from './control-props';
const uiText = useUiText();
const props = defineProps<ControlProps>();
const emit = defineEmits<{ change: [value: string | boolean] }>();
const choices = useAvailableOptions(props, [], 'suggest');
function choose(keys: string[]) {
  const option = choices.available.value.find((item) => item.key === keys[0]);
  if (option) emit('change', option.label);
}
</script>
<template>
  <div class="grid gap-1 justify-items-start">
    <OptionPillMenu
      :options="choices.available.value"
      :values="[]"
      :label="uiText('fieldsSuggestionsForValue1', label ?? field.key)"
      :placeholder="uiText('fieldsSuggestions')"
      :disabled="disabled || choices.pending.value || !!choices.error.value"
      @change="choose"
    />
    <ErrorState v-if="choices.error.value" :error="choices.error.value" />
  </div>
</template>
