<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { focusTemporalPadding, keepTemporalAnchor } from './temporal-field-focus';
import { computed, nextTick, ref, watch } from 'vue';
import ClockPicker from './ClockPicker.vue';
import DormantTemporalInput from './DormantTemporalInput.vue';
import { useDormantControl } from '../use-dormant-control';
import UInput from '@nuxt/ui/components/Input.vue';
import UInputDate from '@nuxt/ui/components/InputDate.vue';
import UInputTime, { type InputTimeProps } from '@nuxt/ui/components/InputTime.vue';
import UCalendar from '@nuxt/ui/components/Calendar.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import QuietButton from '@core/ui/QuietButton.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import {
  CalendarDateTime,
  parseDate,
  parseDateTime,
  toCalendarDate,
  toTime,
  type DateValue,
} from '@internationalized/date';
import { Temporal } from 'temporal-polyfill';
import type { ControlProps } from './control-props';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '../handlers/temporal-handler';
const uiText = useUiText();
const props = defineProps<ControlProps & { pickerOnFieldOnly?: boolean }>();
const emit = defineEmits<{ change: [value: string | boolean]; activate: []; commit: [] }>();
const control = useDormantControl(() => props.dormant);
const calendarOpen = ref(false);
const segmentKind = ref<'both' | 'date' | 'time'>('both');
const anchor = ref<HTMLElement>();
watch(
  () => props.dormant,
  (dormant) => {
    if (dormant) calendarOpen.value = false;
  },
);
function calendarPointer(event: PointerEvent) {
  if (!props.dormant || event.button !== 0) return;
  event.preventDefault();
  calendarOpen.value = true;
  emit('activate');
}
let applying = false;
async function apply() {
  if (props.disabled || applying || !calendarOpen.value) return;
  applying = true;
  // Let the selected day/time reach the shared draft before requesting its save.
  await nextTick();
  emit('commit');
  calendarOpen.value = false;
  applying = false;
}
function confirmEnter(event: KeyboardEvent) {
  // Native keyboard events can flush microtasks between capture and the calendar's
  // own key handler. Confirm after that handler has selected the focused day.
  if (!event.isComposing) setTimeout(() => void apply(), 0);
}
const labels = useLabels();
const dateOnly = computed(() => props.field.resultType === 'date' || props.allDay);
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const value = computed<DateValue | undefined>(() => {
  try {
    if (!props.input) return undefined;
    return dateOnly.value
      ? parseDate(String(props.input).slice(0, 10))
      : parseDateTime(String(props.input));
  } catch {
    return undefined;
  }
});
const time = computed(() =>
  value.value instanceof CalendarDateTime ? toTime(value.value) : undefined,
);
function update(next: DateValue | null | undefined) {
  emit(
    'change',
    next
      ? `${next}${props.allDay && props.field.resultType === 'datetime' ? 'T00:00:00' : ''}`
      : '',
  );
}
function choose(next: DateValue | undefined) {
  if (!next) {
    if (dateOnly.value) void apply();
    return;
  }
  if (dateOnly.value) {
    update(toCalendarDate(next));
    void apply();
    return;
  }
  const current = value.value instanceof CalendarDateTime ? value.value : undefined;
  update(
    new CalendarDateTime(
      next.year,
      next.month,
      next.day,
      current?.hour ?? 0,
      current?.minute ?? 0,
      current?.second ?? 0,
      current?.millisecond ?? 0,
    ),
  );
}
function chooseTime(next: InputTimeProps<false>['modelValue']) {
  if (!next) return;
  const day =
    value.value ??
    parseDate(
      Temporal.Now.zonedDateTimeISO(effectiveZone(labels.timeZone.value)).toPlainDate().toString(),
    );
  update(
    new CalendarDateTime(
      day.year,
      day.month,
      day.day,
      next.hour,
      next.minute,
      next.second,
      next.millisecond,
    ),
  );
}
function focus(event: FocusEvent) {
  if (event.target instanceof HTMLElement && event.target.dataset['segment'] && !props.disabled) {
    segmentKind.value = ['hour', 'minute', 'second', 'dayPeriod'].includes(
      event.target.dataset['segment'],
    )
      ? 'time'
      : 'date';
    anchor.value = event.target.closest<HTMLElement>('[data-slot=base]') ?? event.target;
    calendarOpen.value = true;
    if (props.dormant) emit('activate');
  }
  if (event.target instanceof Element && event.target.closest('[data-slot="segment"]'))
    controls.focus('date');
}
function today() {
  const now = Temporal.Now.zonedDateTimeISO(effectiveZone(labels.timeZone.value));
  emit(
    'change',
    dateOnly.value
      ? `${now.toPlainDate()}${props.field.resultType === 'datetime' ? 'T00:00:00' : ''}`
      : now.toPlainDateTime().toString({ smallestUnit: 'minute' }),
  );
  if (dateOnly.value) void apply();
}
</script>
<template>
  <UInput
    v-if="substitutionLabel"
    size="md"
    :model-value="substitutionLabel"
    disabled
    class="field-input-control"
    :data-quiet="quiet ? 'true' : undefined"
  />
  <component
    :is="dormant ? DormantTemporalInput : UInputDate"
    :ref="control"
    v-else
    :key="resetKey"
    :id="id"
    size="md"
    class="field-temporal-control group/date-field w-full min-w-0"
    :data-quiet="quiet ? 'true' : undefined"
    :aria-invalid="invalid || undefined"
    :aria-describedby="describedBy"
    :variant="controls.variant('date')"
    :ui="{
      base: pickerOnFieldOnly
        ? 'gap-0 px-2'
        : `gap-0 ${$slots['actions-start'] ? 'pe-24' : 'pe-16'}`,
      segment: `px-0 min-w-[2ch] w-auto data-[segment=day]:w-auto data-[segment=month]:w-auto data-[segment=year]:w-auto data-[segment=year]:min-w-[4ch] data-[segment=literal]:min-w-0 ${!value && !controls.isActive('date') ? 'opacity-0' : ''}`,
    }"
    :model-value="value"
    :range="false"
    :locale="labels.locale.value"
    :granularity="dateOnly ? 'day' : 'minute'"
    :hour-cycle="24"
    hide-time-zone
    :disabled="disabled"
    :aria-label="label ?? field.key"
    @update:model-value="update"
    @pointerdown="focusTemporalPadding"
    @focusin="focus"
    @focusout="controls.blur('date', $event)"
  >
    <template #trailing>
      <slot name="actions-start" />
      <slot v-if="!controls.isActive('date')" name="trailing" />
      <ClearValueButton
        v-else
        data-control-action="date"
        :disabled="disabled"
        :label="uiText('fieldsClearDate')"
        @blur="controls.blur('date', $event)"
        @clear="emit('change', '')"
      />
      <QuietButton
        v-if="dormant && !pickerOnFieldOnly"
        type="button"
        color="neutral"
        variant="link"
        size="xs"
        class="opacity-0 group-hover/date-field:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        data-control-action="date"
        icon="i-tabler-calendar"
        :disabled="disabled"
        :aria-label="labels.t('calendar')"
        aria-haspopup="dialog"
        aria-expanded="false"
        @pointerdown="calendarPointer"
        @click="
          calendarOpen = true;
          emit('activate');
        "
      />
      <UPopover
        v-else
        v-model:open="calendarOpen"
        :reference="anchor"
        :content="{
          onInteractOutside: (e: CustomEvent<{ originalEvent: Event }>) =>
            keepTemporalAnchor(e, anchor),
          onOpenAutoFocus: (event: Event) => event.preventDefault(),
          onCloseAutoFocus: (event: Event) => event.preventDefault(),
        }"
      >
        <UButton
          v-if="!pickerOnFieldOnly"
          type="button"
          color="neutral"
          variant="link"
          size="xs"
          class="opacity-0 group-hover/date-field:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
          data-control-action="date"
          icon="i-tabler-calendar"
          :disabled="disabled"
          :aria-label="labels.t('calendar')"
          @pointerdown="calendarPointer"
          @blur="controls.blur('date', $event)"
        />
        <template #content>
          <div class="grid gap-2 p-2" @keydown.enter.capture="confirmEnter">
            <UCalendar
              v-if="segmentKind !== 'time'"
              :range="false"
              :multiple="false"
              :model-value="value"
              :locale="labels.locale.value"
              @update:model-value="choose"
            />
            <ClockPicker
              v-if="segmentKind === 'time'"
              :hour="time?.hour"
              :minute="time?.minute"
              @change="chooseTime"
            />
            <label
              v-if="!dateOnly && segmentKind === 'both'"
              class="flex items-center justify-between gap-3 px-2 text-sm"
            >
              {{ uiText('time') }}
              <UInputTime
                size="md"
                :model-value="time"
                :range="false"
                :locale="labels.locale.value"
                :hour-cycle="24"
                granularity="minute"
                :ui="{
                  base: 'gap-0',
                  segment:
                    'px-0 min-w-[2ch] not-data-[segment=literal]:w-auto data-[segment=literal]:min-w-0',
                }"
                :disabled="disabled"
                :aria-label="uiText('time')"
                @update:model-value="chooseTime"
              />
            </label>
            <div class="flex items-center justify-between gap-2">
              <UButton color="neutral" variant="link" size="sm" @click="today">{{
                labels.t('today')
              }}</UButton>
              <UButton v-if="!dateOnly" size="sm" :disabled="disabled" @click="apply">{{
                labels.t('apply')
              }}</UButton>
            </div>
          </div>
        </template>
      </UPopover>
    </template>
  </component>
</template>
