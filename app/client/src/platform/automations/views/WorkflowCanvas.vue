<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef, watch, type ComponentPublicInstance } from 'vue';
import { Feedback } from '@dnd-kit/dom';
import { VueFlow, useVueFlow, MarkerType, type Connection, type Edge } from '@vue-flow/core';
import { Background } from '@vue-flow/background';
import { Controls } from '@vue-flow/controls';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { usePointerDrag } from '@core/ui/use-pointer-drag';
import { cloneJson } from '@core/value/clone-json';
import WorkflowConnection from './WorkflowConnection.vue';
import WorkflowNodeView from './WorkflowNode.vue';
import { taskNodePresets, taskPresetConfig } from '../application/task-node-presets';
import {
  availableSources,
  emptyGraph,
  nodeLabels,
  nodeIcons,
  type WorkflowGraph,
  type WorkflowNode,
  type NodeKind,
} from '../application/graph';
import {
  projectWorkflow,
  workflowViewId,
  workflowScope,
  insertWorkflowNode,
  connectWorkflowNodes,
  removeWorkflowNode,
  removeWorkflowEdge,
  updateWorkflowNode,
  arrangeWorkflow,
  type WorkflowCanvasNode,
  type WorkflowCanvasEdge,
  type WorkflowInsertion,
  type WorkflowEdit,
} from '../application/canvas-graph';
import '@vue-flow/core/dist/style.css';
import '@vue-flow/core/dist/theme-default.css';
import '@vue-flow/controls/dist/style.css';
const uiText = useUiText();

