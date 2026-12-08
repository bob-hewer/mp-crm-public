<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useLabels } from '@core/i18n/use-labels';
defineProps<{
  types: { value: string; label: string }[];
  locked?: boolean;
  errors?: { label?: string; key?: string };
}>();
const label = defineModel<string>('label', { required: true });
const fieldKey = defineModel<string>('fieldKey', { required: true });
const type = defineModel<string>('type', { required: true });
const { t } = useLabels();
</script>
<template>
  <UFormField class="grid gap-1.5 text-sm" :label="t('label')">
    <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="errors?.label">
      <UInput
        v-model="label"
        required
        :color="errors?.label ? 'error' : undefined"
        :aria-label="t('label')"
        :aria-invalid="invalid || undefined"
        :aria-describedby="describedBy"
      />
    </FieldErrorTooltip>
  </UFormField>
  <UFormField class="grid gap-1.5 text-sm" :label="t('key')">
    <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="errors?.key">
      <UInput
        v-model="fieldKey"
        :disabled="locked"
        required
        :color="errors?.key ? 'error' : undefined"
        :aria-label="t('key')"
        :aria-invalid="invalid || undefined"
        :aria-describedby="describedBy"
      />
    </FieldErrorTooltip>
  </UFormField>
  <UFormField class="grid gap-1.5 text-sm" :label="t('type')">
    <USelect v-model="type" :aria-label="t('type')" :disabled="locked" :items="types" />
  </UFormField>
</template>
