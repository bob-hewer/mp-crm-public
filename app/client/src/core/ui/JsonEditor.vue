<script setup lang="ts">
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useLabels } from '@core/i18n/use-labels';
import FieldErrorTooltip from './FieldErrorTooltip.vue';
defineProps<{
  modelValue: string;
  label?: string;
  rows?: number;
  disabled?: boolean;
  error?: string;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();
const { t } = useLabels();
</script>
<template>
  <UFormField :label="label" :error="error || undefined" :ui="{ error: 'sr-only' }">
    <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="error">
      <UTextarea
        :model-value="modelValue"
        :rows="rows ?? 12"
        :disabled="disabled"
        class="w-full font-mono"
        spellcheck="false"
        :aria-label="label ?? t('source')"
        :color="error ? 'error' : undefined"
        :aria-invalid="invalid || undefined"
        :aria-describedby="describedBy"
        @update:model-value="emit('update:modelValue', String($event))"
      />
    </FieldErrorTooltip>
  </UFormField>
</template>
