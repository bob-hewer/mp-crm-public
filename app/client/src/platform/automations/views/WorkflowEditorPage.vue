<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { useDraftUnloadGuard } from '@core/forms/use-draft-unload-guard';
import { useLabels } from '@core/i18n/use-labels';
import { useSession } from '@core/auth/use-session';
import { computed, provide, readonly, ref, shallowRef, watch } from 'vue';
import { ApiError } from '@core/http/errors';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRouter, useRoute } from 'vue-router';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UTabs from '@nuxt/ui/components/Tabs.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { metadataPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { routeNames } from '@core/routing/routes';
import { cloneJson } from '@core/value/clone-json';
import { workflowsPort } from '../ports';
import {
  definitionSchema,
  type WorkflowDefinition,
  type WorkflowRecord,
} from '../application/workflows-api';
import { publicationTrigger } from '../application/publication-trigger';
import { emptyGraph, availableSources, type WorkflowGraph } from '../application/graph';
import {
  referenceOptions,
  parentLoopReferences,
  resolveActionTrigger,
  type ReferenceOption,
  type ValueType,
} from '../application/reference-options';
import { graphIssues } from '../application/graph-issues';
import {
  bindingError,
  workflowBinding,
  workflowValueType,
  type WorkflowBinding,
} from '../application/workflow-expression';
import { workflowValidationAttemptKey } from '../application/workflow-validation';
import WorkflowCanvas from './WorkflowCanvas.vue';
import WorkflowNodeConfig from './WorkflowNodeConfig.vue';
import WorkflowHistory from './WorkflowHistory.vue';
import WorkflowValue from './WorkflowValue.vue';
import WorkflowTriggerSettings from './WorkflowTriggerSettings.vue';
import WorkflowActivationSwitch from './WorkflowActivationSwitch.vue';
const uiText = useUiText();
const props = defineProps<{ workflowId: string }>();
const api = requireInjection(workflowsPort),
  metadata = requireInjection(metadataPort);
const cache = useQueryClient(),
  router = useRouter(),
  route = useRoute(),
  notices = useNotifications();
const id = ref(props.workflowId === 'new' ? crypto.randomUUID() : props.workflowId);
const session = useSession();
const revision = ref(0),
  published = ref<string | null>(null),
  active = ref(false),
  activationPending = ref(false),
  baseline = ref('');
const activation = computed(() => ({
  id: id.value,
  revision: revision.value,
  publishedVersionId: published.value,
  active: active.value,
}));
function activationUpdated(value: WorkflowRecord) {
  if (value.id !== id.value) return;
  revision.value = value.revision;
  published.value = value.publishedVersionId;
  active.value = value.active;
}
function initialTrigger(): WorkflowDefinition['trigger'] {
  const key = route.query['pipelineObject'];
  return props.workflowId === 'new' &&
    typeof key === 'string' &&
    /^[A-Za-z][A-Za-z0-9_]{0,62}$/.test(key)
    ? { kind: 'pipeline_transition', object_key: key, config: {} }
    : { kind: 'action', object_key: null, config: {} };
}
const draft = ref<WorkflowDefinition>({
  format_version: 1,
  name: 'Untitled-01',
  trigger: initialTrigger(),
  graph: emptyGraph(),
});
const tab = ref<'editor' | 'history'>('editor');
const editingName = ref(false);
const names = useQuery({
  queryKey: ['workflows'],
  queryFn: ({ signal }) => api.list(signal),
  enabled: computed(() => props.workflowId === 'new'),
});
watch(names.data, (data) => {
  if (props.workflowId !== 'new' || draft.value.name !== 'Untitled-01') return;
  const maximum = Math.max(
    0,
    ...(data?.items ?? []).map((item) =>
      /^Untitled-\d+$/.test(item.name) ? Number(item.name.slice(9)) : 0,
    ),
  );
  draft.value.name = `Untitled-${String(maximum + 1).padStart(2, '0')}`;
});
const dirty = computed(() => JSON.stringify(draft.value) !== baseline.value);
const issues = computed(() => graphIssues(draft.value.graph));
const validationAttempted = ref(false);
const publicationError = shallowRef<ApiError>();
provide(workflowValidationAttemptKey, readonly(validationAttempted));
const selectedOwnerPath = ref<string[]>([]),
  configInvalid = ref(false),
  busy = ref(false),
  inputOpen = ref(false),
  loadError = ref<unknown>();
