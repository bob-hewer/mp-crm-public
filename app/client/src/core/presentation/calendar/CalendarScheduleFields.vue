<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue';
import { Temporal } from 'temporal-polyfill';
import { focusTemporalPadding, keepTemporalAnchor } from '@core/fields/views/temporal-field-focus';
import ClockPicker from '@core/fields/views/ClockPicker.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import DurationEditor from '@core/fields/views/DurationEditor.vue';
import UInputTime from '@nuxt/ui/components/InputTime.vue';
import { parseTime } from '@internationalized/date';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { LocalizedError } from '@core/i18n/localized-error';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { fieldRuleState } from '@core/filters/field-rules';
import { isEditableField } from '@core/forms/editable-fields';
import { useLabels } from '@core/i18n/use-labels';
import type { CalendarSpec, ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { useRecordActions } from '@core/records/use-record-actions';
import { calendarCreateValues } from './event-projection';

const props = defineProps<{
  record?: RecordEnvelope;
  initialValues?: RecordValues;
  metadata: ObjectDescriptor;
  spec: CalendarSpec;
  disabled: boolean;
  mode?: 'create' | 'patch';
}>();
const emit = defineEmits<{ change: [values: RecordValues]; invalid: [value: boolean] }>();
const labels = useLabels();
const actions = useRecordActions();
const zone = effectiveZone(labels.timeZone.value);
const base = props.record?.values ?? props.initialValues ?? {};
const spec = props.spec;
const startField = computed(() =>
  props.metadata.fields.find((field) => field.key === spec.startField),
);
const endField = computed(
  () => props.metadata.fields.find((field) => field.key === spec.endField) ?? startField.value,
);
const durationField = computed(() =>
  props.metadata.fields.find((field) => field.key === spec.durationField),
);
const dateOnly =
  props.metadata.fields.find((f) => f.key === spec.startField)?.resultType === 'date';
function local(key?: string) {
  const value = key && base[key];
  if (typeof value !== 'string') return;
  return dateOnly
    ? Temporal.PlainDate.from(value).toPlainDateTime()
    : Temporal.Instant.from(value).toZonedDateTimeISO(zone).toPlainDateTime();
}
const start = local(spec.startField);
const duration = spec.durationField && base[spec.durationField];
const end =
  local(spec.endField) ??
  (start && typeof duration === 'number' ? start.add({ seconds: duration }) : undefined);
const allDay = ref(dateOnly || Boolean(spec.allDayField && base[spec.allDayField]));
const date = ref(start?.toPlainDate().toString() ?? '');
const last = ref(
  end
    ? (allDay.value && !dateOnly ? end.subtract({ nanoseconds: 1 }) : end).toPlainDate().toString()
    : '',
);
const time = ref(
  start && !allDay.value ? start.toPlainTime().toString({ smallestUnit: 'minute' }) : '09:00',
);
const finish = ref(
  end && !allDay.value ? end.toPlainTime().toString({ smallestUnit: 'second' }) : '10:00',
);
const estimate = ref(typeof duration === 'number' ? duration : null);
const durationDraft = ref<string>();
function instant(day: Temporal.PlainDate, clock: string) {
  return day.toPlainDateTime(clock).toZonedDateTime(zone, { disambiguation: 'reject' }).toInstant();
}
const range = computed(() => {
  if (!date.value) return undefined;
  try {
    const first = Temporal.PlainDate.from(date.value);
    const final = Temporal.PlainDate.from(last.value || date.value);
    const begin = instant(first, allDay.value ? '00:00' : time.value);
    const stop = allDay.value
      ? instant(final.add({ days: 1 }), '00:00')
      : instant(final, finish.value);
    return Temporal.Instant.compare(stop, begin) > 0 ? { first, final, begin, stop } : undefined;
  } catch {
    return undefined;
  }
});
const durationInput = computed(() => {
  if (durationDraft.value !== undefined) return durationDraft.value;
  const value = range.value;
  if (!date.value) return String(estimate.value ?? '');
  if (!value) return '';
  return String(
    allDay.value
      ? (value.first.until(value.final).days + 1) * 86400
      : value.stop.since(value.begin).total('seconds'),
  );
});
const writable = computed(() => {
  const mode = props.record ? 'patch' : (props.mode ?? 'create');
  return (
    !props.disabled &&
    props.metadata.actions[mode === 'patch' ? 'update' : 'create'] &&
    [spec.startField, spec.endField, spec.durationField, spec.allDayField].every((key) => {
      if (!key) return true;
      const field = props.metadata.fields.find((item) => item.key === key);
      return (
        field &&
        isEditableField(props.metadata, field, mode) &&
        fieldRuleState(
          field,
          props.record?.values ?? props.initialValues ?? {},
          props.metadata.fields,
        ).editable
      );
    })
  );
});
const activeTime = ref<'start' | 'end'>();
const clockAnchor = ref<HTMLElement>();
let pending = false;
const saving = ref(false);
let committed = props.record;
const error = ref('');
let disposed = false;
let dateRevision = 0;
const startIncomplete = ref(false);
const endDraftInput = ref<string>();
const endIncomplete = computed(() => endDraftInput.value !== undefined);
const endInput = computed(() => endDraftInput.value ?? (last.value || date.value));
function setEndIncomplete(value: boolean) {
  endDraftInput.value = value ? endInput.value : undefined;
}
const dateIncomplete = computed(() => startIncomplete.value || endIncomplete.value);
const validationError = computed(() =>
  dateIncomplete.value ? labels.t('invalidDate') : error.value,
);
watch(validationError, (reason) => emit('invalid', Boolean(reason)));
onBeforeUnmount(() => {
  disposed = true;
  if (dateIncomplete.value) pending = false;
  emit('invalid', false);
});
watch(
  dateIncomplete,
  (value) => {
    if (value) dateRevision++;
  },
  { flush: 'sync' },
);
const root = ref<HTMLFormElement>();
const errorId = useId();
const failedValues = shallowRef<RecordValues>();
function changeDate(value: string) {
  const carryEstimate = !date.value && value && estimate.value;
  if (!endIncomplete.value && last.value && date.value && value) {
    const days = Temporal.PlainDate.from(date.value).until(
      Temporal.PlainDate.from(last.value),
    ).days;
    last.value = Temporal.PlainDate.from(value).add({ days }).toString();
  }
  date.value = value;
  if (carryEstimate && !endIncomplete.value) resizeRange(carryEstimate);
}
async function flushChanges() {
  if (saving.value || dateIncomplete.value) return;
  saving.value = true;
  try {
    while (pending && !dateIncomplete.value) {
      pending = false;
      await save();
    }
  } finally {
    saving.value = false;
  }
}
watch(dateIncomplete, () => {
  if (pending) void flushChanges();
});
watch([date, last, time, finish, allDay], () => {
  durationDraft.value = undefined;
  pending = true;
  void flushChanges();
});
async function persist(values: RecordValues) {
  if (!props.record || !committed) {
    emit('change', values);
    return;
  }
  const previous = props.record.version > committed.version ? props.record : committed;
  if (Object.entries(values).every(([key, value]) => previous.values[key] === value)) return;
  failedValues.value = values;
  const revision = dateRevision;
  let superseded = false;
  const saved = await actions.updateQueued(
    () => previous,
    values,
    props.metadata.modelRevision,
    (latest) => Object.keys(values).every((key) => latest.values[key] === previous.values[key]),
    undefined,
    {
      errorMode: 'throw',
      canDispatch: () => {
        superseded = dateRevision !== revision || dateIncomplete.value;
        return !superseded;
      },
    },
  );
  if (superseded) {
    failedValues.value = undefined;
    if (!disposed) pending = true;
    return;
  }
  if (!saved) throw new LocalizedError('inlineSaveFailed');
  committed = saved;
  failedValues.value = undefined;
}
function reportError(reason: unknown) {
  error.value =
    reason instanceof RangeError ? labels.t('invalidDate') : publicErrorDescription(reason);
}
async function retry() {
  if (saving.value || !failedValues.value || !writable.value || dateIncomplete.value) return;
  const values = failedValues.value;
  saving.value = true;
  error.value = '';
  try {
    await persist(values);
  } catch (reason) {
    reportError(reason);
  } finally {
    saving.value = false;
    if (pending) void flushChanges();
  }
}
function resizeRange(seconds: number) {
  try {
    const first = Temporal.PlainDate.from(date.value);
    if (allDay.value) {
      if (seconds % 86400 === 0) last.value = first.add({ days: seconds / 86400 - 1 }).toString();
      return;
    }
    const next = instant(first, time.value).add({ seconds }).toZonedDateTimeISO(zone);
    last.value = next.toPlainDate().toString();
    finish.value = next.toPlainTime().toString({ smallestUnit: 'second' });
  } catch {
    // The range validation still reports invalid local dates and times.
  }
}
async function changeDuration(input: string | boolean) {
  if (!writable.value || !durationField.value || dateIncomplete.value || typeof input !== 'string')
    return;
  const seconds = input.trim() ? Number(input) : null;
  error.value = '';
  failedValues.value = undefined;
  if (seconds !== null && (!Number.isSafeInteger(seconds) || seconds <= 0)) {
    durationDraft.value = input;
    error.value = labels.t('invalidValue');
    return;
  }
  durationDraft.value = undefined;
  if (date.value) {
    if (seconds !== null) resizeRange(seconds);
  } else {
    estimate.value = seconds;
    try {
      await persist({ [durationField.value.key]: seconds });
    } catch (reason) {
      reportError(reason);
    }
  }
}
async function save() {
  if (!writable.value || dateIncomplete.value) return;
  error.value = '';
  failedValues.value = undefined;
  try {
    if (!date.value) {
      estimate.value = null;
      const values: RecordValues = Object.fromEntries(
        [spec.startField, spec.endField, spec.durationField]
          .filter((key): key is string => Boolean(key))
          .map((key) => [key, null]),
      );
      if (spec.allDayField) values[spec.allDayField] = false;
      await persist(values);
      return;
    }
    if (!range.value) throw new RangeError();
    const { first, final, begin, stop } = range.value;
    const values = calendarCreateValues(
      props.metadata,
      spec,
      dateOnly ? first.toString() : begin.toString(),
      dateOnly ? final.add({ days: 1 }).toString() : stop.toString(),
      allDay.value,
      zone,
    );
    await persist(values);
  } catch (reason) {
    reportError(reason);
  }
}
</script>
<template>
  <form ref="root" class="grid gap-2" novalidate @submit.prevent>
    <FieldErrorTooltip :error="validationError" :error-id="errorId" :target="root" interactive>
      <template #actions>
        <UButton
          v-if="failedValues"
          type="button"
          color="neutral"
          variant="link"
          size="xs"
          class="p-0 text-white underline hover:text-white"
          :disabled="saving || !writable || dateIncomplete"
          data-retry-schedule
          @click="retry"
          >{{ labels.t('retry') }}</UButton
        >
      </template>
    </FieldErrorTooltip>
    <div
      v-if="startField && endField"
      class="schedule-inputs grid grid-cols-2 items-center gap-x-2 gap-y-1"
    >
      <span class="text-xs text-muted">{{
        labels.t(allDay ? 'scheduleStartDate' : 'scheduleDate')
      }}</span>
      <span class="text-xs text-muted">{{
        labels.t(allDay ? 'scheduleEndDate' : 'scheduleTime')
      }}</span>
      <DateEditor
        picker-on-field-only
        :field="startField"
        :input="date"
        all-day
        :disabled="!writable"
        :invalid="Boolean(error)"
        :described-by="error ? errorId : undefined"
        :label="labels.t('scheduleStartDate')"
        @change="changeDate(String($event).slice(0, 10))"
        @incomplete="startIncomplete = $event"
      />
      <DateEditor
        picker-on-field-only
        v-if="allDay"
        :field="endField"
        :input="endInput"
        all-day
        :disabled="!writable"
        :invalid="Boolean(error)"
        :described-by="error ? errorId : undefined"
        :label="labels.t('scheduleEndDate')"
        @change="last = String($event).slice(0, 10)"
        @incomplete="setEndIncomplete"
      />
      <div
        v-else
        class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1"
      >
        <UInputTime
          v-for="part in ['start', 'end'] as const"
          :key="part"
          @pointerdown="focusTemporalPadding"
          @focusin="
            (e: FocusEvent) => {
              activeTime = part;
              clockAnchor = e.currentTarget as HTMLElement;
            }
          "
          size="md"
          class="w-full min-w-0"
          :class="{ 'col-start-3 row-start-1': part === 'end' }"
          :ui="{ base: 'justify-center gap-0 px-1', segment: 'px-0' }"
          :range="false"
          :hour-cycle="24"
          granularity="minute"
          :locale="labels.locale.value"
          :aria-label="labels.t(part === 'start' ? 'startTimeField' : 'endTimeField')"
          :disabled="!writable"
          :aria-invalid="error ? true : undefined"
          :aria-describedby="error ? errorId : undefined"
          :model-value="parseTime(part === 'start' ? time : finish)"
          @update:model-value="
            (value) => {
              if (!value) return;
              const clock = value.toString().slice(0, 5);
              if (part === 'start') time = clock;
              else finish = clock;
            }
          "
        />
        <span aria-hidden="true" class="col-start-2 row-start-1 text-muted">–</span>
      </div>
      <DateEditor
        picker-on-field-only
        v-if="!allDay && last && (last !== date || endIncomplete)"
        class="col-start-2"
        :field="endField"
        :input="endInput"
        all-day
        :disabled="!writable"
        :invalid="Boolean(error)"
        :described-by="error ? errorId : undefined"
        :label="labels.t('scheduleEndDate')"
        @change="last = String($event).slice(0, 10)"
        @incomplete="setEndIncomplete"
      />
    </div>
    <UPopover
      :open="Boolean(activeTime)"
      :reference="clockAnchor"
      :content="{
        onInteractOutside: (e: CustomEvent<{ originalEvent: Event }>) =>
          keepTemporalAnchor(e, clockAnchor),
        onOpenAutoFocus: (e: Event) => e.preventDefault(),
        onCloseAutoFocus: (e: Event) => e.preventDefault(),
      }"
      @update:open="
        (value) => {
          if (!value) activeTime = undefined;
        }
      "
    >
      <template #content>
        <ClockPicker
          :hour="parseTime(activeTime === 'start' ? time : finish).hour"
          :minute="parseTime(activeTime === 'start' ? time : finish).minute"
          @change="
            (clock) => {
              if (activeTime === 'start') time = clock.toString().slice(0, 5);
              else finish = clock.toString().slice(0, 5);
            }
          "
        />
      </template>
    </UPopover>
    <UCheckbox
      v-if="spec.allDayField"
      v-model="allDay"
      :label="labels.t('allDayField')"
      :disabled="!writable || dateIncomplete"
      :aria-invalid="error ? true : undefined"
      :aria-describedby="error ? errorId : undefined"
    />
    <label v-if="durationField && !dateOnly" class="grid gap-1 text-xs text-muted">
      {{ labels.t('durationField') }}
      <DurationEditor
        :field="durationField"
        :label="labels.t('durationField')"
        :input="durationInput"
        :all-day="allDay"
        :disabled="!writable || dateIncomplete"
        :invalid="Boolean(error)"
        :described-by="error ? errorId : undefined"
        @change="changeDuration"
      />
    </label>
  </form>
</template>

<style scoped>
.schedule-inputs :deep([data-slot='base']) {
  height: 28px;
  min-height: 28px;
  padding-block: 0;
}
</style>
