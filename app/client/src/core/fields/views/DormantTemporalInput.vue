<script lang="ts">
import { tv } from '@nuxt/ui/utils/tv';
import dateTheme from '#build/ui/input-date';
import timeTheme from '#build/ui/input-time';
const formatters = new Map<string, Intl.DateTimeFormat>();
const themes = { date: tv(dateTheme), time: tv(timeTheme) };
const surfaces = {
  date: {
    ghost: themes.date({ variant: 'ghost', size: 'md', trailing: true }),
    outline: themes.date({ variant: 'outline', size: 'md', trailing: true }),
  },
  time: {
    ghost: themes.time({ variant: 'ghost', size: 'md', trailing: true }),
    outline: themes.time({ variant: 'outline', size: 'md', trailing: true }),
  },
};
</script>
<script setup lang="ts">
import { computed } from 'vue';
import type { DateValue, Time } from '@internationalized/date';
import { dateValueParts } from '../temporal-format';

/** The quiet segmented surface uses the same Nuxt theme, without Reka's editing tree. */
const props = defineProps<{
  modelValue?: DateValue | Time;
  locale?: string;
  granularity?: string;
  disabled?: boolean;
  id?: string;
  timeOnly?: boolean;
  pattern?: string;
  ui?: { base?: string; segment?: string };
  variant?: 'ghost' | 'outline';
  size?: 'md';
  range?: boolean;
  hourCycle?: number;
  hideTimeZone?: boolean;
}>();
const style = computed(() => surfaces[props.timeOnly ? 'time' : 'date'][props.variant ?? 'ghost']);
const segmentClass = computed(() => style.value.segment({ class: props.ui?.segment }));
const parts = computed(() => {
  const value = props.modelValue;
  if (props.pattern !== undefined) {
    return dateValueParts(
      value && 'year' in value ? value : undefined,
      props.pattern,
      props.locale ?? 'en',
    );
  }
  const date = value && 'year' in value ? value.toDate('UTC') : new Date(Date.UTC(2000, 0, 1));
  if (value && !('year' in value)) date.setUTCHours(value.hour, value.minute, value.second);
  const options: Intl.DateTimeFormatOptions = {
    timeZone: 'UTC',
    ...(!props.timeOnly ? ({ year: 'numeric', month: '2-digit', day: '2-digit' } as const) : {}),
    ...(props.timeOnly || props.granularity !== 'day'
      ? ({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' } as const)
      : {}),
  };
  const key = JSON.stringify([props.locale, props.timeOnly, props.granularity]);
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(props.locale, options);
    if (formatters.size >= 16) formatters.clear();
    formatters.set(key, formatter);
  }
  return formatter
    .formatToParts(date)
    .filter((part) => part.type !== 'timeZoneName')
    .map((part) => ({
      part: part.type,
      value: value || part.type === 'literal' ? part.value.trim() : '',
    }));
});
</script>
<template>
  <div
    :id="id"
    data-slot="base"
    role="group"
    :data-disabled="disabled || undefined"
    :class="style.base({ class: ui?.base })"
  >
    <span
      v-for="(part, index) in parts"
      :key="index"
      data-slot="segment"
      :data-segment="part.part"
      :class="[
        segmentClass,
        props.pattern !== undefined && part.part === 'literal' && 'whitespace-pre',
      ]"
      :role="part.part === 'literal' ? undefined : 'spinbutton'"
      :tabindex="part.part === 'literal' || disabled ? undefined : 0"
      :contenteditable="part.part === 'literal' || disabled ? undefined : 'true'"
      :aria-label="part.part === 'literal' ? undefined : part.part"
      :aria-disabled="disabled || undefined"
      :data-placeholder="!modelValue || undefined"
      :data-disabled="disabled || undefined"
      >{{ part.value }}</span
    >
    <span data-slot="trailing" :class="style.trailing()"><slot name="trailing" /></span>
  </div>
</template>
