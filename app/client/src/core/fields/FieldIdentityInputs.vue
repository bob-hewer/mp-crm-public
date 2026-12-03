<script setup lang="ts">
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
  <label class="grid gap-1.5 text-sm">
    <span class="font-medium">{{ t('label') }}</span>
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
  </label>
  <label class="grid gap-1.5 text-sm">
    <span class="font-medium">{{ t('key') }}</span>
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
  </label>
  <label class="grid gap-1.5 text-sm">
    <span class="font-medium">{{ t('type') }}</span>
    <USelect v-model="type" :aria-label="t('type')" :disabled="locked" :items="types" />
  </label>
</template>
