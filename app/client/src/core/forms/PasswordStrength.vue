<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import UProgress from '@nuxt/ui/components/Progress.vue';
const uiText = useUiText();
const props = withDefaults(defineProps<{ value: string; minimum?: number }>(), { minimum: 14 });
const score = computed(
  () =>
    [
      props.value.length >= props.minimum,
      /[a-z]/.test(props.value),
      /[A-Z]/.test(props.value),
      /\d/.test(props.value),
    ].filter(Boolean).length,
);
const strength = computed(() =>
  score.value < 2
    ? translateUi('formsWeak')
    : score.value < 4
      ? translateUi('formsMedium')
      : translateUi('formsStrong'),
);
</script>
<template>
  <div class="space-y-2">
    <UProgress
      v-if="value"
      :model-value="score"
      :max="4"
      :color="score < 2 ? 'error' : score < 4 ? 'warning' : 'success'"
      size="sm"
      :aria-label="uiText('formsPasswordStrength')"
    />
    <p>
      {{ value ? uiText('formsValue1Password', strength) : '' }}{{ uiText('formsAtLeast') }}
      {{ minimum }} {{ uiText('formsCharacters') }}
    </p>
  </div>
</template>
