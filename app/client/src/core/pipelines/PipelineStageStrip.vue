<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { colorForeground } from '@core/ui/color-palette';
import type { Pipeline } from './pipelines-api';
const uiText = useUiText();

const props = defineProps<{
  pipeline: Pipeline;
  currentStageId: string;
  selectableStageIds: readonly string[];
  disabled?: boolean;
}>();
const emit = defineEmits<{ choose: [stageId: string] }>();
const root = ref<HTMLElement>();
const width = ref(900);
let observer: ResizeObserver | undefined;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (entry) width.value = entry.contentRect.width;
  });
  if (root.value) observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
const finalStage = computed(() =>
  props.pipeline.stages.find(
    (stage) => stage.id === props.currentStageId && ['success', 'failure'].includes(stage.role),
  ),
);
const stages = computed(() =>
  props.pipeline.stages
    .filter((stage) => !['success', 'failure'].includes(stage.role))
    .sort((a, b) => a.order - b.order),
);
const currentIndex = computed(() =>
  stages.value.findIndex((stage) => stage.id === props.currentStageId),
);
const visible = computed(() => {
  const capacity = Math.max(1, Math.floor((width.value - 88) / 132));
  const start = Math.max(
    0,
    Math.min(currentIndex.value - Math.floor((capacity - 1) / 2), stages.value.length - capacity),
  );
  return stages.value.slice(start, start + capacity);
});
const overflow = computed(() =>
  stages.value.filter(
    (stage) =>
      props.selectableStageIds.includes(stage.id) &&
      !visible.value.some((item) => item.id === stage.id),
  ),
);
const menu = computed(() =>
  overflow.value.map((stage) => ({ label: stage.label, onSelect: () => emit('choose', stage.id) })),
);
function state(id: string) {
  const index = stages.value.findIndex((stage) => stage.id === id);
  return index === currentIndex.value
    ? 'current'
    : index < currentIndex.value
      ? 'completed'
      : 'future';
}
function title(id: string, label: string) {
  if (id === props.currentStageId) return translateUi('pipelinesValue1CurrentStage', label);
  return props.selectableStageIds.includes(id)
    ? label
    : translateUi('pipelinesValue1NoTransitionFromTheCurrentStage', label);
}
</script>

<template>
  <section ref="root" class="pipeline-bar" :aria-label="uiText('pipelinesRecordStages')">
    <div class="pipeline-bar__heading">
      <slot name="heading"
        ><strong class="min-w-0 truncate">{{ pipeline.name }}</strong></slot
      >
      <slot name="actions" />
    </div>
    <div class="pipeline-bar__track">
      <slot name="leading" />
      <div
        v-if="finalStage"
        class="pipeline-bar__final"
        role="status"
        :style="{
          backgroundColor: finalStage.color,
          color: colorForeground(finalStage.color),
        }"
      >
        {{ finalStage.label }}
      </div>
      <div v-else class="pipeline-bar__segments" :class="{ 'is-read-only': disabled }">
        <button
          v-for="stage in visible"
          :key="stage.id"
          type="button"
          class="pipeline-stage"
          :class="`pipeline-stage--${state(stage.id)}`"
          :style="{
            '--stage-color': stage.color,
            '--stage-foreground': colorForeground(stage.color),
          }"
          :disabled="disabled || !selectableStageIds.includes(stage.id)"
          :aria-current="stage.id === currentStageId ? 'step' : undefined"
          :title="title(stage.id, stage.label)"
          @click="emit('choose', stage.id)"
        >
          {{ stage.label }}
        </button>
        <UDropdownMenu v-if="overflow.length" :items="menu">
          <button
            type="button"
            class="pipeline-stage pipeline-stage--menu"
            :aria-label="uiText('pipelinesAvailableTransitions')"
            :disabled="disabled"
          >
            <AppIcon name="route" :size="18" /><AppIcon name="chevron-down" :size="14" />
          </button>
        </UDropdownMenu>
      </div>
    </div>
  </section>
</template>

<style scoped>
.pipeline-bar {
  width: 100%;
  min-width: 0;
  padding: 16px 16px 12px;
  border-top: 1px solid var(--border);
}
.pipeline-bar__heading {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: center;
  margin-bottom: 12px;
  flex-wrap: wrap;
  font-size: 13px;
}
.pipeline-bar__track {
  display: flex;
  gap: 8px;
  align-items: center;
}
.pipeline-bar__segments {
  --arrow-width: 6px;
  display: flex;
  gap: 0;
  flex: 1;
  min-width: 0;
  overflow: hidden;
}
.pipeline-bar__final {
  flex: 1;
  min-width: 0;
  min-height: 30px;
  padding: 5px 20px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 600;
  line-height: 20px;
  text-align: center;
  overflow-wrap: anywhere;
}
.pipeline-stage {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  min-height: 30px;
  margin: 0;
  padding: 5px 20px;
  overflow: hidden;
  border: 0;
  border-radius: 0;
  color: var(--muted);
  background-color: color-mix(in srgb, var(--muted) 12%, transparent);
  clip-path: polygon(
    0 0,
    calc(100% - var(--arrow-width)) 0,
    100% 50%,
    calc(100% - var(--arrow-width)) 100%,
    0 100%,
    var(--arrow-width) 50%
  );
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  text-align: center;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition:
    background-color 0.18s ease-in-out,
    color 0.18s ease-in-out;
}
.pipeline-stage:first-child {
  clip-path: polygon(
    0 0,
    calc(100% - var(--arrow-width)) 0,
    100% 50%,
    calc(100% - var(--arrow-width)) 100%,
    0 100%
  );
  border-radius: 6px 0 0 6px;
}
.pipeline-stage:last-child {
  clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%, var(--arrow-width) 50%);
  border-radius: 0 6px 6px 0;
}
.pipeline-stage:only-child {
  clip-path: none;
  border-radius: 6px;
}
.pipeline-stage--completed,
.pipeline-stage--current {
  color: var(--stage-foreground);
  background-color: var(--stage-color);
}
.pipeline-stage--current {
  font-weight: 600;
}
.pipeline-bar__segments:not(.is-read-only)
  .pipeline-stage--future:has(~ .pipeline-stage--future:enabled:hover) {
  color: color-mix(in srgb, var(--stage-color) 85%, var(--foreground));
  background-color: color-mix(in srgb, var(--stage-color) 20%, transparent);
}
.pipeline-stage--future:enabled:hover {
  color: color-mix(in srgb, var(--stage-color) 90%, var(--foreground));
  background-color: color-mix(in srgb, var(--stage-color) 28%, transparent);
}
.pipeline-stage--completed:enabled:hover {
  background-color: color-mix(in srgb, var(--stage-color) 97%, white);
}
.pipeline-stage:enabled {
  cursor: pointer;
}
.pipeline-stage:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}
.pipeline-stage:disabled {
  cursor: default;
  opacity: 1;
}
.pipeline-stage--menu {
  flex: 0 0 64px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding-inline: 14px 8px;
}
</style>