const props = defineProps<{ modelValue: WorkflowGraph }>();
const emit = defineEmits<{
  'update:modelValue': [graph: WorkflowGraph];
  selection: [ownerPath: string[]];
}>();
interface CanvasNode {
  id: string;
  type: string;
  position: WorkflowNode['position'];
  data: WorkflowCanvasNode;
}
const current = shallowRef(cloneJson(props.modelValue));
const nodes = shallowRef<CanvasNode[]>([]);
const edges = shallowRef<Edge<WorkflowCanvasEdge>[]>([]);
const selectedId = ref<string | undefined>(
  props.modelValue.nodes.find((node) => node.kind === 'trigger')?.id,
);
const scopePath = ref<string[]>([]);
const insertion = ref<WorkflowInsertion>();
const message = ref('');
const projection = computed(() => projectWorkflow(current.value));
const { screenToFlowCoordinate, fitView, dimensions, onNodesInitialized } = useVueFlow();
let fitNewNode = false;
onNodesInitialized(() => {
  if (!fitNewNode) return;
  fitNewNode = false;
  void fitView({ padding: 0.2, maxZoom: 1 });
});
watch(
  () => [dimensions.value.width, dimensions.value.height],
  () => {
    void fitView({ padding: 0.2, maxZoom: 1 });
  },
);
function synchronize(graph: WorkflowGraph) {
  current.value = graph;
  const view = projectWorkflow(graph);
  nodes.value = view.nodes.map((node) => ({
    id: node.id,
    type: 'workflow',
    position: node.position,
    data: node,
  }));
  edges.value = view.edges.map((edge) => ({
    ...edge,
    data: edge,
    type: 'workflow',
    markerEnd: MarkerType.ArrowClosed,
    updatable: false,
  }));
  if (selectedId.value && !nodes.value.some((node) => node.id === selectedId.value))
    selectedId.value = undefined;
  if (
    !view.scopes.some(
      (scope) => JSON.stringify(scope.ownerPath) === JSON.stringify(scopePath.value),
    )
  )
    scopePath.value = [];
}
watch(
  () => props.modelValue,
  (graph) => synchronize(cloneJson(graph)),
  { immediate: true },
);
function apply(result: WorkflowEdit): boolean {
  message.value = result.error ?? '';
  if (result.error) return false;
  synchronize(result.graph);
  emit('update:modelValue', result.graph);
  return true;
}
const selected = computed(() => nodes.value.find((node) => node.id === selectedId.value));
watch(
  () => selected.value?.id,
  () => emit('selection', selected.value?.data.ownerPath ?? []),
  { immediate: true },
);
const sources = computed(() => {
  if (!selected.value) return [];
  const scope = workflowScope(current.value, selected.value.data.ownerPath);
  return scope ? availableSources(scope, selected.value.data.node.id) : [];
});
function select(id: string) {
  selectedId.value = id;
  scopePath.value = selected.value?.data.ownerPath ?? [];
  insertion.value = undefined;
  message.value = '';
}
function configure(config: Record<string, unknown>) {
  if (selectedId.value) apply(updateWorkflowNode(current.value, selectedId.value, { config }));
}
function rename(label: string) {
  if (selectedId.value) apply(updateWorkflowNode(current.value, selectedId.value, { label }));
}
function connect(connection: Connection) {
  apply(connectWorkflowNodes(current.value, connection));
}
function removeEdge(id: string) {
  apply(removeWorkflowEdge(current.value, id));
}
function insertOn(edge: WorkflowCanvasEdge) {
  if (!edge.insertion) return;
  insertion.value = edge.insertion;
  scopePath.value = [...edge.insertion.ownerPath];
  selectedId.value = undefined;
  message.value = '';
}
function insertInLoop(id: string) {
  const edge = projection.value.edges.find(
    (item) => item.source === id && item.sourceHandle === 'each',
  );
  if (edge) insertOn(edge);
}
const scopeKey = computed({
  get: () => JSON.stringify(scopePath.value),
  set(value: string) {
    scopePath.value = JSON.parse(value) as string[];
    insertion.value = undefined;
  },
});
const scopeLabel = computed(
  () =>
    projection.value.scopes.find((scope) => JSON.stringify(scope.ownerPath) === scopeKey.value)
      ?.label ?? translateUi('automationsMainWorkflow'),
);
const insertionLabel = computed(() => {
  const point = insertion.value;
  if (!point) return '';
  const source = workflowScope(current.value, point.ownerPath)?.nodes.find(
    (node) => node.id === point.source,
  );
  if (point.ownerPath.length && source?.kind === 'trigger')
    return translateUi('automationsStartOfEachIteration');
  const branch = point.port === 'true' ? 'yes' : point.port === 'false' ? 'no' : undefined;
  const continuation = source?.kind === 'foreach' ? 'automationsAfterLoop' : 'automationsNextStep';
  return `${source?.label ?? uiText('automationsStep')} · ${uiText(branch ?? continuation)}`;
});
interface PaletteItem {
  id: string;
  kind: NodeKind;
  label: string;
  icon: string;
  preset?: (typeof taskNodePresets)[number];
}
const ordinary = (kinds: Exclude<NodeKind, 'trigger'>[]): PaletteItem[] =>
  kinds.map((kind) => ({ id: kind, kind, label: nodeLabels[kind], icon: nodeIcons[kind] }));
