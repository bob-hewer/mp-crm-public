<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { parseTime } from '@internationalized/date';
import { Temporal } from 'temporal-polyfill';
import UInputTime from '@nuxt/ui/components/InputTime.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import ClockPicker from '@core/fields/views/ClockPicker.vue';
import { focusTemporalPadding, keepTemporalAnchor } from '@core/fields/views/temporal-field-focus';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useLabels } from '@core/i18n/use-labels';
import type { FieldDescriptor } from '@core/metadata/contracts';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';

const props = defineProps<{
  field: FieldDescriptor;
  label: string;
  value: unknown;
  disabled: boolean;
}>();
const emit = defineEmits<{ change: [value: string | null]; invalid: [value: boolean] }>();
const labels = useLabels();
const error = ref('');
const dateIncomplete = ref(false);
const validationError = computed(() =>
  dateIncomplete.value ? labels.t('invalidDate') : error.value,
);
watch(validationError, (value) => emit('invalid', Boolean(value)), { flush: 'sync' });
onBeforeUnmount(() => emit('invalid', false));
const rejected = ref<{ day: string; clock: string }>();
const zone = computed(() => effectiveZone(labels.timeZone.value));
const dateOnly = computed(() => props.field.resultType === 'date');
const day = computed(
  () =>
    rejected.value?.day ??
    (typeof props.value === 'string' && props.value
      ? dateOnly.value
        ? props.value
        : Temporal.Instant.from(props.value).toZonedDateTimeISO(zone.value).toPlainDate().toString()
      : ''),
);
const clock = computed(() =>
  rejected.value
    ? parseTime(rejected.value.clock)
    : day.value && !dateOnly.value && typeof props.value === 'string'
      ? parseTime(
          Temporal.Instant.from(props.value)
            .toZonedDateTimeISO(zone.value)
            .toPlainTime()
            .toString({ smallestUnit: 'minute' }),
        )
      : undefined,
);
const clockAnchor = ref<HTMLElement>();
const clockOpen = ref(false);

function set(dayValue: string, timeValue = clock.value?.toString() ?? '00:00') {
  if (dateIncomplete.value) return;
  error.value = '';
  try {
    const date = dayValue ? Temporal.PlainDate.from(dayValue) : undefined;
    if (!date || dateOnly.value) emit('change', date?.toString() ?? null);
    else {
      const local = date.toPlainDateTime(timeValue);
      emit(
        'change',
        local.toZonedDateTime(zone.value, { disambiguation: 'reject' }).toInstant().toString(),
      );
    }
    rejected.value = undefined;
  } catch {
    rejected.value = { day: dayValue, clock: timeValue };
    error.value = labels.t('invalidDate');
  }
}
</script>

<template>
  <div class="task-deadline-editor grid gap-1">
    <span class="text-xs text-muted">{{ label }}</span>
    <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="validationError">
      <div class="flex items-center gap-2">
        <DateEditor
          class="flex-1"
          picker-on-field-only
          all-day
          :field="field"
          :label="label"
          :input="day"
          :disabled="disabled"
          :invalid="invalid"
          :described-by="describedBy"
          @change="set(String($event).slice(0, 10))"
          @incomplete="dateIncomplete = $event"
        />
        <UInputTime
          v-if="!dateOnly"
          class="w-24"
          :aria-label="label + ' · ' + labels.t('scheduleTime')"
          :disabled="disabled || !day || dateIncomplete"
          :aria-invalid="invalid || undefined"
          :aria-describedby="describedBy"
          :range="false"
          :hour-cycle="24"
          granularity="minute"
          :locale="labels.locale.value"
          :model-value="clock"
          @pointerdown="focusTemporalPadding"
          @focusin="
            clockAnchor = $event.currentTarget as HTMLElement;
            clockOpen = true;
          "
          @update:model-value="(value) => value && set(day, value.toString())"
        />
        <UPopover
          v-model:open="clockOpen"
          :reference="clockAnchor"
          :content="{
            onOpenAutoFocus: (e: Event) => e.preventDefault(),
            onCloseAutoFocus: (e: Event) => e.preventDefault(),
            onInteractOutside: (e: CustomEvent<{ originalEvent: Event }>) =>
              keepTemporalAnchor(e, clockAnchor),
          }"
        >
          <template #content
            ><ClockPicker
              :hour="clock?.hour ?? 0"
              :minute="clock?.minute ?? 0"
              @change="set(day, $event.toString())"
          /></template>
        </UPopover>
      </div>
    </FieldErrorTooltip>
  </div>
</template>

<style scoped>
.task-deadline-editor :deep([data-slot='base']:has(> [data-slot='segment'])) {
  height: 28px;
  min-height: 28px;
  padding-block: 0;
}
</style>
