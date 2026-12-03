<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { VueFlow, MarkerType, type Connection, type NodeDragEvent } from '@vue-flow/core';
import { Background } from '@vue-flow/background';
import { Controls } from '@vue-flow/controls';
import type { Pipeline } from '@core/pipelines/pipelines-api';
import AppIcon from '@core/ui/AppIcon.vue';
import { Handle, Position } from '@vue-flow/core';
import '@vue-flow/core/dist/style.css';
import '@vue-flow/core/dist/theme-default.css';
import '@vue-flow/controls/dist/style.css';
const props = defineProps<{ pipeline: Pipeline }>();
const canvas = ref<HTMLElement>();
const canvasHeight = ref('50dvh');
let sizeObserver: ResizeObserver | undefined;
function fitViewport() {
  const element = canvas.value;
  if (!element?.getClientRects().length) return;
  const viewport = element.closest<HTMLElement>('.app-content');
  const top = element.getBoundingClientRect().top + (viewport?.scrollTop ?? 0);
  const bottom = viewport
    ? Math.min(window.innerHeight, viewport.getBoundingClientRect().bottom)
    : window.innerHeight;
  const page = element.closest<HTMLElement>('.page');
  const gap = page ? parseFloat(getComputedStyle(page).paddingBottom || '0') : 0;
  canvasHeight.value = `${Math.max(0, bottom - top - gap)}px`;
}
onMounted(() => {
  fitViewport();
  sizeObserver = new ResizeObserver(fitViewport);
  if (canvas.value?.parentElement) sizeObserver.observe(canvas.value.parentElement);
  const viewport = canvas.value?.closest('.app-content');
  if (viewport) sizeObserver.observe(viewport);
  window.addEventListener('resize', fitViewport);
});
onBeforeUnmount(() => {
  sizeObserver?.disconnect();
  window.removeEventListener('resize', fitViewport);
});
const canvasId = `pipeline-${useId()}`;
const emit = defineEmits<{
  stage: [id: string];
  transition: [id: string];
  connect: [from: string, to: string];
  position: [id: string, position: { x: number; y: number }];
}>();
const nodes = computed(() =>
  props.pipeline.stages.map((stage, index) => ({
    id: stage.id,
    type: 'stage',
    data: stage,
    position: stage.position ?? { x: index * 240, y: 80 },
  })),
);
const edges = computed(() =>
  props.pipeline.transitions.map((transition) => ({
    id: transition.id,
    source: transition.fromStageId,
    target: transition.toStageId,
    label: transition.name,
    markerEnd: MarkerType.ArrowClosed,
    style: { stroke: transition.active ? 'var(--primary)' : 'var(--muted)' },
    animated: false,
  })),
);
function connect(connection: Connection) {
  if (
    props.pipeline.stages.some(
      (stage) => stage.id === connection.source && ['success', 'failure'].includes(stage.role),
    )
  )
    return;
  emit('connect', connection.source, connection.target);
}
function moved(event: NodeDragEvent) {
  emit('position', event.node.id, event.node.position);
}
</script>
<template>
  <div ref="canvas" class="pipeline-canvas" :style="{ height: canvasHeight }">
    <VueFlow
      :id="canvasId"
      :nodes="nodes"
      :edges="edges"
      fit-view-on-init
      :delete-key-code="null"
      :min-zoom="0.25"
      :max-zoom="2"
      @connect="connect"
      @node-drag-stop="moved"
      @node-click="emit('stage', $event.node.id)"
      @edge-click="emit('transition', $event.edge.id)"
    >
      <Background :gap="22" :size="1" />
      <Controls position="top-left" :show-interactive="false" :fit-view-params="{ padding: 0.25 }">
        <template #icon-zoom-in><AppIcon name="zoom-in" :size="16" /></template>
        <template #icon-zoom-out><AppIcon name="zoom-out" :size="16" /></template>
        <template #icon-fit-view><AppIcon name="arrows-maximize" :size="16" /></template>
      </Controls>
      <template #node-stage="{ data }">
        <div class="pipeline-node" :style="{ '--stage-color': data.color }">
          <Handle type="target" :position="Position.Left" />
          <AppIcon
            :name="
              data.role === 'success'
                ? 'circle-check'
                : data.role === 'failure'
                  ? 'circle-x'
                  : data.role === 'start'
                    ? 'player-play'
                    : 'circle'
            "
            :size="18"
          />
          <span>{{ data.label }}</span>
          <Handle
            v-if="!['success', 'failure'].includes(data.role)"
            type="source"
            :position="Position.Right"
          />
        </div>
      </template>
    </VueFlow>
  </div>
</template>
<style scoped>
.pipeline-canvas {
  min-height: 16rem;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
}
.pipeline-node {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 168px;
  padding: 16px 20px;
  border: 1px solid color-mix(in srgb, var(--stage-color) 65%, var(--border));
  border-left: 4px solid var(--stage-color);
  border-radius: 12px;
  background: var(--surface);
  color: var(--stage-color);
  box-shadow: 0 3px 12px #00000008;
  font-weight: 600;
}
</style>
