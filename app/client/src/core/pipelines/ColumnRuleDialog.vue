<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, inject, onMounted, ref, shallowRef, watch } from 'vue';
import { useRouter } from 'vue-router';
import { routeNames } from '@core/routing/routes';
import { useSession } from '@core/auth/use-session';
import { sessionPort } from '@core/runtime/ports';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { requireInjection } from '@core/runtime/injection';
import { useObject } from '@core/records/use-record-queries';
import { useLabels } from '@core/i18n/use-labels';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { cloneJson } from '@core/value/clone-json';
import WipSettings from './WipSettings.vue';
import { validWipLimits } from './pipelines-api';
import StageProperties from './StageProperties.vue';
import { invalidateConfiguration } from '@core/query/invalidation';
import { pipelinesPort } from './pipelines-api';
import { pipelineWorkflowsPort } from './pipeline-workflows';
import {
  columnRules,
  selectedColumnRule,
  setColumnRule,
  type ColumnRule,
  type ColumnRuleSource,
  type ColumnRuleModel,
} from './column-rules';
const uiText = useUiText();

const props = defineProps<{
  objectKey: string;
  optionKey?: string;
  label: string;
  statusField: string;
  rule: ColumnRule | 'properties' | 'wip' | 'boardWip';
  prepare?: () => Promise<boolean>;
  loadRules?: () => Promise<ColumnRuleSource>;
}>();
const emit = defineEmits<{ close: []; saved: [] }>();
const api = requireInjection(pipelinesPort);
const workflows = requireInjection(pipelineWorkflowsPort);
const session = inject(sessionPort, undefined) ? useSession() : undefined;
const router = useRouter();
const meta = useObject(() => props.objectKey);
const labels = useLabels();
const cache = useQueryClient();
const source = shallowRef<ColumnRuleSource>();
const workflowsList = ref<{ label: string; value: string; published: boolean }[]>([]);
const pendingWorkflow = ref<string>();
const availableWorkflows = computed(() =>
  workflowsList.value.filter((w) => !selected.value.includes(w.value)),
);
const linkedWorkflows = computed(() =>
  selected.value.map(
    (id) =>
      workflowsList.value.find((w) => w.value === id) ?? { label: id, value: id, published: true },
  ),
);
const error = shallowRef<unknown>();
const busy = ref(false);
const selectedId = ref('');
watch(selectedId, (id, old) => {
  if (old && id !== old) pendingWorkflow.value = undefined;
});
const selected = ref<string[]>([]);
const models = computed(
  () =>
    source.value?.models.filter(
      (m) => props.rule === 'boardWip' || m.stages.some((s) => s.key === props.optionKey),
    ) ?? [],
);
const model = computed(() => models.value.find((m) => m.id === selectedId.value));
const stage = computed(() => model.value?.stages.find((s) => s.key === props.optionKey));
const stageModel = ref<ColumnRuleModel>();
const stageDraft = computed(() => stageModel.value?.stages.find((s) => s.key === props.optionKey));
const title = computed(() =>
  props.rule === 'properties'
    ? translateUi('pipelinesStageProperties')
    : props.rule === 'wip'
      ? translateUi('pipelinesColumnWIPLimit')
      : props.rule === 'boardWip'
        ? translateUi('settingsBoardWIPLimits')
        : columnRules[props.rule],
);
const isWorkflow = computed(() => props.rule === 'workflowIds' || props.rule === 'exitWorkflowIds');
const terminal = computed(
  () => props.rule === 'transitions' && ['failure', 'success'].includes(stage.value?.role ?? ''),
);
const options = computed(() => {
  if (props.rule === 'transitions')
    return (
      model.value?.stages
        .filter((s) => s.id !== stage.value?.id)
        .map((s) => ({ value: s.id, label: s.label })) ?? []
    );
  if (isWorkflow.value) return workflowsList.value;
  return (meta.data.value?.fields ?? [])
    .filter((f) => !f.config['pipelineRole'])
    .map((f) => ({ value: f.key, label: labels.field(props.objectKey, f.key) }));
});
watch([model, stage], ([m, s]) => {
  if (!m) return;
  if (props.rule === 'properties' || props.rule === 'wip' || props.rule === 'boardWip')
    stageModel.value = cloneJson(m);
  else if (s) selected.value = selectedColumnRule(m, s, props.rule);
});
const invalid = computed(() =>
  props.rule === 'boardWip'
    ? !stageModel.value || !validWipLimits(stageModel.value)
    : !stageDraft.value
      ? props.rule === 'properties' || props.rule === 'wip'
      : props.rule === 'properties'
        ? !stageDraft.value.label.trim()
        : props.rule === 'wip' && !validWipLimits(stageDraft.value),
);
async function pipelineRules(): Promise<ColumnRuleSource> {
  const config = await api.settings(props.objectKey);
  if (config.statusField !== props.statusField)
    throw new Error(translateUi('pipelinesColumnFieldIsNotLinkedToA'));
  return {
    models: config.pipelines,
    async save(model) {
      const draft = config.pipelines.map((pipeline) =>
        pipeline.id === model.id ? { ...pipeline, ...model } : pipeline,
      );
      await api.save(props.objectKey, config.revision, draft, props.statusField);
      await cache.invalidateQueries({ queryKey: ['pipelines', props.objectKey] });
      if (props.rule === 'properties') await invalidateConfiguration(cache);
    },
  };
}
async function load() {
  busy.value = true;
  error.value = undefined;
  try {
    source.value = undefined;
    const rules = await (props.loadRules ?? pipelineRules)();
    if (isWorkflow.value)
      workflowsList.value = (
        await workflows.list(
          props.objectKey,
          undefined,
          rules.models.flatMap((m) =>
            m.stages.flatMap((s) => [...(s.workflowIds ?? []), ...(s.exitWorkflowIds ?? [])]),
          ),
        )
      ).items.map((w) => ({
        label: w.name,
        value: w.id,
        published: w.published,
      }));
    source.value = rules;
    selectedId.value = (models.value.find((m) => m.isDefault) ?? models.value[0])?.id ?? '';
    if (!selectedId.value)
      throw new Error(translateUi('pipelinesThePublishedModelDoesNotContainThis'));
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
onMounted(load);
async function save(createWorkflow = false) {
  if (!source.value || !model.value || invalid.value || busy.value) return;
  busy.value = true;
  try {
    error.value = undefined;
    if (props.prepare && !(await props.prepare())) return;
    if (createWorkflow && !pendingWorkflow.value) {
      const created = await workflows.create(
        props.objectKey,
        (props.rule === 'exitWorkflowIds'
          ? translateUi('pipelinesStageExit')
          : translateUi('pipelinesStageEntry')) +
          ' «' +
          props.label +
          '»',
      );
      pendingWorkflow.value = created.id;
      workflowsList.value.push({ label: created.name, value: created.id, published: false });
      await cache.invalidateQueries({ queryKey: ['workflows'] });
    }
    if (createWorkflow && pendingWorkflow.value && !selected.value.includes(pendingWorkflow.value))
      selected.value.push(pendingWorkflow.value);
    const target = stageModel.value ?? cloneJson(model.value);
    if (!target) return;
    if (props.rule !== 'properties' && props.rule !== 'wip' && props.rule !== 'boardWip')
      setColumnRule(
        target,
        target.stages.find((s) => s.key === props.optionKey)!,
        props.rule,
        selected.value,
      );
    await source.value.save(target);
    emit('saved');
    if (createWorkflow && pendingWorkflow.value)
      await router.push({
        name: routeNames.workflowEditor,
        params: { workflowId: pendingWorkflow.value },
      });
    emit('close');
  } catch (e) {
    error.value = e;
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <UModal
    open
    :title="title"
    :description="label"
    :dismissible="!busy"
    @update:open="!$event && emit('close')"
  >
    <template #body>
      <ErrorState v-if="error" :error="error" @retry="load" />
      <LoadingState v-if="!source && busy" />
      <div v-if="model" class="space-y-3">
        <USelect
          v-if="models.length > 1"
          v-model="selectedId"
          :aria-label="uiText('pipelinesStageModel')"
          :items="models.map((m) => ({ label: m.name, value: m.id }))"
        />
        <StageProperties
          v-if="rule === 'properties' && stageDraft && stageModel"
          :stage="stageDraft"
          v-model:stages="stageModel.stages"
        />
        <WipSettings
          v-else-if="rule === 'wip' && stageDraft"
          :target="stageDraft"
          @change="Object.assign(stageDraft!, $event)"
        />
        <WipSettings
          v-else-if="rule === 'boardWip' && stageModel"
          :target="stageModel"
          v-model:stages="stageModel.stages"
          @change="Object.assign(stageModel!, $event)"
        />
        <p v-else-if="terminal">{{ uiText('pipelinesRecordsInAFinalStageCanBe') }}</p>
        <div v-else-if="isWorkflow" class="space-y-3">
          <ul v-if="linkedWorkflows.length" class="divide-y divide-border">
            <li
              v-for="workflow in linkedWorkflows"
              :key="workflow.value"
              class="flex items-center gap-2 py-1"
            >
              <UButton
                :to="{ name: routeNames.workflowEditor, params: { workflowId: workflow.value } }"
                target="_blank"
                variant="link"
                color="neutral"
                class="min-w-0 justify-start"
                >{{ workflow.label }}</UButton
              >
              <span v-if="!workflow.published" class="text-xs text-muted">{{
                uiText('draft')
              }}</span>
              <UButton
                class="ml-auto"
                icon="i-tabler-x"
                color="neutral"
                variant="ghost"
                size="xs"
                :disabled="busy"
                :aria-label="uiText('pipelinesUnlink') + workflow.label"
                @click="selected = selected.filter((id) => id !== workflow.value)"
              />
            </li>
          </ul>
          <p v-else class="text-sm text-muted">{{ uiText('pipelinesNoAutomationsYet') }}</p>
          <USelect
            v-if="availableWorkflows.length"
            class="w-full"
            :items="availableWorkflows"
            :disabled="busy"
            :placeholder="uiText('pipelinesAddExisting')"
            :aria-label="uiText('pipelinesAddExistingAutomation')"
            @update:model-value="(id) => selected.push(String(id))"
          />
          <UButton
            v-if="session?.administrativeAccess('automations', 'create')"
            icon="i-tabler-plus"
            variant="soft"
            color="neutral"
            :disabled="busy"
            @click="save(true)"
            >{{ uiText('pipelinesCreateAutomation') }}</UButton
          >
        </div>
        <USelect
          v-else
          v-model="selected"
          multiple
          class="w-full"
          :aria-label="title"
          :items="options"
          :placeholder="uiText('pipelinesSelectValues')"
        />
      </div>
    </template>
    <template #footer>
      <UButton color="neutral" variant="ghost" :disabled="busy" @click="emit('close')">{{
        uiText('cancel')
      }}</UButton>
      <UButton :loading="busy" :disabled="!model || invalid || terminal" @click="save()">{{
        uiText('save')
      }}</UButton>
    </template>
  </UModal>
</template>
