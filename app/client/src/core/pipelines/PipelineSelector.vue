<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import PipelineStageStrip from './PipelineStageStrip.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { requireInjection } from '@core/runtime/injection';
import { pipelinesPort } from './pipelines-api';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  modelValue?: string;
  initialStageKey?: string;
  disabled?: boolean;
}>();
const emit = defineEmits<{
  'update:modelValue': [id: string];
  ready: [values: Record<string, string>];
}>();
const api = requireInjection(pipelinesPort);
const config = useQuery({
  queryKey: computed(() => ['pipelines', props.metadata.key]),
  queryFn: ({ signal }) => api.list(props.metadata.key, signal),
});
const options = computed(
  () =>
    config.data.value?.pipelines
      .filter((model) => selectableModel(model))
      .map((model) => ({
        label: model.name,
        type: 'checkbox' as const,
        checked: selected.value === model.id,
        onSelect: () => emit('update:modelValue', model.id),
      })) ?? [],
);
const selected = computed(
  () =>
    props.modelValue ??
    config.data.value?.pipelines.find((model) => model.isDefault && selectableModel(model))?.id ??
    config.data.value?.pipelines.find((model) => selectableModel(model))?.id,
);
function selectableModel(model: { active: boolean; stages: { role: string; key: string }[] }) {
  return (
    model.active &&
    (!props.initialStageKey ||
      model.stages.some((stage) => stage.role === 'start' && stage.key === props.initialStageKey))
  );
}
const model = computed(() =>
  config.data.value?.pipelines.find((item) => item.id === selected.value),
);
const start = computed(() => model.value?.stages.find((stage) => stage.role === 'start'));
watch(
  [config.data, selected],
  ([data, id]) => {
    const model = data?.pipelines.find((model) => model.id === id);
    const start = model?.stages.find((stage) => stage.role === 'start');
    if (data?.statusField && model && start)
      emit('ready', { [data.pipelineField]: model.id, [data.statusField]: start.key });
  },
  { immediate: true },
);
</script>
<template>
  <ErrorState v-if="config.error.value" :error="config.error.value" @retry="config.refetch()" />
  <PipelineStageStrip
    v-else-if="model && start"
    :pipeline="model"
    :current-stage-id="start.id"
    :selectable-stage-ids="[]"
  >
    <template #heading>
      <UDropdownMenu :items="options">
        <UButton
          color="neutral"
          variant="link"
          size="sm"
          :ui="{ base: 'p-0 focus-visible:outline-1' }"
          type="button"
          class="pipeline-model-selector"
          :aria-label="uiText('pipelinesRecordPipeline')"
          :disabled="disabled || config.isPending.value"
        >
          <strong class="truncate">{{ model.name }}</strong
          ><AppIcon name="chevron-down" :size="16" />
        </UButton>
      </UDropdownMenu>
    </template>
  </PipelineStageStrip>
</template>
<style scoped>
.pipeline-model-selector {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
  cursor: pointer;
  padding: 0;
  font-size: inherit;
  text-align: left;
}
.pipeline-model-selector:enabled:hover {
  color: var(--primary);
}
.pipeline-model-selector:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 4px;
  border-radius: 2px;
}
</style>