const palette = [
  {
    get label() {
      return translateUi('records');
    },
    items: ordinary(['create', 'read', 'update']),
  },
  {
    get label() {
      return translateUi('tasksWorkspace');
    },
    items: taskNodePresets.map((preset) => ({ ...preset, preset })),
  },
  {
    get label() {
      return translateUi('relations');
    },
    items: ordinary(['relate', 'unrelate']),
  },
  {
    get label() {
      return translateUi('permissionDelete');
    },
    items: ordinary(['delete', 'restore']),
  },
  {
    get label() {
      return translateUi('automationsHumanInput');
    },
    items: ordinary(['approval', 'form']),
  },
  {
    get label() {
      return translateUi('automationsFlowControl');
    },
    items: ordinary(['condition', 'foreach', 'call']),
  },
  {
    get label() {
      return translateUi('automationsUtilities');
    },
    items: ordinary(['http', 'end']),
  },
];
function add(item: PaletteItem, position?: WorkflowNode['position']) {
  const scope = workflowScope(current.value, scopePath.value) ?? emptyGraph();
  const offset = projection.value.scopes.find(
    (value) => JSON.stringify(value.ownerPath) === scopeKey.value,
  )?.offset ?? { x: 0, y: 0 };
  const source = insertion.value
    ? scope.nodes.find((node) => node.id === insertion.value?.source)
    : undefined;
  const oldTarget = insertion.value
    ? scope.edges.find(
        (edge) => edge.source === insertion.value?.source && edge.port === insertion.value.port,
      )?.target
    : undefined;
  const target = scope.nodes.find((node) => node.id === oldTarget);
  const placement = position
    ? { x: position.x - offset.x, y: position.y - offset.y }
    : source
      ? {
          x:
            target?.position.x ??
            source.position.x +
              (insertion.value?.port === 'true'
                ? -320
                : insertion.value?.port === 'false'
                  ? 320
                  : 0),
          y: source.position.y + 160,
        }
      : { x: 600, y: 100 + scope.nodes.length * 100 };
  const id = `node_${crypto.randomUUID().replaceAll('-', '')}`;
  const node: WorkflowNode = {
    id,
    kind: item.kind,
    label: item.label,
    position: placement,
    config: item.preset
      ? taskPresetConfig(item.preset.kind)
      : item.kind === 'condition'
        ? { operator: 'equals', left: null, right: null }
        : item.kind === 'approval' || item.kind === 'form'
          ? { title: item.label, fields: [] }
          : item.kind === 'read'
            ? { limit: 50 }
            : {},
    ...(item.kind === 'foreach' ? { body: emptyGraph() } : {}),
  };
  fitNewNode = !position;
  if (apply(insertWorkflowNode(current.value, scopePath.value, node, insertion.value))) {
    selectedId.value = workflowViewId(scopePath.value, id);
    insertion.value = undefined;
  }
}
const canvas = ref<HTMLElement>();
const paletteDrag = usePointerDrag(
  (_event, id) => {
    const target = canvas.value;
    const item = palette.flatMap((group) => group.items).find((entry) => entry.id === id);
    if (!target || !item) return;
    return {
      accepts(event) {
        const hit = target.ownerDocument.elementFromPoint(event.clientX, event.clientY);
        return target.contains(hit);
      },
      finish(release) {
        if (release) add(item, screenToFlowCoordinate({ x: release.clientX, y: release.clientY }));
      },
    };
  },
  'any',
  { plugins: [Feedback.configure({ feedback: 'clone', dropAnimation: null })] },
);
function bindPaletteItem(id: string, value: Element | ComponentPublicInstance | null) {
  paletteDrag.bind(id, value instanceof Element ? value : (value?.$el ?? null));
}
function remove() {
  if (selectedId.value) apply(removeWorkflowNode(current.value, selectedId.value));
}
function move(node: { id: string; position: WorkflowNode['position'] }) {
  apply(updateWorkflowNode(current.value, node.id, { position: node.position }));
}
function arrange() {
  apply({ graph: arrangeWorkflow(current.value) });
  void fitView({ padding: 0.2, maxZoom: 1 });
}
</script>
<template>
  <div class="workflow-editor">
    <aside class="workflow-palette">
      <h3>{{ uiText('automationsAddStep') }}</h3>
      <p>{{ uiText('automationsDragOntoTheDiagramOrClickOn') }}</p>
      <UFormField class="workflow-scope-picker" :label="uiText('automationsAddTo')">
        <USelect
          v-model="scopeKey"
          :aria-label="uiText('automationsNewStepScope')"
          :items="
            projection.scopes.map((scope) => ({
              value: JSON.stringify(scope.ownerPath),
              label: scope.ownerPath.length
                ? uiText('automationsLoopValue1', scope.label)
                : scope.label,
            }))
          "
        />
      </UFormField>
      <div v-if="insertion" class="workflow-insertion" role="status">
        <strong>{{ uiText('automationsInsertOnConnection') }}</strong
        ><span>{{ insertionLabel }}</span>
        <UButton color="neutral" variant="link" size="xs" @click="insertion = undefined">{{
          uiText('automationsCancelInsertion')
        }}</UButton>
      </div>
      <template v-for="group in palette" :key="group.label">
        <h4>{{ group.label }}</h4>
        <UButton
          v-for="item in group.items"
          :key="item.id"
          :ref="(element) => bindPaletteItem(item.id, element)"
          color="neutral"
          variant="ghost"
          size="sm"
          class="workflow-palette-item"
          @click="add(item)"
        >
          <AppIcon :name="item.icon" :size="15" /><span>{{ item.label }}</span>
        </UButton>
      </template>
    </aside>
    <div ref="canvas" class="workflow-canvas">
      <VueFlow
        v-model:nodes="nodes"
        v-model:edges="edges"
        fit-view-on-init
        :max-zoom="1.25"
        :delete-key-code="null"
        @connect="connect"
        @node-click="select($event.node.id)"
        @node-drag-stop="move($event.node)"
        @edge-double-click="removeEdge($event.edge.id)"
      >
        <template #edge-workflow="edgeProps">
          <WorkflowConnection
            v-bind="edgeProps"
            :can-insert="!!edgeProps.data?.insertion"
            :can-remove="edgeProps.data?.role === 'edge' || edgeProps.data?.role === 'entry'"
            :returning="edgeProps.data?.role === 'return' || edgeProps.data?.role === 'empty'"
            :always-show-actions="edgeProps.data?.role === 'empty'"
            @remove="removeEdge(edgeProps.id)"
            @insert="insertOn(edgeProps.data)"
          />
        </template>
        <template #connection-line="connectionProps"
          ><WorkflowConnection v-bind="connectionProps"
        /></template>
        <template #node-workflow="nodeProps">
          <WorkflowNodeView
            :data="nodeProps.data.node"
            :selected="selectedId === nodeProps.id"
            :scope-label="nodeProps.data.ownerPath.length ? nodeProps.data.scopeLabel : undefined"
            @iterate="insertInLoop(nodeProps.id)"
          />
        </template>
        <Background :gap="20" :size="1" pattern-color="#cbd5e1" />
        <Controls>
          <template #icon-zoom-in><AppIcon name="zoom-in" :size="16" /></template>
          <template #icon-zoom-out><AppIcon name="zoom-out" :size="16" /></template>
          <template #icon-fit-view><AppIcon name="arrows-maximize" :size="16" /></template>
          <template #icon-lock><AppIcon name="lock" :size="16" /></template>
          <template #icon-unlock><AppIcon name="lock-open" :size="16" /></template>
        </Controls>
      </VueFlow>
      <UButton
        class="workflow-arrange"
        color="neutral"
        variant="outline"
        size="sm"
        @click="arrange"
        >{{ uiText('automationsArrange') }}</UButton
      >
      <div v-if="message" class="workflow-message" role="alert">{{ message }}</div>
      <div class="workflow-hint">
        {{ scopePath.length ? uiText('automationsScopeValue1', scopeLabel) : ''
        }}{{ uiText('automationsTheDottedLineReturnsToTheNext') }}
      </div>
    </div>
    <aside v-if="selected" class="workflow-inspector">
      <div class="flex items-center justify-between">
        <h3>{{ nodeLabels[selected.data.node.kind] }}</h3>
        <UButton
          color="neutral"
          variant="ghost"
          size="xs"
          :aria-label="uiText('automationsCloseSettings')"
          @click="selectedId = undefined"
          ><AppIcon name="x" :size="16"
        /></UButton>
      </div>
      <p class="workflow-membership">
        {{
          selected.data.ownerPath.length
            ? uiText('automationsInLoopValue1', selected.data.scopeLabel)
            : uiText('automationsMainWorkflow')
        }}
      </p>
      <UFormField :label="uiText('label')">
        <UInput
          :model-value="selected.data.node.label"
          @update:model-value="rename(String($event))"
        />
      </UFormField>
      <slot
        name="configuration"
        :node="selected.data.node"
        :sources="sources"
        :owner-path="selected.data.ownerPath"
        :view-id="selected.id"
        :configure="configure"
      />
      <UButton
        v-if="selected.data.node.kind === 'foreach'"
        color="neutral"
        variant="outline"
        size="sm"
        class="my-3"
        @click="insertInLoop(selected.id)"
        ><AppIcon name="plus" :size="15" />{{ uiText('automationsAddLoopStep') }}</UButton
      >
      <UButton
        v-if="selected.data.node.kind !== 'trigger'"
        color="error"
        variant="ghost"
        size="sm"
        @click="remove"
        >{{
          selected.data.node.kind === 'foreach'
            ? uiText('automationsDeleteLoopAndItsSteps')
            : uiText('automationsDeleteStep')
        }}</UButton
      >
    </aside>
  </div>
