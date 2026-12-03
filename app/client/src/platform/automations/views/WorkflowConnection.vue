<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { BaseEdge, EdgeLabelRenderer, type GraphNode } from '@vue-flow/core';
import AppIcon from '@core/ui/AppIcon.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { connectionPath } from '../application/connection-path';
const uiText = useUiText();
const props = defineProps<{
  id?: string;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourceNode: GraphNode;
  targetNode?: GraphNode | null;
  markerEnd?: string;
  canInsert?: boolean;
  canRemove?: boolean;
  returning?: boolean;
  alwaysShowActions?: boolean;
}>();
const emit = defineEmits<{ remove: []; insert: [] }>();
const hovered = ref(false);
let hideTimer: ReturnType<typeof setTimeout> | undefined;
function showActions() {
  clearTimeout(hideTimer);
  hovered.value = true;
}
function hideActions() {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    hovered.value = false;
  }, 120);
}
onBeforeUnmount(() => clearTimeout(hideTimer));
const root = ref<SVGGElement>();
const midpoint = ref({ x: 0, y: 0 });
function positionDelete() {
  const curve = root.value?.querySelector<SVGPathElement>('.vue-flow__edge-path');
  if (curve) {
    // Return paths can share a lane. Keep each insertion control on its own output segment.
    const point = curve.getPointAtLength(
      props.returning ? Math.min(28, curve.getTotalLength() / 2) : curve.getTotalLength() / 2,
    );
    midpoint.value = { x: point.x, y: point.y };
  }
}
onMounted(positionDelete);
const bounds = (node: GraphNode) => ({
  x: node.computedPosition.x,
  y: node.computedPosition.y,
  width: node.dimensions.width,
  height: node.dimensions.height,
});
const path = computed(() =>
  connectionPath({
    ...props,
    targetPosition: props.returning ? 'left' : 'top',
    sourceBounds: bounds(props.sourceNode),
    targetBounds: props.targetNode ? bounds(props.targetNode) : undefined,
  }),
);
watch(path, positionDelete, { flush: 'post' });
</script>
<template>
  <g ref="root" class="workflow-connection" @mouseenter="showActions" @mouseleave="hideActions">
    <BaseEdge
      :id="id"
      :path="path"
      :marker-end="markerEnd"
      :interaction-width="28"
      :style="{
        strokeWidth: 2,
        ...(returning ? { stroke: '#8b5cf6', strokeDasharray: '6 4' } : {}),
      }"
    />
    <EdgeLabelRenderer v-if="id && (canInsert || canRemove)">
      <div
        class="connection-actions nodrag nopan"
        :data-edge-controls="id"
        :style="{ transform: `translate(${midpoint.x}px, ${midpoint.y}px) translate(-50%, -50%)` }"
        :class="{ visible: hovered || alwaysShowActions || returning }"
        @mouseenter="showActions"
        @mouseleave="hideActions"
      >
        <UButton
          v-if="canInsert"
          type="button"
          :aria-label="uiText('automationsInsertStep')"
          :title="uiText('automationsInsertStepOnThisConnection')"
          color="neutral"
          variant="outline"
          size="xs"
          class="nodrag nopan m-0.5 size-8 justify-center"
          @click.stop="emit('insert')"
          @pointerdown.stop
          ><AppIcon name="plus" :size="16"
        /></UButton>
        <UButton
          v-if="canRemove"
          type="button"
          :aria-label="uiText('automationsDeleteConnection')"
          color="error"
          variant="outline"
          size="xs"
          class="nodrag nopan m-0.5 size-8 justify-center"
          @click.stop="emit('remove')"
          @pointerdown.stop
        >
          <AppIcon name="trash" :size="16" />
        </UButton>
      </div>
    </EdgeLabelRenderer>
  </g>
</template>
<style scoped>
.connection-actions {
  position: absolute;
  display: flex;
  z-index: 1;
  opacity: 0;
  pointer-events: none;
}
.connection-actions.visible,
.connection-actions:focus-within {
  opacity: 1;
  pointer-events: all;
}
</style>
