<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { focusTemporalPadding, keepTemporalAnchor } from './temporal-field-focus';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import ClockPicker from './ClockPicker.vue';
import { useDormantControl } from '../use-dormant-control';
import UInput from '@nuxt/ui/components/Input.vue';
import UInputDate from '@nuxt/ui/components/InputDate.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import DateDraftObserver from './DateDraftObserver.vue';
import { fieldFocusClasses, settingsFieldAnchor } from '../field-theme';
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
import { effectiveZone, TemporalHandler } from '../handlers/temporal-handler';
import { datePattern, formatLocalDate } from '../temporal-format';
import { useMinuteSignal } from '@core/ui/use-minute-signal';
import type { ControlDraft } from '@core/forms/record-draft';
import type { DateRange } from 'reka-ui';
const uiText = useUiText();
const props = defineProps<
  ControlProps & {
    pickerOnFieldOnly?: boolean;
    rangeEnd?: string;
    allowOpenEnd?: boolean;
  }
>();
const emit = defineEmits<{
  change: [value: string | boolean];
  pending: [draft: ControlDraft];
  incomplete: [value: boolean];
  activate: [];
  commit: [];
  range: [start: string, end: string];
}>();
const { bind: control, root: controlRoot } = useDormantControl(() => props.dormant);
const calendarOpen = ref(false);
const segmentKind = ref<'both' | 'date' | 'time'>('both');
const anchor = ref<HTMLElement>();
const settingsAnchor = computed(() => settingsFieldAnchor(anchor.value ?? controlRoot()));
watch(
  () => props.dormant,
  (dormant) => {
    if (dormant) calendarOpen.value = false;
  },
);
function calendarPointer(event: PointerEvent) {
  segmentKind.value = 'both';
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
  if (!event.isComposing && !ranged.value) setTimeout(() => void apply(), 0);
}
const labels = useLabels();
const dateOnly = computed(() => props.field.resultType === 'date' || props.allDay === true);
const pattern = computed(() => datePattern(props.field.config, dateOnly.value));
const minute = useMinuteSignal(() =>
  Boolean(props.dormant && props.field.config['relativeDisplay']),
);
const display = computed(() => {
  const input = String(props.input);
  const locale = labels.locale.value;
  const start = value.value ? formatLocalDate(String(value.value), pattern.value, locale) : input;
  const end = selectedRange.value.end
    ? formatLocalDate(String(selectedRange.value.end), pattern.value, locale)
    : '';
  if (end) return `${start} – ${end}`;
  if (!input || !props.field.config['relativeDisplay'] || props.allDay) return start;
  void minute.value;
  const handler = new TemporalHandler(dateOnly.value ? 'date' : 'datetime');
  const context = { field: props.field, locale, timeZone: labels.timeZone.value };
  try {
    return handler.format(handler.fromInput(input, context), context);
  } catch {
    return start;
  }
});
const segmentReset = ref(0);
const segmentIncomplete = ref(false);
const partialStart = ref(false);
const partialEnd = ref(false);
const invalidDate = computed(
  () => props.invalid || segmentIncomplete.value || props.controlDraft?.invalid,
);
watch(segmentIncomplete, (value) => emit('incomplete', value), { flush: 'sync' });
onBeforeUnmount(() => {
  if (segmentIncomplete.value) emit('incomplete', false);
});
watch([() => props.input, () => props.resetKey, pattern, dateOnly], () => {
  segmentIncomplete.value = false;
  partialStart.value = false;
});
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
const ranged = computed(() => props.rangeEnd !== undefined);
const selectedRange = computed<DateRange>(() => ({
  start: value.value ? toCalendarDate(value.value) : undefined,
  end: parseRangeEnd(props.rangeEnd),
}));
function parseRangeEnd(input: string | undefined) {
  try {
    return input ? parseDate(input) : undefined;
  } catch {
    return undefined;
  }
}
const calendarRange = ref<DateRange>();
watch(calendarOpen, (open) => {
  if (!open) calendarRange.value = undefined;
});
function incomplete() {
  segmentIncomplete.value = true;
  emit('pending', { input: props.input, invalid: true });
}
function update(next: DateValue | undefined, picker = false) {
  // Reka also emits undefined when just one segment is unfinished.
  if (!next) return incomplete();
  const unchanged = value.value?.compare(next) === 0;
  if (picker && unchanged && segmentIncomplete.value) segmentReset.value++;
  segmentIncomplete.value = false;
  if (unchanged && !props.controlDraft) return;
  const input = `${next}${props.allDay && props.field.resultType === 'datetime' ? 'T00:00:00' : ''}`;
  emit('change', input);
}
function clear() {
  const root = controlRoot();
  const doc = root?.ownerDocument;
  const focused = doc?.activeElement;
  const segment = root?.contains(focused ?? null)
    ? focused?.getAttribute('data-segment')
    : undefined;
  segmentIncomplete.value = false;
  partialEnd.value = false;
  segmentReset.value++;
  if (ranged.value) emit('range', '', '');
  else emit('change', '');
  if (!doc || segment === undefined) return;
  // Recreate Reka's segment state and return focus to the cleared field.
  void nextTick(() => {
    if (doc.activeElement !== doc.body) return;
    const inputs = controlRoot()?.querySelectorAll<HTMLElement>(
      '[role="spinbutton"]:not([aria-disabled="true"])',
    );
    const target = Array.from(inputs ?? []).find((input) => input.dataset['segment'] === segment);
    (target ?? inputs?.[0])?.focus();
  });
}
function updateInput(next: DateValue | DateRange | null | undefined) {
  if (!ranged.value) return update((next ?? undefined) as DateValue | undefined);
  if (
    next &&
    'start' in next &&
    next.start &&
    (next.end || (props.allowOpenEnd && !props.rangeEnd && !partialEnd.value))
  ) {
    segmentIncomplete.value = false;
    emit('range', String(next.start), next.end?.toString() ?? '');
  } else incomplete();
}
function clearEnd() {
  segmentIncomplete.value = false;
  partialEnd.value = false;
  segmentReset.value++;
  emit('range', String(props.input).slice(0, 10), '');
}
function chooseRange(next: DateRange | null | undefined) {
  if (!next) return;
  calendarRange.value = next;
  if (!next.start || !next.end) return;
  updateInput(next);
  void apply();
}
function choose(next: DateValue | undefined) {
  if (!next) {
    if (segmentIncomplete.value && value.value) update(value.value, true);
    if (dateOnly.value) void apply();
    return;
  }
  if (dateOnly.value) {
    update(toCalendarDate(next), true);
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
    true,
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
    true,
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
function openFromPadding(event: PointerEvent) {
  if (!focusTemporalPadding(event)) return;
  anchor.value = event.currentTarget as HTMLElement;
  segmentKind.value = 'both';
  calendarOpen.value = true;
}
function activateDate(event: FocusEvent) {
  if (props.disabled || props.readOnly) return;
  if (event.target instanceof HTMLElement)
    anchor.value = event.target.closest<HTMLElement>('[data-slot=base]') ?? event.target;
  calendarOpen.value = true;
  emit('activate');
}
function today() {
  const now = Temporal.Now.zonedDateTimeISO(effectiveZone(labels.timeZone.value));
  if (ranged.value) {
    const day = parseDate(now.toPlainDate().toString());
    chooseRange({ start: day, end: day });
    return;
  }
  if (dateOnly.value) choose(parseDate(now.toPlainDate().toString()));
  else update(parseDateTime(now.toPlainDateTime().toString({ smallestUnit: 'minute' })), true);
}
</script>
<template>
  <UInput
    v-if="substitutionLabel"
    :size="size"
    :model-value="substitutionLabel"
    disabled
    class="field-input-control"
    :data-quiet="quiet ? 'true' : undefined"
  />
  <UInput
    v-else-if="dormant || disabled || readOnly"
    :ref="control"
    :id="id"
    :size="size"
    :model-value="display"
    :variant="disabled || readOnly ? 'none' : controls.variant('date')"
    :disabled="disabled || readOnly"
    :aria-label="label ?? field.key"
    :ui="{ base: disabled || readOnly ? fieldFocusClasses.dormant : fieldFocusClasses.input }"
    data-quiet="true"
    class="field-input-control date-field-display group/date-field w-full min-w-0"
    @focus="activateDate"
  >
    <template #trailing>
      <slot name="trailing" />
      <QuietButton
        v-if="!pickerOnFieldOnly && !disabled && !readOnly"
        color="neutral"
        variant="link"
        :size="size"
        class="opacity-0 group-hover/date-field:opacity-100 focus-visible:opacity-100"
        data-control-action="date"
        icon="i-tabler-calendar"
        :aria-label="labels.t('calendar')"
        aria-haspopup="dialog"
        :aria-expanded="calendarOpen"
        @pointerdown="calendarPointer"
        @click="
          calendarOpen = true;
          emit('activate');
        "
      />
    </template>
  </UInput>
  <UInputDate
    :ref="control"
    v-else
    :key="`${resetKey}:${pattern}:${dateOnly}:${segmentReset}`"
    :id="id"
    :size="size"
    class="field-temporal-control group/date-field w-full min-w-0"
    :data-quiet="quiet ? 'true' : undefined"
    :aria-invalid="invalidDate || undefined"
    :aria-describedby="describedBy"
    :variant="controls.variant('date')"
    :color="invalidDate ? 'error' : undefined"
    :highlight="invalidDate || controls.isActive('date')"
    :ui="{
      base: `${pickerOnFieldOnly ? 'gap-0 px-2' : 'gap-0 pe-16'} ${fieldFocusClasses.composite}`,
      segment: `px-0 min-w-[2ch] w-auto data-[segment=day]:w-auto data-[segment=month]:w-auto data-[segment=year]:w-auto data-[segment=year]:min-w-[4ch] data-[segment=hour]:ms-1 data-[segment=literal]:min-w-0 ${quiet && !value && !segmentIncomplete && !controlDraft?.invalid && !controls.isActive('date') ? 'opacity-0' : ''}`,
    }"
    :model-value="ranged ? selectedRange : value"
    :locale="labels.locale.value"
    :hide-time-zone="true"
    :hour-cycle="24"
    :range="ranged"
    :granularity="dateOnly ? 'day' : 'minute'"
    :disabled="disabled"
    :aria-label="label ?? field.key"
    @update:model-value="updateInput"
    @keydown.esc.capture="calendarOpen = false"
    @pointerdown="openFromPadding"
    @focusin="focus"
    @focusout="controls.blur('date', $event)"
  >
    <DateDraftObserver
      :range="ranged"
      @incomplete="incomplete"
      @partial="
        (start, end) => {
          partialStart = start;
          partialEnd = end;
        }
      "
    />
    <template #trailing>
      <slot v-if="!controls.isActive('date')" name="trailing" />
      <ClearValueButton
        v-else-if="!field.required && (input !== '' || segmentIncomplete)"
        data-control-action="date"
        :size="size"
        :disabled="disabled"
        :label="uiText('fieldsClearDate')"
        @blur="controls.blur('date', $event)"
        @clear="clear"
      />
      <ClearValueButton
        v-if="ranged && allowOpenEnd && (rangeEnd || partialEnd) && !disabled && !partialStart"
        data-control-action="date"
        :size="size"
        :label="`${labels.t('clear')} ${labels.t('scheduleEndDate')}`"
        @clear="clearEnd"
      />
      <UPopover
        v-model:open="calendarOpen"
        :reference="settingsAnchor ?? anchor"
        :ui="
          settingsAnchor
            ? { content: 'w-(--reka-popper-anchor-width) max-w-(--reka-popper-available-width)' }
            : undefined
        "
        :content="{
          align: settingsAnchor ? 'start' : undefined,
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
          :size="size"
          :class="
            quiet
              ? 'opacity-0 group-hover/date-field:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100'
              : undefined
          "
          data-control-action="date"
          icon="i-tabler-calendar"
          :disabled="disabled"
          :aria-label="labels.t('calendar')"
          @pointerdown="calendarPointer"
          @click="segmentKind = 'both'"
          @blur="controls.blur('date', $event)"
        />
        <template #content>
          <div class="grid gap-2 p-2" @keydown.enter.capture="confirmEnter">
            <UCalendar
              v-if="ranged"
              range
              :model-value="calendarRange ?? selectedRange"
              :locale="labels.locale.value"
              :size="size"
              @update:model-value="chooseRange"
            />
            <UCalendar
              v-else-if="segmentKind !== 'time'"
              :range="false"
              :multiple="false"
              :model-value="value"
              :locale="labels.locale.value"
              :size="size"
              @update:model-value="choose"
            />
            <ClockPicker
              v-if="segmentKind === 'time'"
              :hour="time?.hour"
              :minute="time?.minute"
              @change="chooseTime"
            />
            <UFormField
              v-if="!dateOnly && segmentKind === 'both'"
              :label="uiText('time')"
              :size="size"
              orientation="horizontal"
            >
              <UInputTime
                :size="size"
                :model-value="time"
                :range="false"
                :locale="labels.locale.value"
                :hour-cycle="24"
                granularity="minute"
                :ui="{
                  base: `gap-0 ${fieldFocusClasses.composite}`,
                  segment:
                    'px-0 min-w-[2ch] not-data-[segment=literal]:w-auto data-[segment=literal]:min-w-0',
                }"
                :disabled="disabled"
                :aria-label="uiText('time')"
                @update:model-value="chooseTime"
              />
            </UFormField>
            <div class="flex items-center justify-between gap-2">
              <UButton color="neutral" variant="link" :size="size" @click="today">{{
                labels.t('today')
              }}</UButton>
              <UButton v-if="!dateOnly" :size="size" :disabled="disabled" @click="apply">{{
                labels.t('apply')
              }}</UButton>
            </div>
          </div>
        </template>
      </UPopover>
    </template>
  </UInputDate>
</template>

<style scoped>
.date-field-display :deep(input:has(~ [data-slot='trailing'] > :nth-child(2))) {
  padding-inline-end: 4.5rem;
}
</style>