</template>
<style scoped>
.workflow-editor {
  display: flex;
  flex: 1;
  min-height: 0;
  position: relative;
  border: 1px solid var(--ui-border);
  border-radius: 12px;
  overflow: hidden;
}
.workflow-palette,
.workflow-inspector {
  flex-shrink: 0;
  background: var(--ui-bg);
  padding: 18px 12px;
  overflow-y: auto;
}
.workflow-palette {
  width: 220px;
  border-right: 1px solid var(--ui-border);
}
.workflow-inspector {
  --workflow-inspector-width: 720px;
  width: var(--workflow-inspector-width);
  max-width: 100%;
  border-left: 1px solid var(--ui-border);
}
.workflow-palette-item {
  display: flex;
  width: 100%;
  justify-content: flex-start;
  gap: 8px;
  cursor: grab;
  touch-action: none;
  text-align: left;
  white-space: nowrap;
}
.workflow-palette-item > :first-child {
  flex-shrink: 0;
}
.workflow-palette-item span {
  white-space: nowrap;
}
h3 {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 6px;
}
h4 {
  font-size: 11px;
  font-weight: 600;
  margin: 20px 0 7px;
}
p {
  font-size: 11px;
  color: var(--ui-text-muted);
  margin-bottom: 14px;
}
.workflow-canvas {
  position: relative;
  flex: 1;
  min-width: 0;
  background: var(--ui-bg-muted);
}
.workflow-canvas :deep(.vue-flow__controls-button) {
  color: var(--ui-text);
  background-color: var(--ui-bg);
  border-bottom-color: var(--ui-border);
}
.workflow-canvas :deep(.vue-flow__controls-button:hover:not(:disabled)) {
  background-color: var(--ui-bg-elevated);
}
.workflow-arrange {
  position: absolute;
  top: 14px;
  right: 14px;
}
.workflow-hint {
  position: absolute;
  bottom: 18px;
  right: 15px;
  left: 60px;
  font-size: 10px;
  color: var(--ui-text-muted);
  text-align: right;
  pointer-events: none;
}
.workflow-message {
  position: absolute;
  left: 14px;
  right: 14px;
  top: 58px;
  padding: 10px 14px;
  font-size: 12px;
  border: 1px solid var(--ui-border-accented);
  border-radius: 8px;
  background: var(--ui-bg);
}
label {
  display: grid;
  gap: 7px;
  font-size: 11px;
  margin: 20px 0;
}
.workflow-scope-picker {
  margin: 14px 0;
}
.workflow-scope-picker :deep(button) {
  width: 100%;
  min-width: 0;
}
.workflow-insertion {
  display: grid;
  gap: 5px;
  padding: 9px;
  border-radius: 7px;
  background: var(--ui-bg-accented);
  font-size: 11px;
}
.workflow-insertion span {
  overflow-wrap: anywhere;
}
.workflow-insertion button {
  justify-content: flex-start;
  padding: 0;
}
.workflow-membership {
  margin-top: 7px;
  overflow-wrap: anywhere;
}
@media (max-width: 1400px) {
  .workflow-inspector {
    position: absolute;
    z-index: 10;
    right: 0;
    top: 0;
    bottom: 0;
    width: min(var(--workflow-inspector-width), calc(100% - 220px));
    box-shadow: -4px 0 16px #0001;
  }
}
@media (max-width: 700px) {
  .workflow-inspector {
    width: min(var(--workflow-inspector-width), 100%);
  }
}
</style>
