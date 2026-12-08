<script setup lang="ts">
import { computed } from 'vue';
import UInput from '@nuxt/ui/components/Input.vue';
import currencies from '@resources/forms/FieldEditor/currencies.json';
import NumericInput from './NumericInput.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import type { ControlProps } from './control-props';
import { useLabels } from '@core/i18n/use-labels';
import { useDormantControl } from '../use-dormant-control';
import { fieldFocusClasses } from '../field-theme';
import { formatDecimalField } from '../handlers/decimal-handler';
import { IntegerHandler } from '../handlers/integer-handler';
const props = defineProps<ControlProps>();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const emit = defineEmits<{
  change: [value: string | boolean];
}>();
const { locale } = useLabels();
const { bind } = useDormantControl(() => props.dormant);
const mode = computed(() => {
  if (props.field.resultType === 'currency') return 'currency';
  if (props.field.resultType === 'decimal') return 'decimal';
  return 'integer';
});
const currency = computed(() => {
  const code = props.field.config['currency'];
  if (mode.value !== 'currency' || typeof code !== 'string') return undefined;
  return currencies.find((item) => item.code === code)?.symbol ?? code;
});
const immutable = computed(() => props.readOnly || props.variant === 'none');
const integer = new IntegerHandler();
const display = computed(() =>
  mode.value === 'integer'
    ? integer.format(props.input, { field: props.field, locale: locale.value, timeZone: 'UTC' })
    : formatDecimalField(props.input, props.field, locale.value),
);
</script>
<template>
  <UInput
    v-if="dormant || immutable"
    :ref="bind"
    :id="id"
    :model-value="display || String(input)"
    :size="size"
    :variant="immutable ? 'none' : 'ghost'"
    :disabled="disabled || immutable"
    :aria-label="label ?? field.key"
    :ui="{ base: immutable ? fieldFocusClasses.dormant : fieldFocusClasses.input }"
    class="field-input-control w-full"
    :class="{ 'linear-input-empty': input === '' }"
  >
    <template v-if="$slots.trailing" #trailing><slot name="trailing" /></template>
  </UInput>
  <NumericInput
    v-else
    :ref="bind"
    :size="size"
    :mode="mode"
    :locale="locale"
    :variant="immutable ? 'none' : invalid ? 'outline' : controls.variant('input')"
    :color="invalid ? 'error' : undefined"
    :highlight="invalid || controls.isActive('input')"
    :id="id"
    :aria-label="label ?? field.key"
    :model-value="String(input)"
    :disabled="disabled || immutable"
    class="field-input-control w-full"
    :class="{ 'linear-input-empty': input === '' }"
    :aria-invalid="invalid || undefined"
    :aria-describedby="describedBy"
    @update:model-value="emit('change', $event)"
    @focus="controls.focus('input')"
    @blur="controls.blur('input', $event)"
  >
    <template v-if="currency" #leading
      ><span class="text-muted">{{ currency }}</span></template
    >
    <template #trailing>
      <ClearValueButton
        v-if="controls.isActive('input') && input && !field.required && !immutable"
        :size="size"
        data-control-action="input"
        :disabled="disabled"
        @blur="controls.blur('input', $event)"
        @clear="emit('change', '')"
      />
      <slot v-else name="trailing" />
    </template>
  </NumericInput>
</template>
