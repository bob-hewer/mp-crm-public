<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { computed, ref } from 'vue';
import { Temporal } from 'temporal-polyfill';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { resourcePlanningPort } from './resource-planning';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();

const props = defineProps<{ id: string }>();
const api = requireInjection(resourcePlanningPort);
const labels = useLabels();
const catalog = useQuery({
  queryKey: ['planning', 'catalog'],
  queryFn: ({ signal }) => api.catalog(signal),
});
const target = computed(() => catalog.data.value?.targets.find((t) => t.id === props.id));
const offset = ref(0);
const week = computed(() => {
  const date = Temporal.Now.plainDateISO(target.value?.timeZone || 'UTC');
  return date.add({ days: 1 - date.dayOfWeek + offset.value * 7 });
});
const days = computed(() =>
  Array.from({ length: 8 }, (_, i) =>
    week.value
      .add({ days: i })
      .toZonedDateTime(target.value?.timeZone || 'UTC')
      .toInstant(),
  ),
);
const slots = useQuery({
  queryKey: computed(() => ['planning', 'load', props.id, days.value[0]!.toString()]),
  enabled: computed(() => !!target.value),
  queryFn: ({ signal }) =>
    api.calendar(days.value[0]!.toString(), days.value[7]!.toString(), [props.id], signal),
});
const bars = computed(() =>
  days.value.slice(0, 7).map((day, i) => {
    const start = day.epochMilliseconds,
      end = days.value[i + 1]!.epochMilliseconds;
    const minutes = (slots.data.value?.slots ?? []).reduce(
      (total, s) =>
        total +
        (Math.max(0, Math.min(Date.parse(s.endAt), end) - Math.max(Date.parse(s.startAt), start)) *
          s.quantity) /
          60000,
      0,
    );
    return {
      label: week.value
        .add({ days: i })
        .toLocaleString(labels.locale.value, { weekday: 'short', day: 'numeric', month: 'short' }),
      hours: Math.round(minutes / 6) / 10,
      fraction: (minutes * 60000) / ((end - start) * (target.value?.capacity ?? 1)),
    };
  }),
);
</script>
<template>
  <details v-if="target" open class="border-t border-default">
    <RecordSectionSummary>{{ uiText('resourcesResourceUtilization') }}</RecordSectionSummary>
    <div class="flex items-center justify-end gap-2">
      <UButton
        variant="ghost"
        icon="i-tabler-chevron-left"
        :aria-label="uiText('resourcesPreviousWeek')"
        @click="offset--"
      />
      <UButton
        variant="ghost"
        icon="i-tabler-chevron-right"
        :aria-label="uiText('resourcesNextWeek')"
        @click="offset++"
      />
    </div>
    <ErrorState v-if="slots.error.value" :error="slots.error.value" @retry="slots.refetch()" />
    <div v-else-if="slots.data.value" class="grid gap-1">
      <div
        v-for="b in bars"
        :key="b.label"
        class="grid grid-cols-[6rem_1fr_4rem] items-center gap-2 text-xs"
      >
        <span>{{ b.label }}</span>
        <div class="h-2 rounded bg-elevated">
          <div
            class="h-full rounded bg-primary"
            :style="{ width: Math.min(b.fraction * 100, 100) + '%' }"
          />
        </div>
        <span>{{ b.hours }} {{ uiText('resourcesH') }}</span>
      </div>
    </div>
  </details>
</template>
