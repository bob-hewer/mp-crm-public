<script setup lang="ts">
import { executionStatusLabel, useUiText } from '@core/i18n/ui-text';
import { computed, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UBadge from '@nuxt/ui/components/Badge.vue';
import type { JobRecord } from '../application/operations-api';
import { operationsPort } from '../ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import JsonDetails from '@core/ui/JsonDetails.vue';
import { jobFailureDescription } from '@core/ui/notification-diagnostics';
const uiText = useUiText();
const props = defineProps<{
  job: JobRecord;
}>();
const { t } = useLabels();
const api = requireInjection(operationsPort);
const running = computed(() => ['queued', 'running'].includes(props.job.status));
const attempts = useQuery({
  queryKey: computed(() => ['operations', 'attempts', props.job.id]),
  queryFn: ({ signal }) => api.attempts(props.job.id, signal),
  refetchInterval: computed(() => (running.value ? 5000 : false)),
  refetchIntervalInBackground: false,
});
watch(running, (value, previous) => {
  if (previous && !value) void attempts.refetch();
});
</script>
<template>
  <section class="space-y-4">
    <div class="flex justify-between gap-3">
      <UBadge color="neutral" variant="soft">{{ executionStatusLabel(job.status) }}</UBadge>
    </div>
    <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
      <dt>ID</dt>
      <dd class="break-all font-mono">{{ job.id }}</dd>
      <dt>{{ t('handler') }}</dt>
      <dd>{{ job.handler }}@{{ job.handlerVersion }}</dd>
      <dt>{{ t('version') }}</dt>
      <dd>{{ job.version }}</dd>
      <template v-if="job.progress">
        <dt>{{ uiText('operationsProcessed') }}</dt>
        <dd>
          {{ job.progress.processed }}
          <template v-if="job.progress.total != null"> / {{ job.progress.total }}</template>
        </dd>
      </template>
      <dt>{{ t('attempts') }}</dt>
      <dd>{{ job.attempts }} / {{ job.maxAttempts }}</dd>
      <dt>{{ t('runAt') }}</dt>
      <dd>{{ job.runAt }}</dd>
      <dt>{{ t('executor') }}</dt>
      <dd class="break-all">{{ job.effectiveUserId }}</dd>
      <dt>{{ t('correlation') }}</dt>
      <dd class="break-all">{{ job.correlationId }}</dd>
    </dl>
    <LoadingState v-if="attempts.isPending.value" />
    <ErrorState
      v-else-if="attempts.error.value"
      :error="attempts.error.value"
      @retry="attempts.refetch"
    />
    <div v-else class="space-y-3">
      <h3 class="font-semibold">{{ t('attempts') }}</h3>
      <article
        v-for="attempt in attempts.data.value?.items ?? []"
        :key="attempt.epoch"
        class="rounded-lg bg-elevated p-3 text-sm"
      >
        <p class="font-medium">
          {{ uiText('operationsAttempt') }} {{ attempt.epoch }} ·
          {{ executionStatusLabel(attempt.outcome) }}
        </p>
        <p
          v-if="attempt.failureCode || attempt.failureMessage"
          role="alert"
          class="mt-2 text-error"
        >
          {{ jobFailureDescription(attempt.failureCode) }}
        </p>
        <JsonDetails :summary="uiText('uiTechnicalDetails')" :value="attempt" class="text-muted" />
      </article>
      <p v-if="!attempts.data.value?.items.length" class="text-sm text-muted">{{ t('empty') }}</p>
    </div>
  </section>
</template>
