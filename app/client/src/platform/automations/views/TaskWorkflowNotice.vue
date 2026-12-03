<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { useSession } from '@core/auth/use-session';
import { ApiError, blocksCachedData } from '@core/http/errors';
import { invalidateRecords } from '@core/query/invalidation';
import type { RecordEnvelope } from '@core/records/contracts';
import { workflowTaskState } from '@core/records/workflow-task-state';
import { recordOpenRoute, routeNames } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import AppIcon from '@core/ui/AppIcon.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { humanTasksPort } from '../ports';
import HumanTaskDialog from './HumanTaskDialog.vue';
const uiText = useUiText();

const props = defineProps<{ record: RecordEnvelope }>();
const api = requireInjection(humanTasksPort);
const session = useSession();
const cache = useQueryClient();
const state = computed(() => workflowTaskState(props.record));
const pending = computed(() => state.value === 'form' || state.value === 'approval');
const queryKey = computed(() => ['workflow-task', session.user.value?.id, props.record.id]);
const query = useQuery({
  queryKey,
  queryFn: ({ signal }) => api.details(props.record.id, signal),
  enabled: computed(() => pending.value && !!session.user.value),
  retry: false,
});
const details = computed(() =>
  blocksCachedData(query.error.value) ? undefined : query.data.value,
);
const unavailable = computed(
  () => query.error.value instanceof ApiError && [403, 404].includes(query.error.value.status),
);
const open = ref(false);
async function openRequest() {
  const taskId = props.record.id;
  const latest = await query.refetch();
  if (props.record.id === taskId && latest.isSuccess && latest.data?.task.status === 'pending') {
    open.value = true;
  }
}
const dialog = ref<{ requestLeave?: () => Promise<boolean> }>();
const title = computed(() => {
  switch (state.value) {
    case 'approval':
      return translateUi('automationsApprovalRequired');
    case 'form':
      return translateUi('automationsUserInputRequired');
    case 'completed':
      return translateUi('automationsWorkflowActionCompleted');
    case 'cancelled':
      return translateUi('automationsWorkflowActionCanceled');
    default:
      return undefined;
  }
});
async function completed() {
  open.value = false;
  await invalidateRecords(cache, { Task: [props.record.id] });
}
defineExpose({ requestLeave: () => dialog.value?.requestLeave?.() ?? Promise.resolve(true) });
</script>

<template>
  <div v-if="title" class="mx-3 mb-2 flex items-start gap-2 rounded-md border border-border p-3">
    <AppIcon name="bolt" :size="18" class="mt-0.5 shrink-0 text-muted" />
    <div class="min-w-0 flex-1 space-y-1">
      <p class="text-sm font-semibold">{{ title }}</p>
      <template v-if="pending && details?.task.status === 'pending'">
        <p class="text-sm text-muted">
          <RouterLink
            v-if="session.administrativeAccess('automations')"
            :to="{ name: routeNames.workflowEditor, params: { workflowId: details.workflow.id } }"
            class="hover:underline"
            >{{ details.workflow.name }}</RouterLink
          >
          <span v-else>{{ details.workflow.name }}</span>
        </p>
        <p
          v-if="details.task.spec.description"
          class="line-clamp-3 whitespace-pre-wrap text-sm text-muted"
        >
          {{ details.task.spec.description }}
        </p>
        <ul v-if="details.sources.length" class="max-h-24 overflow-y-auto text-sm">
          <li v-for="source in details.sources" :key="source.id">
            <RouterLink
              :to="recordOpenRoute(source.objectKey, source.id)"
              class="text-primary hover:underline"
              >{{ source.label }}</RouterLink
            >
          </li>
        </ul>
        <UButton size="sm" variant="soft" :loading="query.isFetching.value" @click="openRequest">
          {{
            state === 'approval'
              ? uiText('automationsReviewApprovalRequest')
              : uiText('humanOpenForm')
          }}
        </UButton>
        <HumanTaskDialog
          v-if="open"
          ref="dialog"
          v-model:open="open"
          :task="details.task"
          @completed="completed"
        />
      </template>
      <ErrorState
        v-else-if="pending && query.error.value && !unavailable"
        :error="query.error.value"
        @retry="query.refetch()"
      />
    </div>
  </div>
</template>
