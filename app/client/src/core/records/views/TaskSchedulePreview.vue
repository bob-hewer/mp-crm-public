<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { bookingInstant } from '@core/resources/booking-time';
import UFormField from '@nuxt/ui/components/FormField.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
import { Temporal } from 'temporal-polyfill';
import { taskSchedulesPort } from '../task-schedules';
const uiText = useUiText();

const prompt = requireInjection(taskSchedulesPort).prompt;
const labels = useLabels();
const conflict = computed(() => prompt.value?.preview.conflicts[0]);
const affected = computed(() =>
  prompt.value?.preview.changes.find(
    (row) => row.id === (conflict.value?.taskId ?? conflict.value?.id),
  ),
);
const conflictTitle = computed(() =>
  conflict.value?.reason === 'milestoneRequired'
    ? translateUi('recordsTheTaskNowHasZeroDuration')
    : conflict.value?.reason === 'bookingOverlap'
      ? translateUi('recordsBookingOverlap')
      : conflict.value?.reason === 'parentDeadline'
        ? translateUi('recordsTheParentTaskDeadlineWillChange')
        : translateUi('recordsTheScheduleExtendsBeyondTheDeadline'),
);
const choices = {
  get shortenPredecessor() {
    return translateUi('recordsShortenPredecessorTask');
  },
  get moveBooking() {
    return translateUi('recordsMoveBooking');
  },
  get extendDeadline() {
    return translateUi('recordsAcceptNewDeadline');
  },
  get move() {
    return translateUi('recordsShiftInterval');
  },
  get shorten() {
    return translateUi('recordsShortenDuration');
  },
  get milestone() {
    return translateUi('recordsConvertToMilestone');
  },
};
const manual = ref(''),
  invalid = ref(false);
const incomplete = ref(false);
const bookingField = configuredFieldDescriptor('bookingTime', { type: 'datetime', required: true });
watch(conflict, () => {
  manual.value = '';
  invalid.value = false;
  incomplete.value = false;
});
function custom() {
  if (incomplete.value) return;
  try {
    prompt.value?.resolve({
      action: 'moveBooking',
      startAt: bookingInstant(manual.value, effectiveZone(labels.timeZone.value)),
    });
  } catch {
    invalid.value = true;
  }
}
const format = computed(
  () =>
    new Intl.DateTimeFormat(labels.locale.value, {
      dateStyle: 'short',
      timeStyle: 'short',
      timeZone: effectiveZone(labels.timeZone.value),
    }),
);
function date(value?: string | null) {
  return value ? format.value.format(new Date(value)) : '—';
}
function shift(before?: string | null, after?: string | null) {
  if (!before || !after) return '';
  const zone = effectiveZone(labels.timeZone.value);
  const day = (value: string) =>
    Temporal.Instant.from(value).toZonedDateTimeISO(zone).toPlainDate();
  const days = day(before).until(day(after)).days;
  return days > 0 ? ' (+' + days + translateUi('recordsDays') : '';
}
const reasons: Record<string, string> = {
  get direct() {
    return translateUi('recordsNewDates');
  },
  get childBounds() {
    return translateUi('recordsExtendParentDeadline');
  },
  get groupShift() {
    return translateUi('recordsShiftGroup');
  },
  get parentBounds() {
    return translateUi('recordsNewParentDates');
  },
  get deadlineLimit() {
    return translateUi('recordsDeadlineConstraint');
  },
  get ancestorDeadline() {
    return translateUi('recordsParentDeadline');
  },
  get deadlineChoice() {
    return translateUi('recordsIntervalChange');
  },
  get predecessor() {
    return translateUi('recordsOverlapWithPredecessor');
  },
  get milestoneRequired() {
    return translateUi('recordsConvertToMilestoneLabel');
  },
};
</script>
<template>
  <UModal
    :open="!!prompt"
    :title="conflict ? conflictTitle : uiText('recordsChangesToTaskDates')"
    @update:open="!$event && prompt?.resolve()"
  >
    <template #body>
      <div v-if="conflict" class="grid gap-2">
        <strong>{{ conflict.label || affected?.label }}</strong>
        <UButton
          v-for="option in conflict.choices"
          :key="option.key + (option.after.startAt ?? '')"
          variant="outline"
          @click="
            option.key === 'moveBooking' && option.after.startAt
              ? prompt?.resolve({ action: 'moveBooking', startAt: option.after.startAt })
              : prompt?.resolve(option.key)
          "
        >
          {{ choices[option.key] }}
          <span v-if="option.key === 'extendDeadline'"
            >{{ date(affected?.before.dueAt) }} → {{ date(option.after.dueAt)
            }}{{ shift(affected?.before.dueAt, option.after.dueAt) }}</span
          >
          <span v-else-if="option.after.startAt || option.after.scheduledEndAt"
            >· {{ date(option.after.startAt) }} — {{ date(option.after.scheduledEndAt) }}</span
          >
        </UButton>
        <div v-if="conflict.choices.some((c) => c.key === 'moveBooking')" class="grid gap-1">
          <UFormField
            size="sm"
            :label="uiText('recordsAnotherTime')"
            :error="invalid ? uiText('recordsSpecifyAnUnambiguousLocalTime') : undefined"
          >
            <DateEditor
              :field="bookingField"
              :input="manual"
              size="sm"
              @change="
                manual = String($event);
                invalid = false;
              "
              @incomplete="incomplete = $event"
            />
          </UFormField>
          <UButton :disabled="!manual || incomplete" size="sm" @click="custom">{{
            uiText('recordsCheckTime')
          }}</UButton>
        </div>
      </div>
      <ul v-else class="grid max-h-80 gap-3 overflow-auto">
        <li v-for="row in prompt?.preview.changes" :key="row.id" class="grid gap-1">
          <strong>{{ row.label || row.id }}</strong>
          <span class="text-muted">{{ reasons[row.reason] || row.reason }}</span>
          <span v-if="row.after.typeId && row.before.typeId !== row.after.typeId">{{
            uiText('recordsConvertToMilestone')
          }}</span>
          <span v-if="row.before.startAt !== row.after.startAt"
            >{{ uiText('recordsStart') }} {{ date(row.before.startAt) }} →
            {{ date(row.after.startAt) }}</span
          >
          <span v-if="row.before.scheduledEndAt !== row.after.scheduledEndAt"
            >{{ uiText('recordsEnd') }} {{ date(row.before.scheduledEndAt) }} →
            {{ date(row.after.scheduledEndAt) }}</span
          >
          <span v-if="row.before.dueAt !== row.after.dueAt"
            >{{ uiText('recordsDeadline') }} {{ date(row.before.dueAt) }} →
            {{ date(row.after.dueAt) }}</span
          >
        </li>
      </ul>
    </template>
    <template #footer>
      <UButton color="neutral" variant="ghost" @click="prompt?.resolve()">{{
        uiText('cancel')
      }}</UButton>
      <UButton v-if="!conflict" @click="prompt?.resolve('apply')">{{ uiText('apply') }}</UButton>
    </template>
  </UModal>
</template>