const inputs = ref<{ key: string; value: unknown }[]>([]),
  invocationKey = ref(crypto.randomUUID());
const definition = useQuery({
  queryKey: computed(() => ['workflow', props.workflowId]),
  enabled: computed(() => props.workflowId !== 'new' && revision.value === 0),
  queryFn: ({ signal }) => api.get(props.workflowId, signal),
  refetchOnWindowFocus: false,
  staleTime: Infinity,
});
const catalogue = useQuery({
  queryKey: ['workflow-metadata'],
  queryFn: ({ signal }) => metadata.catalogue(signal),
});
const actions = useQuery({
  queryKey: ['workflow-actions-catalogue'],
  queryFn: ({ signal }) => api.actions(signal),
  enabled: computed(
    () => draft.value.trigger.kind === 'action' && !!draft.value.trigger.config['actionId'],
  ),
});
const sourceTrigger = computed(() =>
  resolveActionTrigger(draft.value.trigger, actions.data.value?.items ?? []),
);
watch(
  () => props.workflowId,
  (value) => {
    if (value === id.value) return;
    id.value = value === 'new' ? crypto.randomUUID() : value;
    revision.value = 0;
    published.value = null;
    active.value = false;
    activationPending.value = false;
    validationAttempted.value = false;
    publicationError.value = undefined;
    configInvalid.value = false;
    selectedOwnerPath.value = [];
    loadError.value = undefined;
    baseline.value = '';
    draft.value = {
      format_version: 1,
      name: 'Untitled-01',
      trigger: initialTrigger(),
      graph: emptyGraph(),
    };
  },
);
watch(
  definition.data,
  (value) => {
    if (!value || revision.value !== 0) return;
    try {
      draft.value = definitionSchema.parse(value.draft);
      function automaticVersions(graph: WorkflowGraph) {
        for (const node of graph.nodes) {
          if (['update', 'delete', 'restore', 'relate', 'unrelate'].includes(node.kind))
            delete node.config['expectedVersion'];
          if (node.body) automaticVersions(node.body);
        }
      }
      automaticVersions(draft.value.graph);
      const event = draft.value.trigger.config['event'];
      if (event && typeof event === 'object' && !Array.isArray(event))
        draft.value.trigger.config['event'] = { ...event, field_mode: 'any' };
      revision.value = value.revision;
      published.value = value.publishedVersionId;
      active.value = value.active;
      baseline.value = JSON.stringify(draft.value);
      if (typeof route.query['actionId'] === 'string') {
        draft.value.trigger = {
          kind: 'action',
          object_key: null,
          config: {
            enabled: draft.value.trigger.config['enabled'] !== false,
            actionId: route.query['actionId'],
          },
        };
      }
    } catch (error) {
      loadError.value = error;
    }
  },
  { immediate: true },
);
const loopScope = computed(() => {
  let enclosing: ReferenceOption[] = [];
  let previousLabel = '';
  let current = draft.value.graph;
  let type: ValueType | undefined;
  let depth = 0;
  for (const nodeId of selectedOwnerPath.value) {
    const owner = current.nodes.find((node) => node.id === nodeId);
    if (!owner?.body) break;
    const items = owner.config['items'];
    const references = referenceOptions(
      availableSources(current, nodeId),
      catalogue.data.value?.objects ?? [],
      depth > 0,
      sourceTrigger.value,
      type,
      labels,
      enclosing,
    );
    enclosing = parentLoopReferences(references, previousLabel);
    previousLabel = owner.label;
    try {
      type = workflowValueType(items, references);
    } catch {
      type = undefined;
    }
    current = owner.body;
    depth++;
  }
  return { type, enclosing };
});
async function save(publish = false) {
  if (busy.value || activationPending.value || loadError.value) return;
  validationAttempted.value = true;
  if (configInvalid.value) {
    notices.error(translateUi('automationsCheckTheValuesInTheSelectedStep'));
    return;
  }
  if (publish && issues.value.length) {
    notices.error(issues.value.join('\n'));
    return;
  }
  busy.value = true;
  const workflowId = id.value;
  let publishing = false;
  try {
    draft.value.trigger = publicationTrigger(draft.value.trigger, session.user.value?.id);
    const snapshot = cloneJson(draft.value);
    const saved = await api.save(workflowId, revision.value, snapshot);
    activationUpdated(saved);
    if (id.value === workflowId) {
      if (draft.value.name === snapshot.name) draft.value.name = saved.name;
      baseline.value = JSON.stringify({ ...snapshot, name: saved.name });
    }
    cache.setQueryData(['workflow', workflowId], saved);
    if (publish) {
      publishing = true;
      const result = await api.publish(workflowId, saved.revision);
      publishing = false;
      if (id.value === workflowId) publicationError.value = undefined;
      activationUpdated(result);
      cache.setQueryData(['workflow', workflowId], result);
      await cache.invalidateQueries({ queryKey: ['record-actions'] });
    }
    await cache.invalidateQueries({ queryKey: ['workflows'] });
    notices.success();
    if (id.value === workflowId && (props.workflowId === 'new' || route.query['actionId']))
      await router.replace({ name: routeNames.workflowEditor, params: { workflowId } });
  } catch (error) {
    if (publishing && id.value === workflowId && error instanceof ApiError && error.status === 422)
      publicationError.value = error;
    else notices.error(error);
  } finally {
    busy.value = false;
  }
}
const parents = computed(() =>
  String(route.query['parents'] ?? '')
    .split(',')
    .filter(Boolean),
);
async function navigateWorkflow(workflowId: string, back = false) {
  const ancestry = back ? parents.value.slice(0, -1) : [...parents.value, id.value];
  if (dirty.value || !revision.value) await save();
  if (dirty.value || !revision.value) return;
  await router.push({
    name: routeNames.workflowEditor,
    params: { workflowId },
    query: { parents: ancestry.join(',') || undefined },
  });
}
async function editAction(actionId: string) {
  await save();
  if (dirty.value || !revision.value) return;
  await router.push({
    name: routeNames.workflowActionEditor,
    params: { actionId },
    query: { workflowId: id.value },
  });
}
async function invoke() {
  if (busy.value || activationPending.value || !published.value || !active.value) return;
  if (
    inputs.value.some((row) => !row.key.trim()) ||
    new Set(inputs.value.map((row) => row.key)).size !== inputs.value.length
  ) {
    notices.error(translateUi('automationsEnterUniqueInputParameterNames'));
    return;
  }
  const literal: [string, unknown][] = [];
  const bindings: [string, WorkflowBinding][] = [];
  for (const { key, value } of inputs.value) {
    const binding = workflowBinding(value);
    if (binding) {
      const error = bindingError(binding, []);
      if (error) {
        notices.error(error);
        return;
      }
      bindings.push([key, binding]);
    } else literal.push([key, value]);
  }
  busy.value = true;
  try {
    await api.invoke(
      id.value,
      invocationKey.value,
      Object.fromEntries(literal),
      Object.fromEntries(bindings),
    );
    inputOpen.value = false;
    invocationKey.value = crypto.randomUUID();
    await cache.invalidateQueries({ queryKey: ['workflow-runs'] });
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
useDraftUnloadGuard(() => dirty.value);
onBeforeRouteLeave(
  () =>
    !dirty.value ||
    window.confirm(translateUi('automationsTheDraftContainsUnsavedChangesLeaveThe')),
);
onBeforeRouteUpdate(
  (to) =>
    to.params['workflowId'] === id.value ||
    !dirty.value ||
    window.confirm(translateUi('automationsLeaveTheEditorWithoutSaving')),
);
const vFocus = {
  mounted: (element: HTMLElement) => {
    const input = element instanceof HTMLInputElement ? element : element.querySelector('input');
    input?.focus();
    input?.select();
  },
};
const labels = useLabels();
const { t } = labels;
</script>
<template>
  <div class="page workflow-page">
    <PageHeader
      :title="uiText('automationsAutomationEditor')"
      :breadcrumbs="[
        { label: t('settings'), to: { name: routeNames.settings } },
        { label: uiText('workflows'), to: { name: routeNames.workflows } },
      ]"
      ><template #actions>
        <UButton
          v-if="parents.length"
          icon="i-tabler-arrow-left"
          variant="ghost"
          @click="navigateWorkflow(parents[parents.length - 1]!, true)"
          >{{ t('workflowCallBack') }}</UButton
        >
        <div class="workflow-title">
          <UInput
            v-if="editingName"
            v-model="draft.name"
            v-focus
            :aria-label="uiText('automationsAutomationName')"
            maxlength="120"
            :ui="{ base: 'text-xl font-semibold' }"
            @blur="editingName = false"
            @keydown.enter="editingName = false"
          />
          <UButton
            v-else
            class="text-left text-xl font-semibold"
            color="neutral"
            variant="link"
            :ui="{ base: 'p-0 justify-start' }"
            :aria-label="uiText('automationsRename')"
            @click="editingName = true"
          >
            {{ draft.name || uiText('automationsUntitled') }}
          </UButton>
          <span class="text-xs text-muted">{{
            dirty
              ? uiText('automationsUnsavedChanges')
              : uiText('automationsSavedRevisionValue1', revision)
          }}</span>
        </div>
        <WorkflowActivationSwitch
          :key="id"
          :workflow="activation"
          :disabled="busy || !!loadError"
          @updated="activationUpdated"
          @pending="activationPending = $event"
        />
        <UButton
          color="neutral"
          variant="outline"
          :disabled="busy || activationPending || !!loadError"
          @click="save()"
          >{{ uiText('automationsSaveDraft') }}</UButton
        >
        <UButton
          :loading="busy"
          :disabled="busy || activationPending || !!loadError"
          @click="save(true)"
          >{{ uiText('publish') }}</UButton
        >
        <UButton
          color="neutral"
          variant="outline"
          :disabled="
            !published || !active || busy || activationPending || draft.trigger.kind !== 'action'
          "
          @click="inputOpen = true"
          >{{ uiText('automationsRun') }}</UButton
        >
      </template></PageHeader
    >
    <LoadingState v-if="props.workflowId !== 'new' && definition.isPending.value" />
    <ErrorState
      v-else-if="definition.error.value || loadError"
      :error="definition.error.value || loadError"
      @retry="definition.refetch"
    />
    <template v-else>
      <UTabs
        v-model="tab"
        class="workflow-tabs"
        :content="false"
        variant="link"
        :aria-label="uiText('workflowCallTarget')"
        :items="[
          { label: uiText('automationsEditor'), value: 'editor' },
          { label: uiText('automationsRunHistory'), value: 'history' },
        ]"
      />
      <div v-if="tab === 'history'" class="workflow-history" role="tabpanel">
        <WorkflowHistory v-if="revision" :workflow-id="id" />
        <p v-else class="p-6 text-muted">
          {{ uiText('automationsSaveTheAutomationToViewItsRun') }}
        </p>
      </div>
      <template v-else>
        <div
          v-if="publicationError"
          class="workflow-validation mb-3 rounded-lg border border-error/30 bg-error/5 p-3 text-sm"
          role="alert"
        >
          <p class="font-medium">{{ uiText('workflowPublicationFailed') }}</p>
          <p class="mt-1 whitespace-pre-wrap">{{ publicErrorDescription(publicationError) }}</p>
        </div>
        <div
          v-if="validationAttempted && issues.length"
          class="workflow-validation mb-3 rounded-lg border border-error/30 bg-error/5 p-3 text-sm"
          role="alert"
        >
          <p class="font-medium">{{ uiText('automationsFixTheseIssuesBeforePublishing') }}</p>
          <ul class="mt-1 list-disc pl-5">
            <li v-for="issue in issues" :key="issue">{{ issue }}</li>
          </ul>
        </div>
        <WorkflowCanvas v-model="draft.graph" @selection="selectedOwnerPath = $event"
          ><template #configuration="{ node, sources, ownerPath, viewId, configure }"
            ><WorkflowTriggerSettings
              v-if="node.kind === 'trigger' && !ownerPath.length"
              :trigger="draft.trigger"
              :objects="catalogue.data.value?.objects ?? []"
              :workflow-id="id"
              @change="draft.trigger = $event"
              @invalid="configInvalid = $event"
              @action="editAction" />
            <WorkflowNodeConfig
              v-else
              :key="viewId"
              :workflow-id="id"
              @open-workflow="navigateWorkflow"
              :node="node"
              :sources="sources"
              :objects="catalogue.data.value?.objects ?? []"
              :nested="ownerPath.length > 0"
              :trigger="sourceTrigger"
              :item-type="loopScope.type"
              :enclosing="loopScope.enclosing"
              @change="configure"
              @invalid="configInvalid = $event" /></template
        ></WorkflowCanvas>
      </template>
    </template>
    <UModal
      v-model:open="inputOpen"
      :title="uiText('automationsRunPublishedVersion')"
      :dismissible="!busy"
      ><template #body>
        <p class="mb-4 text-sm text-muted">
          {{ uiText('automationsTheRunUsesTheLastPublishedWorkflow') }}
        </p>
        <div
          v-for="(row, index) in inputs"
          :key="index"
          class="mb-3 rounded border border-default p-3"
        >
          <UFormField class="text-xs" :label="uiText('workflowCallInputName')">
            <UInput v-model="row.key" class="my-2 w-full" /> </UFormField
          ><WorkflowValue v-model="row.value" :sources="[]" :label="uiText('value')" /><UButton
            class="mt-2"
            color="error"
            variant="link"
            size="xs"
            @click="inputs.splice(index, 1)"
          >
            {{ uiText('delete') }}
          </UButton>
        </div>
        <UButton color="neutral" variant="outline" @click="inputs.push({ key: '', value: '' })">{{
          uiText('workflowCallAddInput')
        }}</UButton> </template
      ><template #footer
        ><UButton :loading="busy" @click="invoke">{{ uiText('automationsRun') }}</UButton></template
      ></UModal
    >
  </div>
</template>

<style scoped>
.workflow-page {
  height: 100%;
  width: 100%;
  max-width: none;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 20px 24px;
}
.workflow-page > :deep(header) {
  flex-shrink: 0;
  margin-bottom: 12px;
}
.workflow-page > :deep(.page-actions) {
  flex-shrink: 0;
}
.workflow-title {
  flex: 1;
  min-width: 160px;
  display: grid;
  gap: 4px;
}
.workflow-tabs {
  flex-shrink: 0;
  margin-bottom: 12px;
}
.workflow-history {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.workflow-validation {
  flex-shrink: 0;
  max-height: 160px;
  overflow-y: auto;
}
details {
  max-height: 120px;
  overflow: auto;
  flex-shrink: 0;
}
@media (max-width: 1023px) {
  .workflow-page {
    padding: 12px;
  }
}
</style>
