<script setup lang="ts">
import URadioGroup from '@nuxt/ui/components/RadioGroup.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, useId, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import ColorPicker from '@core/ui/ColorPicker.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import { useObject } from '@core/records/use-record-queries';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import {
  pipelinesPort,
  type Pipeline,
  type PipelineStage,
  type PipelineTransition,
} from '@core/pipelines/pipelines-api';
import {
  newPipeline,
  newStage,
  pipelineIssues,
  stageRoles,
} from '@core/pipelines/pipeline-editing';
import { cloneJson } from '@core/value/clone-json';
import { pipelineWorkflowsPort } from '@core/pipelines/pipeline-workflows';
import { useNotifications } from '@core/ui/use-notifications';
import type { EntitySource } from '../application/contracts';
import WipSettings from '@core/pipelines/WipSettings.vue';
import PipelineCanvas from './PipelineCanvas.vue';
import PipelineEffectsEditor from './PipelineEffectsEditor.vue';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import TaskPlanningImpact from './TaskPlanningImpact.vue';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { routeNames } from '@core/routing/routes';
const uiText = useUiText();
const props = defineProps<{ entity: EntitySource; prepare?: () => Promise<boolean> }>();
const emit = defineEmits<{ saved: [] }>();
const api = requireInjection(pipelinesPort);
const workflows = requireInjection(pipelineWorkflowsPort);
const labels = useLabels();
const notices = useNotifications();
const cache = useQueryClient();
const config = useQuery({
  queryKey: computed(() => ['pipelines', props.entity.key]),
  queryFn: ({ signal }) => api.list(props.entity.key, signal),
});
const metadata = useObject(() => props.entity.key);
const automation = useQuery({
  queryKey: computed(() => ['workflows', 'pipeline-options', props.entity.key]),
  queryFn: ({ signal }) => workflows.list(props.entity.key, signal),
});
const models = ref<Pipeline[]>([]);
const revision = ref(0);
const selectedId = ref<string>();
const view = ref<'models' | 'graph' | 'stages' | 'transitions'>('models');
const selection = ref<{ kind: 'stage' | 'transition'; id: string }>();
const modal = ref(false);
const busy = ref(false);
const invalidEffects = ref(false);
const editor = ref<HTMLElement>();
const itemEditor = ref<HTMLElement>();
const validationId = `pipeline-validation-${useId()}`;
const itemValidationId = `pipeline-item-validation-${useId()}`;
const effectsSupported = computed(() =>
  config.data.value?.pipelines.some((model) =>
    model.stages.some((stage) => stage.effects !== undefined),
  ),
);
const automaticStatus = '@create';
const statusField = ref(automaticStatus);
const saved = ref('[]');
const dirty = computed(() => JSON.stringify(models.value) !== saved.value);
const leaving = useUnsavedChanges({ dirty: () => dirty.value, busy: () => busy.value, save });
watch(
  config.data,
  (data) => {
    if (!data || dirty.value) return;
    models.value = cloneJson(data.pipelines);
    revision.value = data.revision;
    const kanban = props.entity.ui?.recordViews?.kanban;
    statusField.value = data.pipelines.length
      ? (data.statusField ?? automaticStatus)
      : kanban &&
          typeof kanban === 'object' &&
          'statusField' in kanban &&
          typeof kanban.statusField === 'string'
        ? kanban.statusField
        : automaticStatus;
    saved.value = JSON.stringify(models.value);
  },
  { immediate: true },
);
const selected = computed(() => models.value.find((model) => model.id === selectedId.value));
const item = computed<PipelineStage | PipelineTransition | undefined>(() =>
  !selection.value
    ? undefined
    : selection.value.kind === 'stage'
      ? selected.value?.stages.find((stage) => stage.id === selection.value?.id)
      : selected.value?.transitions.find((transition) => transition.id === selection.value?.id),
);
const stage = computed(() =>
  selection.value?.kind === 'stage' ? (item.value as PipelineStage | undefined) : undefined,
);
const transition = computed(() =>
  selection.value?.kind === 'transition'
    ? (item.value as PipelineTransition | undefined)
    : undefined,
);
function automaticTransitionName(model: Pipeline, edge: PipelineTransition): string {
  const from = model.stages.find((stage) => stage.id === edge.fromStageId)?.label ?? '';
  const to = model.stages.find((stage) => stage.id === edge.toStageId)?.label ?? '';
  return `${from} → ${to}`;
}
function completeTransitionName() {
  if (selected.value && transition.value && !transition.value.name.trim())
    transition.value.name = automaticTransitionName(selected.value, transition.value);
}
watch(modal, (open) => {
  if (!open) completeTransitionName();
});
const issues = computed(() => [
  ...pipelineIssues(models.value),
  ...(invalidEffects.value ? [translateUi('settingsCorrectTheFieldChangeValue')] : []),
]);
const validationError = computed(() => (issues.value.length ? issues.value.join('\n') : undefined));
const fieldOptions = computed(() =>
  Object.entries(props.entity.fields)
    .filter(([, field]) => !field.archived && !field.deleted && !field.config?.['pipelineRole'])
    .map(([key]) => ({ value: key, label: labels.field(props.entity.key, key) })),
);
const enumOptions = computed(() => [
  { value: automaticStatus, label: translateUi('settingsCreateTheStatusFieldAutomatically') },
  ...Object.entries(props.entity.fields)
    .filter(([, field]) => field.type === 'enum' && !field.archived)
    .map(([key]) => ({ value: key, label: labels.field(props.entity.key, key) })),
]);
const workflowOptions = computed(() =>
  (automation.data.value?.items ?? []).map((workflow) => ({
    value: workflow.id,
    label: workflow.name,
  })),
);
const stageOptions = computed(
  () => selected.value?.stages.map((stage) => ({ value: stage.id, label: stage.label })) ?? [],
);
const sourceStageOptions = computed(() =>
  stageOptions.value.filter((option) =>
    selected.value?.stages.some(
      (stage) => stage.id === option.value && !['success', 'failure'].includes(stage.role),
    ),
  ),
);
async function activate() {
  if (busy.value || (props.prepare && !(await props.prepare()))) return;
  busy.value = true;
  try {
    const data = await api.activate(
      props.entity.key,
      statusField.value === automaticStatus ? undefined : statusField.value,
    );
    models.value = cloneJson(data.pipelines);
    revision.value = data.revision;
    statusField.value = data.statusField ?? '';
    saved.value = JSON.stringify(models.value);
    cache.setQueryData(['pipelines', props.entity.key], data);
    emit('saved');
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
async function save(): Promise<boolean> {
  if (
    busy.value ||
    issues.value.length ||
    !statusField.value ||
    (props.prepare && !(await props.prepare()))
  )
    return false;
  busy.value = true;
  try {
    const outgoing = cloneJson(models.value);
    for (const model of outgoing)
      for (const edge of model.transitions)
        edge.name = edge.name.trim() || automaticTransitionName(model, edge);
    const data = await api.save(props.entity.key, revision.value, outgoing, statusField.value);
    models.value = cloneJson(data.pipelines);
    revision.value = data.revision;
    saved.value = JSON.stringify(models.value);
    cache.setQueryData(['pipelines', props.entity.key], data);
    emit('saved');
    return true;
  } catch (error) {
    notices.error(error);
    return false;
  } finally {
    busy.value = false;
  }
}
function addModel() {
  const model = newPipeline(models.value.length + 1);
  models.value.push(model);
  selectedId.value = model.id;
  view.value = 'graph';
}
const pauseModel = ref<Pipeline>();
function toggleModel(model: Pipeline, active: boolean) {
  if (
    !active &&
    props.entity.ui?.tasksEnabled &&
    models.value.filter((item) => item.active).length === 1
  ) {
    pauseModel.value = model;
    return;
  }
  model.active = active;
}
function makeDefault(id: string) {
  for (const model of models.value) model.isDefault = model.id === id;
}
function open(kind: 'stage' | 'transition', id: string) {
  selection.value = { kind, id };
  modal.value = true;
}
function addStage() {
  const model = selected.value;
  if (!model) return;
  const stage = newStage(model, uiText('pipelinesNewStage'));
  model.stages.push(stage);
  open('stage', stage.id);
}
function connect(from: string, to: string) {
  const model = selected.value;
  if (
    !model ||
    from === to ||
    model.stages.some((stage) => stage.id === from && ['success', 'failure'].includes(stage.role))
  )
    return;
  const existing = model.transitions.find(
    (edge) => edge.fromStageId === from && edge.toStageId === to,
  );
  if (existing) {
    open('transition', existing.id);
    return;
  }
  const transition: PipelineTransition = {
    id: crypto.randomUUID(),
    name: `${model.stages.find((stage) => stage.id === from)?.label} → ${model.stages.find((stage) => stage.id === to)?.label}`,
    fromStageId: from,
    toStageId: to,
    active: true,
    requiredFields: [],
    conditions: null,
    workflowIds: [],
  };
  model.transitions.push(transition);
  open('transition', transition.id);
}
function addTransition() {
  const model = selected.value;
  if (!model) return;
  for (const from of model.stages.filter((stage) => !['success', 'failure'].includes(stage.role)))
    for (const to of model.stages) {
      if (
        from.id !== to.id &&
        !model.transitions.some((edge) => edge.fromStageId === from.id && edge.toStageId === to.id)
      ) {
        connect(from.id, to.id);
        return;
      }
    }
}
function setStart(id: string) {
  for (const stage of selected.value?.stages ?? []) {
    if (stage.role === 'start') stage.role = 'normal';
    if (stage.id === id) stage.role = 'start';
  }
}
function removeItem() {
  const model = selected.value;
  if (!model || !selection.value) return;
  if (selection.value.kind === 'transition')
    model.transitions = model.transitions.filter((edge) => edge.id !== selection.value?.id);
  else {
    if (stage.value?.role !== 'normal' || model.protectedStageIds?.includes(selection.value.id))
      return;
    const id = selection.value.id;
    model.stages = model.stages.filter((stage) => stage.id !== id);
    model.transitions = model.transitions.filter(
      (edge) => edge.fromStageId !== id && edge.toStageId !== id,
    );
  }
  modal.value = false;
}
function moveStage(id: string, position: { x: number; y: number }) {
  const stage = selected.value?.stages.find((stage) => stage.id === id);
  if (stage) stage.position = position;
}
function addRequirement(key: string) {
  if (item.value && key && !item.value.requiredFields.includes(key))
    item.value.requiredFields.push(key);
}
function addWorkflow(id: string) {
  if (item.value && id && !item.value.workflowIds?.includes(id))
    item.value.workflowIds = [...(item.value.workflowIds ?? []), id];
}
defineExpose({ dirty, save });
</script>
<template>
  <ErrorState v-if="config.error.value" :error="config.error.value" @retry="config.refetch()" />
  <LoadingState v-else-if="!config.data.value" />
  <section v-else ref="editor" class="data-surface pipeline-settings">
    <div v-if="!models.length" class="pipeline-empty">
      <AppIcon name="route" :size="32" />
      <h2>{{ uiText('settingsStagesRulesAndTransitions') }}</h2>
      <p>
        {{ uiText('settingsCreateAProcessModelForEachStage') }}
      </p>
      <USelect
        v-model="statusField"
        :items="enumOptions"
        :aria-label="uiText('settingsPipelineStatusField')"
      />
      <UButton :loading="busy" @click="activate">{{ uiText('settingsActivatePipeline') }}</UButton>
    </div>
    <template v-else>
      <div class="pipeline-toolbar">
        <div class="flex gap-2 items-center">
          <UButton v-if="view !== 'models'" color="neutral" variant="ghost" @click="view = 'models'"
            ><AppIcon name="arrow-left" :size="16" />{{ uiText('settingsAllPipelines') }}</UButton
          >
          <strong>{{ view === 'models' ? uiText('pipelines') : selected?.name }}</strong>
        </div>
        <div class="flex gap-2">
          <UButton v-if="view === 'models'" color="neutral" variant="outline" @click="addModel"
            ><AppIcon name="plus" :size="16" />{{ uiText('analyticsPipeline') }}</UButton
          >
          <FieldErrorTooltip
            v-slot="{ invalid, describedBy }"
            :error="modal ? undefined : validationError"
            :error-id="validationId"
            :target="editor"
          >
            <span
              class="inline-flex"
              role="group"
              data-field-error-anchor
              :tabindex="invalid ? 0 : undefined"
              :aria-label="invalid ? uiText('settingsWhySavingIsUnavailable') : undefined"
              :aria-describedby="describedBy"
            >
              <UButton :loading="busy" :disabled="!dirty || !!issues.length" @click="save">
                {{ uiText('save') }}
              </UButton>
            </span>
          </FieldErrorTooltip>
        </div>
      </div>
      <div v-if="view === 'models'" class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>{{ uiText('label') }}</th>
              <th>{{ uiText('active') }}</th>
              <th>{{ uiText('default') }}</th>
              <th>{{ uiText('settingsStages') }}</th>
              <th>{{ uiText('automationsTransitions') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="model in models" :key="model.id">
              <td>
                <UButton
                  variant="link"
                  color="neutral"
                  @click="
                    selectedId = model.id;
                    view = 'graph';
                  "
                  >{{ model.name }}</UButton
                >
              </td>
              <td>
                <UCheckbox
                  :model-value="model.active"
                  @update:model-value="toggleModel(model, $event === true)"
                  :aria-label="uiText('settingsActiveValue1', model.name)"
                />
              </td>
              <td>
                <URadioGroup
                  :model-value="model.isDefault ? model.id : undefined"
                  :items="[{ value: model.id, label: uiText('settingsDefaultValue1', model.name) }]"
                  :ui="{ label: 'sr-only' }"
                  :disabled="!model.active"
                  @update:model-value="makeDefault(model.id)"
                />
              </td>
              <td>{{ model.stages.length }}</td>
              <td>{{ model.transitions.length }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <template v-else-if="selected">
        <div class="pipeline-model-settings">
          <UFormField
            :label="uiText('label')"
            :error="!selected.name.trim() ? validationError : undefined"
            :ui="{ error: 'sr-only' }"
          >
            <UInput
              class="w-full"
              v-model="selected.name"
              :aria-invalid="!selected.name.trim() || undefined"
              :aria-describedby="!selected.name.trim() ? validationId : undefined"
            />
          </UFormField>
          <WipSettings
            :target="selected"
            v-model:stages="selected.stages"
            @change="Object.assign(selected!, $event)"
          />
          <UFormField :label="uiText('settingsSuccessButton')">
            <UInput class="w-full" v-model="selected.successLabel" />
          </UFormField>
          <UFormField :label="uiText('settingsCancellationButton')">
            <UInput class="w-full" v-model="selected.failureLabel" />
          </UFormField>
          <UFormField :label="uiText('settingsReopenButton')">
            <UInput
              class="w-full"
              v-model="selected.reopenLabel"
              :aria-label="uiText('settingsReopenButton')"
            />
          </UFormField>
        </div>
        <div class="pipeline-toolbar">
          <div class="flex gap-1">
            <UButton
              v-for="mode in [
                { value: 'graph' as const, label: uiText('settingsWorkflow') },
                { value: 'stages' as const, label: uiText('settingsStages') },
                { value: 'transitions' as const, label: uiText('automationsTransitions') },
              ]"
              :key="mode.value"
              color="neutral"
              :variant="view === mode.value ? 'soft' : 'ghost'"
              @click="view = mode.value"
              >{{ mode.label }}</UButton
            >
          </div>
          <div class="flex gap-2">
            <UButton
              v-if="view !== 'transitions'"
              color="neutral"
              variant="outline"
              @click="addStage"
              >{{ uiText('settingsAddStage') }}</UButton
            ><UButton
              v-if="view !== 'stages'"
              color="neutral"
              variant="outline"
              @click="addTransition"
              >{{ uiText('settingsAddTransition') }}</UButton
            >
          </div>
        </div>
        <PipelineCanvas
          v-if="view === 'graph'"
          :pipeline="selected"
          @stage="open('stage', $event)"
          @transition="open('transition', $event)"
          @connect="connect"
          @position="moveStage"
        />
        <div v-else-if="view === 'stages'" class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{{ uiText('analyticsStage') }}</th>
                <th>{{ uiText('order') }}</th>
                <th>{{ uiText('color') }}</th>
                <th>{{ uiText('assign') }}</th>
                <th>{{ uiText('recordSidebar') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="stage in [...selected.stages].sort((a, b) => a.order - b.order)"
                :key="stage.id"
              >
                <td>
                  <UButton variant="link" color="neutral" @click="open('stage', stage.id)">{{
                    stage.label
                  }}</UButton>
                </td>
                <td>{{ stage.order }}</td>
                <td><span class="stage-dot" :style="{ background: stage.color }" /></td>
                <td>{{ stageRoles[stage.role] }}</td>
                <td>
                  {{ stage.requiredFields.length }} {{ uiText('settingsRequired') }}
                  {{ stage.conditions?.length ?? 0 }} {{ uiText('settingsConditions') }}
                  {{ stage.workflowIds?.length ?? 0 }} {{ uiText('settingsAutomations') }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{{ uiText('settingsTransition') }}</th>
                <th>{{ uiText('settingsFromStage') }}</th>
                <th>{{ uiText('settingsToStage') }}</th>
                <th>{{ uiText('active') }}</th>
                <th>{{ uiText('recordSidebar') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="edge in selected.transitions" :key="edge.id">
                <td>
                  <UButton variant="link" color="neutral" @click="open('transition', edge.id)">{{
                    edge.name
                  }}</UButton>
                </td>
                <td>{{ selected.stages.find((stage) => stage.id === edge.fromStageId)?.label }}</td>
                <td>{{ selected.stages.find((stage) => stage.id === edge.toStageId)?.label }}</td>
                <td>
                  <UCheckbox
                    v-model="edge.active"
                    :aria-label="uiText('settingsActiveValue1', edge.name)"
                  />
                </td>
                <td>
                  {{ edge.requiredFields.length }} {{ uiText('settingsRequired') }}
                  {{ edge.conditions?.length ?? 0 }} {{ uiText('settingsConditions') }}
                  {{ edge.workflowIds?.length ?? 0 }} {{ uiText('settingsAutomations') }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </template>
    <UModal
      v-model:open="modal"
      :title="stage ? uiText('settingsStageSettings') : uiText('settingsTransitionSettings')"
      :ui="{ content: 'sm:max-w-2xl' }"
    >
      <template #body
        ><div v-if="item" ref="itemEditor" class="space-y-5">
          <FieldErrorTooltip
            :error="validationError"
            :error-id="itemValidationId"
            :target="itemEditor"
          />
          <section v-if="stage" class="pipeline-details">
            <h3 class="font-semibold">{{ uiText('settingsGeneralInformation') }}</h3>
            <UFormField :label="uiText('pipelinesStageName')">
              <UInput
                class="w-full"
                v-model="stage.label"
                :aria-label="uiText('pipelinesStageName')"
              />
            </UFormField>
            <div class="pipeline-form-pair">
              <div class="field">
                <span>{{ uiText('color') }}</span
                ><ColorPicker v-model="stage.color" :label="uiText('pipelinesStageColor')" />
              </div>
              <UFormField :label="uiText('order')">
                <NumericInput
                  class="w-full"
                  :model-value="String(stage.order)"
                  @update:model-value="stage.order = Number($event)"
                  :aria-label="uiText('settingsStageOrder')"
                />
              </UFormField>
            </div>
            <UFormField :label="uiText('settingsStatusValue')">
              <UInput
                class="w-full"
                :model-value="stage.key"
                :aria-label="uiText('settingsStatusValue')"
                disabled
              />
            </UFormField>
            <div class="pipeline-option-row">
              <UCheckbox
                :model-value="stage.role === 'start'"
                :disabled="['success', 'failure'].includes(stage.role) || stage.role === 'start'"
                :label="uiText('settingsInitialStage')"
                @update:model-value="setStart(stage.id)"
              />
              <span class="text-sm text-muted">{{ stageRoles[stage.role] }}</span>
            </div>
          </section>
          <section v-else-if="transition && selected" class="pipeline-details">
            <UFormField
              size="md"
              :label="uiText('settingsTransitionName')"
              :hint="uiText('settingsOptional')"
              :help="uiText('settingsLeaveBlankToUseTheNamesOf')"
            >
              <UInput
                class="w-full"
                v-model="transition.name"
                :placeholder="automaticTransitionName(selected, transition)"
                :aria-label="uiText('settingsTransitionName')"
              />
            </UFormField>
            <div
              class="pipeline-form-pair"
              role="group"
              :aria-label="uiText('settingsTransitionStages')"
            >
              <UFormField
                :label="uiText('settingsFromStage')"
                :error="
                  transition.fromStageId === transition.toStageId ? validationError : undefined
                "
                :ui="{ error: 'sr-only' }"
              >
                <USelect
                  class="w-full"
                  v-model="transition.fromStageId"
                  :items="sourceStageOptions"
                  :aria-describedby="validationError ? itemValidationId : undefined"
                  :aria-label="uiText('settingsFromStage')"
                />
              </UFormField>
              <UFormField
                :label="uiText('settingsToStage')"
                :error="
                  transition.fromStageId === transition.toStageId ? validationError : undefined
                "
                :ui="{ error: 'sr-only' }"
              >
                <USelect
                  class="w-full"
                  v-model="transition.toStageId"
                  :items="stageOptions"
                  :aria-describedby="validationError ? itemValidationId : undefined"
                  :aria-label="uiText('settingsToStage')"
                />
              </UFormField>
            </div>
            <div class="pipeline-option-row">
              <UCheckbox v-model="transition.active" :label="uiText('settingsActiveTransition')" />
            </div>
          </section>
          <section class="space-y-2">
            <h3 class="font-semibold">
              {{
                stage ? uiText('settingsRequiredFieldsForEntry') : uiText('settingsRequiredFields')
              }}
            </h3>
            <div class="flex flex-wrap gap-2">
              <UButton
                v-for="key in item.requiredFields"
                :key="key"
                color="neutral"
                variant="soft"
                @click="item.requiredFields = item.requiredFields.filter((value) => value !== key)"
                >{{ labels.field(entity.key, key) }} <AppIcon name="x" :size="14"
              /></UButton>
            </div>
            <USelect
              :items="fieldOptions"
              :placeholder="uiText('settingsAddRequiredField')"
              @update:model-value="addRequirement(String($event))"
            />
          </section>
          <UFormField v-if="stage" :label="uiText('settingsRequiredFieldsForExit')">
            <USelect
              class="w-full"
              multiple
              :model-value="stage.exitRequiredFields ?? []"
              :items="fieldOptions"
              :placeholder="uiText('settingsSelectFields')"
              @update:model-value="stage.exitRequiredFields = $event"
            />
          </UFormField>
          <section v-if="metadata.data.value" class="space-y-2">
            <h3 class="font-semibold">
              {{ uiText('settingsConditionsFor') }}
              {{ stage ? uiText('settingsStage') : uiText('settingsTransitionLabel') }}
            </h3>
            <p class="text-sm text-muted">
              {{ uiText('settingsAllConditionsMustBeMetStageAnd') }}
            </p>
            <FilterBuilder
              :metadata="metadata.data.value"
              :model-value="item.conditions ?? []"
              @update:model-value="item.conditions = $event.length ? $event : null"
            />
          </section>
          <PipelineEffectsEditor
            v-if="metadata.data.value && effectsSupported"
            :key="item.id"
            :metadata="metadata.data.value"
            :model-value="item.effects"
            @update:model-value="item.effects = $event"
            @invalid="invalidEffects = $event"
          />
          <section class="space-y-2">
            <h3 class="font-semibold">
              {{
                stage
                  ? uiText('pipelinesAutomationsOnEntry')
                  : uiText('settingsTransitionAutomations')
              }}
            </h3>
            <ErrorState
              v-if="automation.error.value"
              :error="automation.error.value"
              @retry="automation.refetch()"
            />
            <p class="text-sm text-muted">
              {{ uiText('settingsStageAndTransitionAutomationsRunIndependentlyAfter') }}
            </p>
            <div class="flex flex-wrap gap-2">
              <UButton
                v-for="id in item.workflowIds ?? []"
                :key="id"
                color="neutral"
                variant="soft"
                @click="item.workflowIds = item.workflowIds?.filter((value) => value !== id)"
                >{{ workflowOptions.find((option) => option.value === id)?.label ?? id }}
                <AppIcon name="x" :size="14"
              /></UButton>
            </div>
            <USelect
              :items="workflowOptions"
              :placeholder="uiText('settingsAddAutomation')"
              @update:model-value="addWorkflow(String($event))"
            />
            <UButton
              :to="{
                name: routeNames.workflowEditor,
                params: { workflowId: 'new' },
                query: { pipelineObject: entity.key },
              }"
              target="_blank"
              color="neutral"
              variant="ghost"
              size="sm"
              ><AppIcon name="plus" :size="14" />{{ uiText('pipelinesCreateAutomation') }}</UButton
            >
            <UFormField v-if="stage" :label="uiText('settingsAutomationsOnExit')">
              <USelect
                class="w-full"
                multiple
                :model-value="stage.exitWorkflowIds ?? []"
                :items="workflowOptions"
                :placeholder="uiText('settingsSelectAutomations')"
                @update:model-value="stage.exitWorkflowIds = $event"
              />
            </UFormField>
          </section></div
      ></template>
      <template #footer
        ><div class="flex w-full justify-between">
          <UButton
            v-if="
              transition ||
              (stage?.role === 'normal' && !selected?.protectedStageIds?.includes(stage.id))
            "
            color="error"
            variant="ghost"
            @click="removeItem"
            >{{ uiText('delete') }}</UButton
          ><span v-else class="text-sm text-muted">{{ uiText('settingsRequiredModelStage') }}</span
          ><UButton :disabled="invalidEffects" @click="modal = false">{{
            uiText('completed')
          }}</UButton>
        </div></template
      >
    </UModal>
    <ConfirmDialog
      :open="!!pauseModel"
      :title="uiText('settingsDisableTheLastActiveModel')"
      :confirm-label="uiText('settingsDisableModel')"
      @update:open="!$event && (pauseModel = undefined)"
      @confirm="
        pauseModel && (pauseModel.active = false);
        pauseModel = undefined;
      "
    >
      <TaskPlanningImpact v-if="pauseModel" :object-key="entity.key">{{
        uiText('settingsTasksWillRemainInTheRecordS')
      }}</TaskPlanningImpact>
    </ConfirmDialog>
    <UnsavedChangesDialog
      :open="leaving.open.value"
      :busy="leaving.saving.value || busy"
      @save="leaving.saveAndLeave"
      @discard="leaving.discard"
      @cancel="leaving.cancel"
    />
  </section>
</template>
<style scoped>
.pipeline-settings {
  min-width: 0;
  overflow: hidden;
}
.pipeline-toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 16px 20px;
  flex-wrap: wrap;
}
.pipeline-empty {
  display: grid;
  justify-items: start;
  gap: 18px;
  padding: 36px;
  max-width: 660px;
}
.pipeline-empty h2 {
  font-size: 20px;
  font-weight: 600;
}
.pipeline-empty p {
  color: var(--muted-strong);
}
.pipeline-model-settings {
  display: grid;
  grid-template-columns: repeat(auto-fit, min(100%, var(--settings-field-width)));
  gap: 16px;
  padding: 8px 20px 20px;
}
.stage-dot {
  display: inline-block;
  width: 14px;
  height: 14px;
  border-radius: 50%;
}
.pipeline-details {
  display: grid;
  gap: 16px;
}
.pipeline-form-pair {
  display: grid;
  grid-template-columns: repeat(auto-fit, min(100%, var(--settings-field-width)));
  gap: 16px;
}
.pipeline-option-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-block: 12px;
  border-block: 1px solid var(--line);
}
@media (max-width: 540px) {
  .pipeline-form-pair {
    grid-template-columns: minmax(0, 1fr);
  }
  .pipeline-toolbar {
    align-items: stretch;
    padding: 12px;
  }
  .pipeline-toolbar > div {
    flex-wrap: wrap;
  }
  .pipeline-model-settings {
    padding-inline: 12px;
  }
}
</style>
