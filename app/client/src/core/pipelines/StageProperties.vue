<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import ColorPicker from '@core/ui/ColorPicker.vue';
import { stageRoles } from './pipeline-editing';
import type { PipelineStage } from './pipelines-api';
import { computed } from 'vue';
const uiText = useUiText();
const props = defineProps<{
  stage: PipelineStage;
  stages: PipelineStage[];
}>();
const emit = defineEmits<{ 'update:stages': [stages: PipelineStage[]] }>();
function update(values: Partial<PipelineStage>) {
  emit(
    'update:stages',
    props.stages.map((stage) => {
      if (stage.id === props.stage.id) return { ...stage, ...values };
      if (values.role && values.role !== 'normal' && stage.role === values.role)
        return { ...stage, role: props.stage.role };
      return stage;
    }),
  );
}
const roles = computed(() =>
  (Object.keys(stageRoles) as PipelineStage['role'][])
    .filter((role) => role !== 'normal' || props.stage.role === 'normal')
    .map((value) => ({ value, label: stageRoles[value] })),
);
</script>
<template>
  <UFormField :label="uiText('pipelinesStageName')">
    <UInput
      :model-value="stage.label"
      @update:model-value="update({ label: String($event) })"
      maxlength="120"
    />
  </UFormField>
  <div class="flex items-center gap-2 text-sm">
    {{ uiText('pipelinesStageColor')
    }}<ColorPicker
      :model-value="stage.color"
      @update:model-value="update({ color: $event })"
      :label="uiText('pipelinesStageColor')"
    />
  </div>
  <UFormField :label="uiText('pipelinesStageRole')">
    <USelect
      :model-value="stage.role"
      :items="roles"
      @update:model-value="update({ role: $event })"
    />
  </UFormField>
</template>
