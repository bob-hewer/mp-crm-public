<script setup lang="ts">
import { executionStatusLabel, useUiText } from '@core/i18n/ui-text';
import { routeNames } from '@core/routing/routes';
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UBadge from '@nuxt/ui/components/Badge.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USlideover from '@nuxt/ui/components/Slideover.vue';
import { requireInjection } from '@core/runtime/injection';
import { operationsPort } from '../ports';
import type { JobRecord } from '../application/operations-api';
import JobDetails from './JobDetails.vue';
import JobEditor from './JobEditor.vue';
import JobDiagnostics from './JobDiagnostics.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import EmptyState from '@core/ui/EmptyState.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { jobFailureDescription } from '@core/ui/notification-diagnostics';
const uiText = useUiText();
const api = requireInjection(operationsPort);
const cache = useQueryClient();
const { t } = useLabels();
const notices = useNotifications();
const offset = ref(0);
const selected = ref<JobRecord>();
const createOpen = ref(false);
const cancelJob = ref<JobRecord>();
const busy = ref(false);
const jobs = useQuery({
  queryKey: computed(() => ['operations', 'jobs', offset.value]),
  queryFn: ({ signal }) => api.jobs(offset.value, signal),
  refetchInterval: 10000,
  refetchIntervalInBackground: false,
});
const current = computed(
  () => jobs.data.value?.items.find((item) => item.id === selected.value?.id) ?? selected.value,
);
async function invalidate() {
  await cache.invalidateQueries({ queryKey: ['operations'] });
}
async function cancel() {
  if (!cancelJob.value || busy.value) return;
  busy.value = true;
  try {
    await api.cancel(cancelJob.value.id, cancelJob.value.version);
    cancelJob.value = undefined;
    await invalidate();
    notices.success('jobCancelled');
  } catch (error) {
    notices.error(error);
    await invalidate();
  } finally {
    busy.value = false;
  }
}
async function retry(job: JobRecord) {
  if (busy.value) return;
  busy.value = true;
  try {
    await api.retry(job.id, job.version);
    notices.success('jobQueued');
  } catch (error) {
    notices.error(error);
  } finally {
    await invalidate();
    busy.value = false;
  }
}
</script>
<template>
  <div class="page">
    <PageHeader
      :title="t('jobs')"
      :breadcrumbs="[{ label: t('settings'), to: { name: routeNames.settings } }]"
      ><template #actions
        ><UButton icon="i-tabler-plus" @click="createOpen = true">{{
          t('newJob')
        }}</UButton></template
      ></PageHeader
    ><JobDiagnostics /><LoadingState v-if="jobs.isPending.value" /><ErrorState
      v-else-if="jobs.error.value"
      :error="jobs.error.value"
      @retry="jobs.refetch"
    /><template v-else
      ><div class="overflow-auto rounded-xl border border-default">
        <table class="w-full text-sm">
          <thead class="bg-elevated text-left text-muted">
            <tr>
              <th class="p-3">{{ t('handler') }}</th>
              <th class="p-3">{{ t('state') }}</th>
              <th class="p-3">{{ t('attempts') }}</th>
              <th class="p-3">{{ t('runAt') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="job in jobs.data.value?.items ?? []"
              :key="job.id"
              class="border-t border-default"
            >
              <td class="p-3">
                <button class="text-primary hover:underline" @click="selected = job">
                  {{ job.handler }}@{{ job.handlerVersion }}
                </button>
                <p class="mt-1 font-mono text-xs text-muted">{{ job.id }}</p>
              </td>
              <td class="p-3">
                <UBadge
                  :color="
                    job.status === 'failed'
                      ? 'error'
                      : job.status === 'succeeded'
                        ? 'success'
                        : 'neutral'
                  "
                  variant="soft"
                  >{{ executionStatusLabel(job.status) }}</UBadge
                >
                <p v-if="job.failureCode" class="mt-1 text-xs text-error">
                  {{ jobFailureDescription(job.failureCode) }}
                </p>
                <p v-if="job.progress" class="mt-1 text-xs text-muted" role="status">
                  {{ uiText('operationsProcessedHelp') }} {{ job.progress.processed }}
                  <template v-if="job.progress.total != null"> / {{ job.progress.total }}</template>
                </p>
              </td>
              <td class="p-3">{{ job.attempts }}/{{ job.maxAttempts }}</td>
              <td class="whitespace-nowrap p-3">{{ job.runAt }}</td>
              <td class="p-3">
                <UButton
                  v-if="['failed', 'cancelled'].includes(job.status)"
                  color="neutral"
                  variant="ghost"
                  :disabled="busy"
                  @click="retry(job)"
                  >{{ uiText('operationsContinue') }}</UButton
                >
                <UButton
                  v-if="['queued', 'running'].includes(job.status)"
                  color="neutral"
                  variant="ghost"
                  @click="cancelJob = job"
                  >{{ t('cancel') }}</UButton
                >
              </td>
            </tr>
          </tbody>
        </table>
        <EmptyState v-if="!jobs.data.value?.items.length" />
      </div>
      <PaginationBar
        :offset="offset"
        :limit="50"
        :has-more="(jobs.data.value?.items.length ?? 0) === 50"
        @change="offset = $event" /></template
    ><USlideover
      :open="Boolean(current)"
      :title="t('job')"
      @update:open="!$event && (selected = undefined)"
      ><template #body
        ><JobDetails v-if="current" :key="current.id" :job="current" /></template></USlideover
    ><UModal v-model:open="createOpen" :title="t('newJob')" :ui="{ content: 'sm:max-w-3xl' }"
      ><template #body
        ><JobEditor
          @saved="
            createOpen = false;
            invalidate();
          "
          @cancel="createOpen = false" /></template></UModal
    ><ConfirmDialog
      :open="Boolean(cancelJob)"
      :title="t('cancelJob')"
      :description="t('cancelJobHelp')"
      :busy="busy"
      @update:open="!$event && (cancelJob = undefined)"
      @confirm="cancel"
    />
  </div>
</template>
