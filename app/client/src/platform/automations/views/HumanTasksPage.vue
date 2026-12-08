<script setup lang="ts">
import UCard from '@nuxt/ui/components/Card.vue';
import { computed, ref } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
import { humanTasksPort } from '../ports';
import type { HumanTask } from '../application/human-tasks-api';
import { humanText } from '../application/human-field';
import HumanTaskDialog from './HumanTaskDialog.vue';
const api = requireInjection(humanTasksPort);
const cache = useQueryClient();
const { t } = useLabels();
const offset = ref(0);
const selected = ref<HumanTask>();
const dialog = ref<InstanceType<typeof HumanTaskDialog>>();
async function select(task: HumanTask) {
  if (selected.value?.id === task.id) return;
  if (dialog.value && !(await dialog.value.requestLeave())) return;
  selected.value = task;
}
const tasks = useQuery({
  queryKey: computed(() => ['workflow-tasks', offset.value]),
  queryFn: ({ signal }) => api.pending(offset.value, signal),
  refetchInterval: 15000,
  refetchIntervalInBackground: false,
});
async function completed() {
  await cache.invalidateQueries({ queryKey: ['workflow-tasks'] });
}
</script>
<template>
  <div class="page">
    <PageHeader :title="t('workflowTasks')"></PageHeader>
    <LoadingState v-if="tasks.isPending.value" />
    <ErrorState v-else-if="tasks.error.value" :error="tasks.error.value" @retry="tasks.refetch" />
    <template v-else>
      <div class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        <UCard
          v-for="task in tasks.data.value?.items ?? []"
          :key="task.id"
          as="button"
          type="button"
          class="text-left hover:ring-primary focus-visible:outline-primary"
          @click="select(task)"
        >
          <span class="text-xs text-muted">{{
            t(task.kind === 'approval' ? 'approvalTask' : 'informationTask')
          }}</span>
          <h2 class="mt-2 font-semibold">
            {{ humanText(task.spec.title, task.spec.titleKey, t) }}
          </h2>
          <p class="mt-2 line-clamp-3 text-sm text-muted">{{ task.spec.description }}</p>
          <span class="mt-4 block text-xs text-muted">{{
            new Date(task.createdAt).toLocaleString()
          }}</span>
        </UCard>
      </div>
      <p v-if="!tasks.data.value?.items.length" class="py-12 text-center text-muted">
        {{ t('noWorkflowTasks') }}
      </p>
      <PaginationBar
        :offset="offset"
        :limit="50"
        :has-more="tasks.data.value?.items.length === 50"
        :busy="tasks.isFetching.value"
        @change="offset = $event"
      />
    </template>
    <HumanTaskDialog
      v-if="selected"
      ref="dialog"
      :key="selected.id"
      :task="selected"
      :open="true"
      @update:open="!$event && (selected = undefined)"
      @completed="completed"
    />
  </div>
</template>
