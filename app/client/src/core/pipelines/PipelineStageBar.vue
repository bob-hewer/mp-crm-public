<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { pipelinesPort } from './pipelines-api';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import AppIcon from '@core/ui/AppIcon.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { TemporalHandler } from '@core/fields/handlers/temporal-handler';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
import { useRecordActions } from '@core/records/use-record-actions';
import PipelineStageStrip from './PipelineStageStrip.vue';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  disabled?: boolean;
}>();
const api = requireInjection(pipelinesPort);
const labels = useLabels();
const actions = useRecordActions();
const config = useQuery({
  queryKey: computed(() => ['pipelines', props.metadata.key]),
  queryFn: ({ signal }) => api.list(props.metadata.key, signal),
});
const state = useQuery({
  queryKey: computed(() => ['records', props.metadata.key, 'pipeline', props.record.id]),
  queryFn: ({ signal }) => api.record(props.metadata.key, props.record.id, signal),
});
const pipeline = computed(() =>
  config.data.value?.pipelines.find((pipeline) => pipeline.id === state.data.value?.pipelineId),
);
const current = computed(() =>
  pipeline.value?.stages.find((stage) => stage.id === state.data.value?.currentStageId),
);
const activeTransitions = computed(() => state.data.value?.transitions ?? []);
const terminal = computed(() => ['success', 'failure'].includes(current.value?.role ?? ''));
const reopenStages = computed(() =>
  (state.data.value?.reopenStageIds ?? []).flatMap((id) => {
    const stage = pipeline.value?.stages.find((stage) => stage.id === id);
    return stage ? [stage] : [];
  }),
);
const reopenMenu = computed(() =>
  reopenStages.value.map((stage) => ({
    label: stage.label,
    onSelect: () => void chooseStage(stage.id),
  })),
);
const writable = computed(() => {
  const status = props.metadata.fields.find(
    (field) => field.key === config.data.value?.statusField,
  );
  return Boolean(props.metadata.actions['update'] && status?.api.write && status.uiEditable);
});
const historyOpen = ref(false);
const busy = actions.busy;
function stageName(id: string | null) {
  return pipeline.value?.stages.find((stage) => stage.id === id)?.label ?? '—';
}
const historyDateField = configuredFieldDescriptor('enteredAt', { type: 'datetime' });
const temporal = new TemporalHandler('datetime');
function date(value: string) {
  return temporal.format(value, {
    field: historyDateField,
    locale: labels.locale.value,
    timeZone: labels.timeZone.value,
  });
}
async function chooseStage(stageId: string) {
  const statusField = config.data.value?.statusField;
  const target = pipeline.value?.stages.find((stage) => stage.id === stageId);
  const available = terminal.value
    ? state.data.value?.reopenStageIds.includes(stageId)
    : activeTransitions.value.some((edge) => edge.toStageId === stageId);
  if (props.disabled || busy.value || !writable.value || !statusField || !target || !available)
    return;
  await actions.update(
    props.record,
    { [statusField]: target.key },
    props.metadata.modelRevision,
    false,
  );
}
function finish(role: 'success' | 'failure') {
  const edge = activeTransitions.value.find((edge) =>
    pipeline.value?.stages.some((stage) => stage.id === edge.toStageId && stage.role === role),
  );
  if (edge) void chooseStage(edge.toStageId);
}
function canFinish(role: 'success' | 'failure') {
  return activeTransitions.value.some((edge) =>
    pipeline.value?.stages.some((stage) => stage.id === edge.toStageId && stage.role === role),
  );
}
</script>
<template>
  <div>
    <ErrorState
      v-if="config.error.value || state.error.value"
      :error="config.error.value ?? state.error.value"
      @retry="
        config.refetch();
        state.refetch();
      "
    />
    <PipelineStageStrip
      v-else-if="pipeline && current"
      :pipeline="pipeline"
      :current-stage-id="current.id"
      :selectable-stage-ids="activeTransitions.map((edge) => edge.toStageId)"
      :disabled="disabled || busy || !writable"
      @choose="chooseStage"
    >
      <template #actions>
        <UDropdownMenu v-if="terminal" :items="reopenMenu">
          <UButton
            size="xs"
            color="neutral"
            variant="soft"
            :disabled="disabled || busy || !writable || !reopenStages.length"
          >
            {{ pipeline.reopenLabel }}<AppIcon name="chevron-down" :size="14" />
          </UButton>
        </UDropdownMenu>
        <div v-else class="flex gap-2">
          <UButton
            size="xs"
            color="error"
            variant="soft"
            :disabled="disabled || busy || !writable || !canFinish('failure')"
            @click="finish('failure')"
            >{{ pipeline.failureLabel }}</UButton
          ><UButton
            size="xs"
            color="success"
            variant="soft"
            :disabled="disabled || busy || !writable || !canFinish('success')"
            @click="finish('success')"
            >{{ pipeline.successLabel }}</UButton
          >
        </div>
      </template>
      <template #leading>
        <UButton
          color="neutral"
          variant="ghost"
          size="sm"
          :aria-label="uiText('pipelinesStageHistory')"
          @click="historyOpen = true"
          ><AppIcon name="history" :size="19"
        /></UButton>
      </template>
    </PipelineStageStrip>
    <UModal
      v-model:open="historyOpen"
      :title="uiText('pipelinesStageHistory')"
      :ui="{ content: 'sm:max-w-3xl' }"
      ><template #body
        ><div class="data-surface table-scroll pipeline-history">
          <table :aria-label="uiText('pipelinesRecordStageHistory')">
            <caption class="sr-only">
              {{
                uiText('pipelinesStagesReachedTransitionTimeAndAssignee')
              }}
            </caption>
            <thead>
              <tr>
                <th scope="col">{{ uiText('analyticsStage') }}</th>
                <th scope="col">{{ uiText('pipelinesTransitionDate') }}</th>
                <th scope="col">{{ uiText('metadataAssignee') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="event in state.data.value?.history ?? []" :key="event.id">
                <td>
                  {{ stageName(event.toStageId)
                  }}<span v-if="event.source === 'activation'" class="block text-xs text-muted">{{
                    uiText('pipelinesInitialSnapshotWhenEnabled')
                  }}</span>
                </td>
                <td>
                  <time :datetime="event.enteredAt">{{ date(event.enteredAt) }}</time>
                </td>
                <td>
                  {{
                    event.actorName ??
                    (event.actorId ? labels.t('user') : uiText('collaborationSystem'))
                  }}
                </td>
              </tr>
              <tr v-if="!state.data.value?.history.length">
                <td colspan="3" class="text-muted">{{ uiText('pipelinesNoTransitionsYet') }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template></UModal
    >
  </div>
</template>
<style scoped>
.pipeline-history {
  max-height: 65vh;
  overflow: auto;
}
.pipeline-history th {
  position: sticky;
  top: 0;
  z-index: 1;
}
</style>
