<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { Handle, Position } from '@vue-flow/core';
import AppIcon from '@core/ui/AppIcon.vue';
import { nodeIcons, nodeLabels, type WorkflowNode } from '../application/graph';
const uiText = useUiText();
defineProps<{ data: WorkflowNode; selected?: boolean; scopeLabel?: string }>();
const emit = defineEmits<{ iterate: [] }>();
</script>
<template>
  <div
    class="workflow-node"
    :class="[{ 'workflow-node--selected': selected }, `workflow-node--${data.kind}`]"
  >
    <Handle v-if="data.kind !== 'trigger'" type="target" :position="Position.Top" />
    <span
      v-if="scopeLabel"
      class="workflow-node__scope"
      :title="uiText('automationsInLoopValue1', scopeLabel)"
      >{{ uiText('automationsInLoop') }} {{ scopeLabel }}</span
    >
    <div class="workflow-node__icon"><AppIcon :name="nodeIcons[data.kind]" :size="19" /></div>
    <div>
      <small>{{ nodeLabels[data.kind] }}</small
      ><strong>{{ data.label }}</strong>
    </div>
    <template v-if="data.kind === 'condition'">
      <span class="workflow-node__branch workflow-node__branch--yes">{{ uiText('yes') }}</span>
      <span class="workflow-node__branch workflow-node__branch--no">{{ uiText('no') }}</span>
      <Handle id="true" type="source" :position="Position.Bottom" :style="{ left: '25%' }" />
      <Handle id="false" type="source" :position="Position.Bottom" :style="{ left: '75%' }" />
    </template>
    <template v-else-if="data.kind === 'foreach'">
      <Handle id="return" type="target" :position="Position.Left" />
      <span class="workflow-node__return">{{ uiText('automationsReturn') }}</span>
      <button
        type="button"
        class="workflow-node__add nodrag nopan"
        :aria-label="uiText('automationsAddLoopStep')"
        :title="uiText('automationsAddAStepAtTheBeginningOf')"
        @click.stop="emit('iterate')"
      >
        <AppIcon name="plus" :size="14" />
      </button>
      <span class="workflow-node__branch workflow-node__branch--each">{{
        uiText('automationsEachItem')
      }}</span>
      <span class="workflow-node__branch workflow-node__branch--done">{{
        uiText('automationsAfterLoop')
      }}</span>
      <Handle id="each" type="source" :position="Position.Bottom" :style="{ left: '25%' }" />
      <Handle id="next" type="source" :position="Position.Bottom" :style="{ left: '75%' }" />
    </template>
    <Handle
      v-else-if="data.kind === 'end' && scopeLabel"
      id="next"
      type="source"
      :position="Position.Bottom"
      :connectable="false"
    />
    <Handle v-else-if="data.kind !== 'end'" id="next" type="source" :position="Position.Bottom" />
  </div>
</template>
<style scoped>
:deep(.vue-flow__handle) {
  width: 14px;
  height: 14px;
  border: 3px solid var(--ui-bg);
}
:deep(.vue-flow__handle::before) {
  content: '';
  position: absolute;
  inset: -5px;
  border-radius: 50%;
}

.workflow-node {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  width: 236px;
  min-height: 76px;
  padding: 15px;
  border: 1px solid var(--ui-border);
  border-radius: 12px;
  background: var(--ui-bg);
  box-shadow: 0 3px 10px #00000008;
}
.workflow-node--selected {
  outline: 2px solid var(--ui-primary);
  outline-offset: 3px;
}
.workflow-node__icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 9px;
  background: #eef2ff;
  color: #6366f1;
}
.workflow-node--trigger .workflow-node__icon {
  background: #fff7ed;
  color: #ea580c;
}
.workflow-node--condition .workflow-node__icon {
  background: #f5f3ff;
  color: #8b5cf6;
}
.workflow-node--end .workflow-node__icon {
  background: #ecfdf5;
  color: #059669;
}
.workflow-node small {
  display: block;
  color: var(--ui-text-muted);
  font-size: 10px;
  margin-bottom: 4px;
}
.workflow-node strong {
  display: block;
  max-width: 155px;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  font-weight: 600;
}
.workflow-node--condition,
.workflow-node--foreach {
  padding-bottom: 30px;
}
.workflow-node--foreach {
  border-color: #a78bfa;
}
.workflow-node--foreach .workflow-node__icon {
  color: #7c3aed;
  background: #f5f3ff;
}
.workflow-node__scope {
  position: absolute;
  top: -18px;
  left: 6px;
  max-width: 224px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 9px;
  color: #7c3aed;
}
.workflow-node__return {
  position: absolute;
  left: -8px;
  top: calc(50% - 16px);
  transform: translateX(-100%);
  font-size: 9px;
  color: #7c3aed;
}
.workflow-node__add {
  position: absolute;
  right: 5px;
  top: 5px;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  color: #7c3aed;
  cursor: pointer;
}
.workflow-node__add:hover,
.workflow-node__add:focus-visible {
  background: #f5f3ff;
  outline: 1px solid #a78bfa;
}
.workflow-node__branch {
  position: absolute;
  bottom: 6px;
  font-size: 9px;
  color: var(--ui-text-muted);
}
.workflow-node__branch--yes {
  left: 23%;
}
.workflow-node__branch--no {
  left: 73%;
}
.workflow-node__branch--each {
  left: 25%;
  transform: translateX(-50%);
}
.workflow-node__branch--done {
  left: 75%;
  transform: translateX(-50%);
}
</style>
