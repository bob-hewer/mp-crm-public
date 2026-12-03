<script setup lang="ts">
import { computed } from 'vue';
import { formatDecimalField } from '../handlers/decimal-handler';
import UInput from '@nuxt/ui/components/Input.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import type { ControlProps } from './control-props';
import { useLabels } from '@core/i18n/use-labels';
const props = defineProps<ControlProps>();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const emit = defineEmits<{
  change: [value: string | boolean];
}>();
const { t, locale } = useLabels();
const displayed = computed(() => {
  const raw = String(props.input);
  if (props.field.resultType !== 'currency' || controls.isActive('input')) return raw;
  return formatDecimalField(raw.replace(',', '.'), props.field, locale.value) || raw;
});
</script>
<template>
  <div class="field-control-stack grid gap-1">
    <UInput
      size="md"
      :variant="controls.variant('input')"
      :id="id"
      :aria-label="label ?? field.key"
      :model-value="displayed"
      :disabled="disabled"
      class="field-input-control font-mono"
      :data-quiet="quiet ? 'true' : undefined"
      :readonly="readOnly"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      inputmode="decimal"
      @update:model-value="emit('change', String($event))"
      @focus="controls.focus('input')"
      @blur="controls.blur('input', $event)"
      ><template #trailing
        ><slot v-if="!controls.isActive('input')" name="trailing" />
        <ClearValueButton
          v-else
          data-control-action="input"
          :disabled="disabled"
          @blur="controls.blur('input', $event)"
          @clear="emit('change', '')"
        /> </template
    ></UInput>
    <span v-if="field.type === 'duration'" class="text-xs text-muted">{{ t('seconds') }}</span>
  </div>
</template>
