<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { dateSegmentCharacters } from '../control-sizing';
import UInput from '@nuxt/ui/components/Input.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import { computed, nextTick, ref, watch } from 'vue';
import { formatLocalDate, parseLocalDate } from '../temporal-format';
const uiText = useUiText();
const props = defineProps<{
  input: string;
  pattern: string;
  locale: string;
  dateOnly: boolean;
  disabled?: boolean;
  id?: string;
  variant?: 'ghost' | 'outline';
  quiet?: boolean;
}>();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const activeKey = computed(() =>
  segments.value.parts.findIndex((_, index) => controls.isActive(index)),
);
const emit = defineEmits<{ change: [value: string] }>();
const segments = computed(() => {
  let cursor = 0;
  const result: {
    token: string;
    before: string;
    minute: boolean;
    label: string;
    digits: number;
  }[] = [];
  for (const match of props.pattern.matchAll(/yyyy|mmmm|mmm|mm|dd|HH/g)) {
    const token = match[0];
    const minute = props.pattern.slice(0, match.index).includes('HH');
    result.push({
      token,
      before: props.pattern.slice(cursor, match.index),
      minute,
      label:
        token === 'yyyy'
          ? translateUi('fieldsYear')
          : token === 'dd'
            ? translateUi('day')
            : token === 'HH'
              ? translateUi('reminderHours')
              : minute
                ? translateUi('fieldsMinutes')
                : translateUi('month'),
      digits: token === 'yyyy' ? 4 : 2,
    });
    cursor = match.index + token.length;
  }
  return { parts: result, tail: props.pattern.slice(cursor) };
});
const values = ref<string[]>([]);
const inputs = ref<HTMLInputElement[]>([]);
let ownValue: string | undefined;
function reset() {
  const raw = props.input;
  try {
    values.value = segments.value.parts.map((part) => {
      const pattern = part.minute ? 'HH:mm' : part.token;
      const value = raw ? formatLocalDate(raw, pattern, props.locale) : '';
      return part.minute ? value.slice(3) : value;
    });
  } catch {
    values.value = segments.value.parts.map(() => '');
  }
}
watch(
  () => [props.input, props.pattern, props.locale],
  () => {
    if (props.input !== ownValue) reset();
    ownValue = undefined;
  },
  { immediate: true },
);
function setInput(index: number, element: unknown) {
  if (element instanceof HTMLInputElement) inputs.value[index] = element;
  else if (
    element &&
    typeof element === 'object' &&
    'inputRef' in element &&
    element.inputRef instanceof HTMLInputElement
  )
    inputs.value[index] = element.inputRef;
}
function publish() {
  if (values.value.every((value) => !value)) ownValue = '';
  else {
    const text =
      segments.value.parts
        .map((part, index) => part.before + (values.value[index] ?? ''))
        .join('') + segments.value.tail;
    try {
      ownValue = parseLocalDate(text, props.pattern, props.locale, props.dateOnly);
    } catch {
      ownValue = `invalid:${text}`;
    }
  }
  emit('change', ownValue);
}
function normalizeMonth(index: number) {
  const part = segments.value.parts[index];
  const value = values.value[index] ?? '';
  if (
    part &&
    (part.token === 'mmm' || part.token === 'mmmm') &&
    /^\d{1,2}$/.test(value) &&
    Number(value) >= 1 &&
    Number(value) <= 12
  )
    values.value[index] = formatLocalDate(
      `2000-${value.padStart(2, '0')}-01`,
      part.token,
      props.locale,
    );
}
function inputSegment(index: number, event: Event) {
  const part = segments.value.parts[index];
  if (!part || !(event.target instanceof HTMLInputElement)) return;
  const numeric = part.token !== 'mmm' && part.token !== 'mmmm';
  const value = numeric
    ? event.target.value.replace(/\D/g, '').slice(0, part.digits)
    : event.target.value;
  event.target.value = value;
  values.value[index] = value;
  publish();
  if (numeric && value.length === part.digits && index < segments.value.parts.length - 1)
    void nextTick(() => {
      inputs.value[index + 1]?.focus();
      inputs.value[index + 1]?.select();
    });
}
function blur(index: number) {
  const before = values.value[index];
  normalizeMonth(index);
  if (before !== values.value[index]) publish();
  const part = segments.value.parts[index];
  if (part && values.value[index] && part.token !== 'mmm' && part.token !== 'mmmm')
    values.value[index] = values.value[index]!.padStart(part.digits, '0');
  // Focus and blur alone must not truncate stored seconds or mark a form dirty.
}
function keydown(index: number, event: KeyboardEvent) {
  if (['.', ',', ':', '/', '-', 'ArrowRight', 'ArrowLeft'].includes(event.key)) {
    event.preventDefault();
    const next = event.key === 'ArrowLeft' ? index - 1 : index + 1;
    inputs.value[next]?.focus();
    inputs.value[next]?.select();
  }
}
</script>
<template>
  <div class="date-segments" @focusout="controls.blur(activeKey, $event)">
    <template v-for="(part, index) in segments.parts" :key="`${index}:${part.token}`">
      <span v-if="part.before" class="date-segments__literal" aria-hidden="true">{{
        part.before
      }}</span>
      <UInput
        size="md"
        :variant="controls.variant(index)"
        :ui="{
          base: index === segments.parts.length - 1 && $slots['trailing'] ? 'ps-0 pe-6' : 'px-0',
        }"
        :id="index === 0 ? id : undefined"
        :ref="(element) => setInput(index, element)"
        :model-value="values[index] ?? ''"
        :disabled="disabled"
        :aria-label="part.label"
        :inputmode="part.token === 'mmm' || part.token === 'mmmm' ? 'text' : 'numeric'"
        :placeholder="
          part.token === 'yyyy'
            ? uiText('fieldsYyyy')
            : part.token === 'dd'
              ? uiText('fieldsDd')
              : part.token === 'HH'
                ? uiText('fieldsHh')
                : uiText('fieldsMm')
        "
        :style="{
          width:
            index === segments.parts.length - 1 && $slots['trailing']
              ? `calc(${dateSegmentCharacters(part.token)}ch + 24px)`
              : `${dateSegmentCharacters(part.token)}ch`,
        }"
        @input="inputSegment(index, $event)"
        @blur="
          blur(index);
          controls.blur(index, $event);
        "
        @keydown="keydown(index, $event)"
        @focus="
          controls.focus(index);
          inputs[index]?.select();
        "
        ><template v-if="index === segments.parts.length - 1" #trailing
          ><slot name="trailing" :active="activeKey >= 0" :action-key="activeKey" /></template
      ></UInput>
    </template>
    <span v-if="segments.tail" aria-hidden="true">{{ segments.tail }}</span>
  </div>
</template>
