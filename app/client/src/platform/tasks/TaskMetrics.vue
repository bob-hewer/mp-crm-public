<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { Temporal } from 'temporal-polyfill';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import AnalyticsChart from '@core/analytics/AnalyticsChart.vue';
import {
  planningMetrics,
  type PlanningMetric,
  type PlanningMetricRequest,
} from '@core/analytics/planning-metric';
import { metricFilterRoute } from '@core/filters/metric-filter-route';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import type { Filter } from '@core/records/contracts';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import ErrorState from '@core/ui/ErrorState.vue';
import { useObject } from '@core/records/use-record-queries';
import { useRecordPreferences } from '@core/preferences/use-record-preferences';
import { useWidgetPresets } from '@core/analytics/use-widget-preset';
const uiText = useUiText();

const props = defineProps<{ filters: Filter[] }>();
const emit = defineEmits<{ open: [] }>();
const api = requireInjection(recordsPort);
const router = useRouter();
const labels = useLabels();
const metric = ref<PlanningMetric>('overdue');
const preferences = useRecordPreferences('Task');
const metadata = useObject('Task');
const presets = useWidgetPresets(metadata.data, () => true);
const chosen = computed(() => preferences.values.value.metricPresets?.[metric.value]);
const currentPreset = computed(() => presets.data.value?.items.find((p) => p.id === chosen.value));
const presetOptions = computed(() => [
  { value: 'none', label: translateUi('analyticsNoPreset') },
  ...(chosen.value && !currentPreset.value
    ? [{ value: chosen.value, label: translateUi('tasksUnavailablePreset') }]
    : []),
  ...(presets.data.value?.items ?? []).map((p) => ({ value: p.id, label: p.name })),
]);
function choosePreset(id: string) {
  preferences.patch({
    metricPresets: {
      ...preferences.values.value.metricPresets,
      [metric.value]: id === 'none' ? null : id,
    },
  });
}
const monthOffset = ref(0);
const options = computed(() =>
  Object.entries(planningMetrics).map(([value, label]) => ({ value, label })),
);
const flow = computed(() => metric.value === 'arrived' || metric.value === 'completed');
const request = computed<PlanningMetricRequest>(() => {
  const base = {
    metric: metric.value,
    filters: [...props.filters, ...(currentPreset.value?.filters ?? [])],
  };
  if (!flow.value) return base;
  const timeZone = effectiveZone(labels.timeZone.value);
  const end = Temporal.Now.plainDateISO(timeZone)
    .with({ day: 1 })
    .add({ months: 1 + monthOffset.value });
  return {
    ...base,
    bucket: 'month',
    timeZone,
    startAt: end.subtract({ months: 6 }).toZonedDateTime(timeZone).toInstant().toString(),
    endAt: end.toZonedDateTime(timeZone).toInstant().toString(),
  };
});
const result = useQuery({
  queryKey: computed(() => ['records', 'Task', 'planning-metric', request.value]),
  queryFn: ({ signal }) => api.planningMetric(request.value, signal),
  enabled: computed(
    () =>
      preferences.ready.value &&
      (!chosen.value || Boolean(currentPreset.value && !presets.error.value)),
  ),
  refetchInterval: 60000,
});
const chart = computed(() =>
  (result.data.value?.items ?? []).map((item) => ({
    label: item.group
      ? Temporal.PlainDate.from(item.group).toLocaleString(labels.locale.value, {
          month: 'long',
          year: 'numeric',
        })
      : planningMetrics[metric.value],
    value: item.value,
    text: String(item.value),
  })),
);
async function drill(index: number) {
  const item = result.data.value?.items[index];
  if (!item) return;
  const title =
    planningMetrics[metric.value] + (item.group ? ' · ' + chart.value[index]!.label : '');
  emit('open');
  await router.push(metricFilterRoute('Task', title, item.filters));
}
</script>
<template>
  <section class="grid gap-3 p-3" :aria-label="uiText('tasksTaskMetrics')">
    <div class="flex items-center gap-2">
      <USelect v-model="metric" :items="options" :aria-label="uiText('tasksTaskMetric')" />
      <USelect
        v-if="presetOptions.length > 1"
        :model-value="chosen ?? 'none'"
        :items="presetOptions"
        :aria-label="uiText('tasksMetricSmartFilter')"
        @update:model-value="choosePreset"
      />
      <template v-if="flow">
        <UButton
          variant="ghost"
          icon="i-tabler-chevron-left"
          :aria-label="uiText('tasksPreviousSixMonths')"
          @click="monthOffset -= 6"
        />
        <UButton
          variant="ghost"
          icon="i-tabler-chevron-right"
          :aria-label="uiText('tasksNextSixMonths')"
          :disabled="monthOffset >= 0"
          @click="monthOffset += 6"
        />
      </template>
    </div>
    <ErrorState
      v-if="preferences.error.value"
      :error="preferences.error.value"
      @retry="preferences.retry()"
    />
    <ErrorState
      v-else-if="presets.error.value"
      :error="presets.error.value"
      @retry="presets.refetch()"
    />
    <p v-else-if="chosen && !currentPreset && presets.data.value" class="text-sm text-muted">
      {{ uiText('tasksSelectAnAvailableSmartFilter') }}
    </p>
    <ErrorState
      v-else-if="result.error.value"
      :error="result.error.value"
      @retry="result.refetch()"
    />
    <p
      v-else-if="!preferences.ready.value || (chosen && !currentPreset)"
      class="text-sm text-muted"
    >
      {{ uiText('loading') }}
    </p>
    <div v-else-if="flow && chart.length" class="flex h-52">
      <AnalyticsChart :items="chart" chart="column" legend="below" interactive @select="drill" />
    </div>
    <UButton v-else-if="chart[0]" class="justify-self-start" variant="link" @click="drill(0)"
      >{{ chart[0].label }} · {{ chart[0].value }}</UButton
    >
  </section>
</template>
