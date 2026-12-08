<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { resourcePlanningPort, type ReservationInput } from './resource-planning';
import ReservationEditor from './ReservationEditor.vue';
const uiText = useUiText();
const props = defineProps<{
  record: RecordEnvelope;
  apply: (input: ReservationInput) => Promise<boolean>;
}>();
const emit = defineEmits<{ close: []; saved: [] }>();
const api = requireInjection(resourcePlanningPort);
const records = requireInjection(recordsPort);
const detail = useQuery({
  queryKey: computed(() => [
    'planning',
    'board-booking-task',
    props.record.id,
    props.record.version,
  ]),
  queryFn: ({ signal }) => records.get('Task', props.record.id, signal),
});
const catalog = useQuery({
  queryKey: ['planning', 'catalog'],
  queryFn: ({ signal }) => api.catalog(signal),
});
const window = computed(() => {
  const start = detail.data.value?.values.startAt;
  const end = detail.data.value?.values.scheduledEndAt;
  if (typeof start !== 'string' && typeof end !== 'string') return;
  const startAt =
    typeof start === 'string' ? start : new Date(Date.parse(String(end)) - 3600000).toISOString();
  const endAt =
    typeof end === 'string' && Date.parse(end) > Date.parse(startAt)
      ? end
      : new Date(Date.parse(startAt) + 3600000).toISOString();
  return { startAt, endAt };
});
</script>
<template>
  <ErrorState
    v-if="catalog.error.value || detail.error.value"
    :error="catalog.error.value ?? detail.error.value"
    @retry="
      catalog.refetch();
      detail.refetch();
    "
  />
  <ReservationEditor
    v-else-if="catalog.data.value && window"
    :catalog="catalog.data.value"
    :target-ids="[]"
    v-bind="window"
    :task="{ id: record.id, name: String(record.values.name ?? ''), version: record.version }"
    :apply-transfer="apply"
    @close="emit('close')"
    @saved="emit('saved')"
  />
  <UButton
    color="neutral"
    variant="link"
    size="sm"
    :ui="{ base: 'p-0 focus-visible:outline-1' }"
    v-else-if="detail.data.value && !window"
    type="button"
    @click="emit('close')"
  >
    {{ uiText('resourcesScheduledDatesUnavailableClose') }}
  </UButton>
  <LoadingState v-else />
</template>
