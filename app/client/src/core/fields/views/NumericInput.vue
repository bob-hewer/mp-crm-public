<script setup lang="ts">
import { computed, useTemplateRef, watch } from 'vue';
import UInput, { type InputProps } from '@nuxt/ui/components/Input.vue';
import { vMaska } from 'maska/vue';
import { fieldFocusClasses } from '../field-theme';
import { currencyInputFormat, numericDraft } from '../numeric-input';

const props = withDefaults(
  defineProps<{
    mode?: 'integer' | 'decimal' | 'currency';
    locale?: string;
    variant?: InputProps['variant'];
    ui?: InputProps['ui'];
  }>(),
  { mode: 'integer', locale: 'en' },
);
const model = defineModel<string>({ required: true });
const control = useTemplateRef('control');
const inputRef = computed(() => control.value?.inputRef);
const currency = computed(() =>
  props.mode === 'currency' ? currencyInputFormat(props.locale) : undefined,
);
const display = computed(() => currency.value?.display(model.value) ?? model.value);
const ui = computed(() => ({
  ...props.ui,
  base: [
    props.ui?.base,
    fieldFocusClasses.input,
    props.variant === 'none' && fieldFocusClasses.dormant,
  ]
    .filter(Boolean)
    .join(' '),
}));
let composing = false;
let lastInput: string | undefined;
watch(
  model,
  () => {
    lastInput = undefined;
  },
  { flush: 'sync' },
);

function filter(event: Event) {
  if (!(event.target instanceof HTMLInputElement)) return;
  if (composing || ('isComposing' in event && event.isComposing)) {
    event.stopImmediatePropagation();
    return;
  }
  if (currency.value) return;
  const input = event.target;
  const raw = input.value;
  const filtered = numericDraft(raw, props.mode === 'decimal');
  if (filtered === raw) return;
  const start = input.selectionStart ?? raw.length;
  const end = input.selectionEnd ?? start;
  const direction = input.selectionDirection ?? undefined;
  input.value = filtered;
  input.setSelectionRange(
    numericDraft(raw.slice(0, start), props.mode === 'decimal').length,
    numericDraft(raw.slice(0, end), props.mode === 'decimal').length,
    direction,
  );
}

function finishComposition(event: CompositionEvent) {
  composing = false;
  event.target?.dispatchEvent(new Event('input', { bubbles: true }));
}

function update(value: unknown) {
  const input = String(value ?? '');
  const next = currency.value?.parse(input) ?? input;
  if (next === lastInput) return;
  lastInput = next;
  model.value = next;
}

defineExpose({ inputRef });
</script>

<template>
  <UInput
    ref="control"
    v-maska="currency?.mask"
    type="text"
    :inputmode="mode === 'integer' ? 'numeric' : 'decimal'"
    :model-value="display"
    :variant="variant"
    :ui="ui"
    @input.capture="filter"
    @compositionstart="composing = true"
    @compositionend="finishComposition"
    @update:model-value="update"
  >
    <template v-if="$slots.leading" #leading><slot name="leading" /></template>
    <template v-if="$slots.trailing" #trailing><slot name="trailing" /></template>
  </UInput>
</template>
