<script setup lang="ts">
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { blocksCachedData } from '@core/http/errors';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { operationsPort } from '../ports';

const api = requireInjection(operationsPort);
const labels = useLabels();
const notices = useNotifications();
const cache = useQueryClient();
const queryKey = ['operations', 'job-diagnostics'] as const;
const report = useQuery({
  queryKey,
  queryFn: ({ signal }) => api.diagnostics(signal),
  enabled: false,
  retry: false,
});
const counts = ['queued', 'running', 'failed', 'expiredClaims', 'incompatibleJobs'] as const;
function number(value: number) {
  return new Intl.NumberFormat(labels.locale.value, { maximumFractionDigits: 0 }).format(value);
}
function date(value: string) {
  return new Intl.DateTimeFormat(labels.locale.value, {
    dateStyle: 'medium',
    timeStyle: 'medium',
    timeZone: effectiveZone(labels.timeZone.value),
  }).format(new Date(value));
}
async function refresh() {
  if (report.isFetching.value) return;
  try {
    await report.refetch({ throwOnError: true });
  } catch (error) {
    if (blocksCachedData(error)) await cache.resetQueries({ queryKey, exact: true });
    notices.error(error);
  }
}
</script>

<template>
  <section
    class="space-y-3 rounded-xl border border-default p-4"
    aria-labelledby="job-queue-heading"
  >
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 id="job-queue-heading" class="font-semibold">{{ labels.t('queue.title') }}</h2>
      <UButton
        icon="i-tabler-refresh"
        color="neutral"
        variant="outline"
        :loading="report.isFetching.value"
        :disabled="report.isFetching.value"
        @click="refresh"
        >{{ labels.t('refresh') }}</UButton
      >
    </div>
    <p class="text-sm text-muted">{{ labels.t('queue.help') }}</p>
    <template v-if="report.data.value">
      <p class="text-xs text-muted">
        {{ labels.t('queue.observedAt') }}
        <time :datetime="report.data.value.observedAt">{{
          date(report.data.value.observedAt)
        }}</time>
      </p>
      <dl class="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <div v-for="key in counts" :key="key">
          <dt class="text-sm text-muted">{{ labels.t(`queue.${key}`) }}</dt>
          <dd class="text-lg font-semibold tabular-nums">{{ number(report.data.value[key]) }}</dd>
        </div>
        <div>
          <dt class="text-sm text-muted">{{ labels.t('queue.oldestDueAge') }}</dt>
          <dd class="text-lg font-semibold tabular-nums">
            <template v-if="report.data.value.oldestDueAgeSeconds !== null">
              {{ number(report.data.value.oldestDueAgeSeconds) }} {{ labels.t('queue.seconds') }}
            </template>
            <template v-else>{{ labels.t('queue.noOverdue') }}</template>
          </dd>
        </div>
      </dl>
      <p v-if="report.data.value.oldestDueAt" class="text-xs text-muted">
        {{ labels.t('queue.oldestDueAt') }}
        <time :datetime="report.data.value.oldestDueAt">{{
          date(report.data.value.oldestDueAt)
        }}</time>
      </p>
      <div v-if="report.data.value.incompatibleJobs" class="space-y-2">
        <p class="text-sm text-muted">{{ labels.t('queue.incompatibleHelp') }}</p>
        <ul class="space-y-1 text-sm">
          <li
            v-for="item in report.data.value.incompatible"
            :key="`${item.handler}:${item.handlerVersion}`"
            class="flex justify-between gap-4"
          >
            <code class="break-all">{{ item.handler }}@{{ item.handlerVersion }}</code>
            <span class="tabular-nums">{{ number(item.jobs) }}</span>
          </li>
        </ul>
        <p v-if="report.data.value.incompatibleTruncated" class="text-xs text-muted">
          {{ labels.t('queue.truncated') }}
        </p>
      </div>
    </template>
    <p v-else class="text-sm text-muted">{{ labels.t('queue.loadHint') }}</p>
  </section>
</template>
