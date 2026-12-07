<script setup lang="ts">
import { computed, defineComponent, watch } from 'vue';
import { DateFieldInput, DateFieldRoot, injectDateFieldRootContext } from 'reka-ui';
import { tv } from '@nuxt/ui/utils/tv';
import { useLocale } from '@nuxt/ui/composables/useLocale';
import dateTheme from '#build/ui/input-date';
import type { DateValue } from '@internationalized/date';
import { datePatternParts, formatDateSegment, type DatePatternPart } from '../temporal-format';

const inputDate = tv(dateTheme);
const props = defineProps<{
  modelValue?: DateValue;
  pattern: string;
  locale: string;
  granularity: 'day' | 'minute';
  disabled?: boolean;
  id?: string;
  size?: 'md';
  ui?: { base?: string; segment?: string };
  variant?: 'ghost' | 'outline';
}>();
const emit = defineEmits<{
  'update:modelValue': [value: DateValue | undefined];
  incomplete: [];
}>();
const { t } = useLocale();
const style = computed(() =>
  inputDate({ variant: props.variant, size: props.size, trailing: true }),
);
const parts = computed(() => datePatternParts(props.pattern));
// Legacy numeric format tokens use Gregorian dates and Latin digits in every locale.
const segmentLocale = computed(() =>
  new Intl.Locale(props.locale, { calendar: 'gregory', numberingSystem: 'latn' }).toString(),
);

// Reka publishes a model only after every segment of a new date is filled.
const EmptyDateDraft = defineComponent({
  emits: ['incomplete'],
  setup(_, { emit }) {
    const { segmentValues } = injectDateFieldRootContext();
    watch(
      () => {
        const values = Object.values(segmentValues.value);
        return values.some((value) => typeof value === 'number') && values.includes(null);
      },
      (incomplete) => {
        if (incomplete) emit('incomplete');
      },
    );
    return () => null;
  },
});

function segmentText(
  part: Exclude<DatePatternPart, { part: 'literal' }>,
  segments: { part: string; value: string }[],
) {
  const value = segments.find((segment) => segment.part === part.part)?.value.trim() ?? '';
  return /^\d+$/.test(value) ? formatDateSegment(part, Number(value), props.locale) : value;
}
</script>

<template>
  <DateFieldRoot
    :id="id"
    v-slot="{ segments }"
    data-slot="base"
    :class="style.base({ class: ui?.base })"
    :model-value="modelValue"
    :locale="segmentLocale"
    :granularity="granularity"
    :hour-cycle="24"
    hide-time-zone
    :disabled="disabled"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <EmptyDateDraft v-if="!modelValue" @incomplete="emit('incomplete')" />
    <template v-for="(part, index) in parts" :key="index">
      <span
        v-if="part.part === 'literal'"
        data-slot="segment"
        data-segment="literal"
        aria-hidden="true"
        :class="style.segment({ class: [ui?.segment, 'whitespace-pre'] })"
        >{{ part.value }}</span
      >
      <DateFieldInput
        v-else
        data-slot="segment"
        :data-segment="part.part"
        :part="part.part"
        :class="style.segment({ class: ui?.segment })"
        :aria-label="t(`inputDate.${part.part}`)"
        >{{ segmentText(part, segments) }}</DateFieldInput
      >
    </template>
    <span data-slot="trailing" :class="style.trailing()"><slot name="trailing" /></span>
  </DateFieldRoot>
</template>
