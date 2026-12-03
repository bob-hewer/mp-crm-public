<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { ref, watch } from 'vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import type { TaskDistribution } from '@core/records/use-task-boards';
import type { RecordValues } from '@core/records/contracts';
import { bookingInstant, bookingLocalTime } from './booking-time';
const uiText = useUiText();
const props = defineProps<{
  conflict: { intent: TaskDistribution; reason?: unknown };
  busy: boolean;
}>();
const emit = defineEmits<{ close: []; retry: [RecordValues] }>();
const zone = effectiveZone(useLabels().timeZone.value);
const values = props.conflict.intent.source.record.values;
const local = (value: unknown) => (typeof value === 'string' ? bookingLocalTime(value, zone) : '');
const start = ref(local(values.startAt)),
  end = ref(local(values.scheduledEndAt));
const choosing = ref(false);
const rejected = ref(false);
watch(
  () => props.conflict,
  () => {
    rejected.value = true;
  },
);
function submit() {
  if (start.value && end.value > start.value)
    emit('retry', {
      startAt: bookingInstant(start.value, zone),
      scheduledEndAt: bookingInstant(end.value, zone),
      allDay: false,
    });
}
</script>
<template>
  <UModal
    open
    :title="uiText('resourcesCouldNotBookTheBoardResource')"
    @update:open="
      (v) => {
        if (!v) emit('close');
      }
    "
  >
    <template #body
      ><div class="grid gap-3">
        <p role="status">
          {{ rejected ? uiText('resourcesThatIntervalIsAlsoUnavailable') : ''
          }}{{
            conflict.reason === 'workingHours'
              ? uiText('resourcesTheIntervalFallsOutsideTheResourceS')
              : uiText('resourcesTheResourceIsBookedAtTheSelected')
          }}
        </p>
        <template v-if="choosing"
          ><label
            >{{ uiText('scheduleStart') }}<UInput v-model="start" type="datetime-local" /></label
          ><label>{{ uiText('scheduleEnd') }}<UInput v-model="end" type="datetime-local" /></label
        ></template></div
    ></template>
    <template #footer
      ><div class="flex flex-wrap gap-2">
        <UButton v-if="!choosing" @click="choosing = true">{{
          uiText('resourcesChooseAnotherTime')
        }}</UButton
        ><UButton v-else :disabled="!start || end <= start || busy" @click="submit">{{
          uiText('resourcesReschedule')
        }}</UButton>
        <UButton
          variant="outline"
          :disabled="busy"
          @click="emit('retry', { startAt: null, scheduledEndAt: null, allDay: false })"
          >{{ uiText('resourcesClearSchedule') }}</UButton
        >
      </div></template
    >
  </UModal>
</template>
