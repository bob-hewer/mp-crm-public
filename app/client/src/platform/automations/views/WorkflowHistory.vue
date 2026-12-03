<script setup lang="ts">
import { executionStatusLabel, useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import USlideover from '@nuxt/ui/components/Slideover.vue';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { jobFailureDescription } from '@core/ui/notification-diagnostics';
import ErrorState from '@core/ui/ErrorState.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import JsonDetails from '@core/ui/JsonDetails.vue';
import { workflowsPort } from '../ports';
import { nodeLabels, type NodeKind } from '../application/graph';
import type { WorkflowRun } from '../application/workflows-api';
const uiText = useUiText();
const props = defineProps<{ workflowId: string }>();
const api = requireInjection(workflowsPort);
const notices = useNotifications();
const cache = useQueryClient();
const offset = ref(0),
  stepOffset = ref(0);
const selected = ref<WorkflowRun>();
const busy = ref(false);
function stepLabel(kind: string) {
  return Object.hasOwn(nodeLabels, kind)
    ? nodeLabels[kind as NodeKind]
    : uiText('automationsUnknownStep');
}
const runs = useQuery({
  queryKey: computed(() => ['workflow-runs', props.workflowId, offset.value]),
  queryFn: ({ signal }) => api.runs(props.workflowId, offset.value, signal),
  refetchInterval: 5000,
  refetchIntervalInBackground: false,
});
const history = useQuery({
  queryKey: computed(() => ['workflow-history', selected.value?.id, stepOffset.value]),
  queryFn: ({ signal }) => api.history(selected.value!.id, stepOffset.value, signal),
  enabled: computed(() => !!selected.value),
  refetchInterval: (query) =>
    query.state.data && ['succeeded', 'failed', 'cancelled'].includes(query.state.data.status)
      ? false
      : 5000,
  refetchIntervalInBackground: false,
});
async function control(action: 'retry' | 'cancel') {
  const run = history.data.value;
  if (!run || busy.value) return;
  busy.value = true;
  try {
    await api.control(run, action);
    await cache.invalidateQueries({ queryKey: ['workflow-runs'] });
    await history.refetch();
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="mt-8">
    <h2 class="mb-3 text-lg font-semibold">{{ uiText('automationsRunHistory') }}</h2>
    <ErrorState v-if="runs.error.value" :error="runs.error.value" @retry="runs.refetch" />
    <div v-else class="overflow-auto rounded-xl border border-default">
      <table class="w-full text-left text-sm">
        <thead class="bg-elevated text-muted">
          <tr>
            <th class="p-3">{{ uiText('scheduleStart') }}</th>
            <th class="p-3">{{ uiText('automationsStatus') }}</th>
            <th class="p-3">{{ uiText('automationsTransitions') }}</th>
            <th class="p-3">{{ uiText('automationsWorkflowVersion') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="run in runs.data.value?.items ?? []"
            :key="run.id"
            class="border-t border-default"
          >
            <td class="p-3">
              <UButton
                variant="link"
                size="sm"
                class="p-0"
                @click="
                  selected = run;
                  stepOffset = 0;
                "
              >
                {{ new Date(run.createdAt).toLocaleString() }}
              </UButton>
            </td>
            <td class="p-3">{{ executionStatusLabel(run.status) }}</td>
            <td class="p-3">{{ run.transitions }}</td>
            <td class="p-3 font-mono text-xs">{{ run.versionId.slice(0, 8) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="!runs.data.value?.items.length" class="p-5 text-sm text-muted">
        {{ uiText('automationsNoRunsYet') }}
      </p>
    </div>
    <PaginationBar
      :offset="offset"
      :limit="50"
      :has-more="runs.data.value?.items.length === 50"
      @change="offset = $event"
    />
    <USlideover
      :open="!!selected"
      :title="uiText('automationsRunDetails')"
      @update:open="!$event && (selected = undefined)"
      ><template #body>
        <ErrorState
          v-if="history.error.value"
          :error="history.error.value"
          @retry="history.refetch"
        />
        <template v-else-if="history.data.value">
          <p class="break-all font-mono text-xs text-muted">{{ selected?.id }}</p>
          <div class="my-4 flex items-center gap-2">
            <span class="mr-auto font-medium">{{
              executionStatusLabel(history.data.value.status)
            }}</span
            ><UButton
              v-if="history.data.value.status === 'failed'"
              :loading="busy"
              @click="control('retry')"
              >{{ uiText('automationsRetryStep') }}</UButton
            ><UButton
              v-if="['queued', 'running', 'failed', 'waiting'].includes(history.data.value.status)"
              color="error"
              variant="outline"
              :disabled="busy"
              @click="control('cancel')"
              >{{ uiText('automationsStop') }}</UButton
            >
          </div>
          <div
            v-for="step in history.data.value.steps"
            :key="`${step.id}-${step.epoch}`"
            class="mb-3 rounded-lg border border-default p-3"
          >
            <div class="flex justify-between text-sm">
              <b>{{ stepLabel(step.kind) }}</b
              ><span
                >{{
                  executionStatusLabel(
                    history.data.value.status === 'waiting' &&
                      history.data.value.jobId === step.jobId
                      ? 'waiting'
                      : step.status,
                  )
                }}
                · {{ step.epoch ?? '—' }}</span
              >
            </div>
            <p class="mt-1 break-all font-mono text-xs text-muted">{{ step.nodeId }}</p>
            <p
              v-if="step.failureCode || step.failureMessage"
              role="alert"
              class="mt-2 whitespace-pre-wrap text-sm text-error"
            >
              {{ jobFailureDescription(step.failureCode) }}
            </p>
            <JsonDetails
              :summary="uiText('automationsInputConfigurationAndResult')"
              :value="{
                config: step.config,
                iteration: step.iteration,
                output: step.output,
                ...(step.failureCode || step.failureMessage
                  ? { failureCode: step.failureCode, failureMessage: step.failureMessage }
                  : {}),
              }"
            />
          </div>
          <PaginationBar
            :offset="stepOffset"
            :limit="50"
            :has-more="history.data.value.hasMoreSteps"
            @change="stepOffset = $event"
          />
        </template> </template
    ></USlideover>
  </section>
</template>
