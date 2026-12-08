<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { validWipLimits, type WipLimits, type PipelineStage } from './pipelines-api';
const uiText = useUiText();

const props = defineProps<{
  target: WipLimits & Pick<PipelineStage, 'countsTowardWip' | 'countsTowardBoardWip'>;
  stages?: PipelineStage[];
}>();
const emit = defineEmits<{
  change: [values: Partial<typeof props.target>];
  'update:stages': [stages: PipelineStage[]];
}>();
function limitError(key: keyof WipLimits) {
  return validWipLimits({ [key]: props.target[key] })
    ? undefined
    : translateUi('pipelinesEnterAPositiveIntegerOrLeaveBlank');
}
function include(id: string, enabled: boolean) {
  emit(
    'update:stages',
    (props.stages ?? []).map((stage) =>
      stage.id === id ? { ...stage, countsTowardBoardWip: enabled } : stage,
    ),
  );
}
</script>
<template>
  <fieldset class="grid gap-3">
    <legend class="mb-2 text-sm font-medium">
      {{ stages ? uiText('settingsBoardWIPLimits') : uiText('pipelinesColumnWIPLimit') }}
    </legend>
    <div class="grid gap-2 settings-field-grid">
      <UFormField :label="uiText('total')">
        <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="limitError('wipLimit')">
          <NumericInput
            min="1"
            step="1"
            :placeholder="uiText('pipelinesUnlimited')"
            :model-value="String(target.wipLimit ?? '')"
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            @update:model-value="
              emit('change', { wipLimit: $event === '' ? null : Number($event) })
            "
          />
        </FieldErrorTooltip>
      </UFormField>
      <UFormField :label="uiText('pipelinesPerAssignee')">
        <FieldErrorTooltip
          v-slot="{ invalid, describedBy }"
          :error="limitError('wipLimitPerPerformer')"
        >
          <NumericInput
            min="1"
            step="1"
            :placeholder="uiText('pipelinesUnlimited')"
            :model-value="String(target.wipLimitPerPerformer ?? '')"
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            @update:model-value="
              emit('change', { wipLimitPerPerformer: $event === '' ? null : Number($event) })
            "
          />
        </FieldErrorTooltip>
      </UFormField>
    </div>
    <fieldset v-if="stages?.length" class="grid gap-1">
      <legend class="mb-1 text-sm">{{ uiText('pipelinesColumnsIncludedInBoardLimits') }}</legend>
      <UCheckbox
        v-for="stage in stages"
        :key="stage.id"
        :label="stage.label"
        :model-value="stage.countsTowardBoardWip ?? false"
        @update:model-value="include(stage.id, $event === true)"
      />
    </fieldset>
    <template v-if="!stages">
      <UCheckbox
        :label="uiText('pipelinesIncludeInBoardWIP')"
        :model-value="target.countsTowardBoardWip ?? false"
        @update:model-value="emit('change', { countsTowardBoardWip: $event === true })"
      />
      <UCheckbox
        :label="uiText('pipelinesCountTowardTheAssigneeSTotalWIP')"
        :model-value="target.countsTowardWip ?? false"
        @update:model-value="emit('change', { countsTowardWip: $event === true })"
      />
    </template>
  </fieldset>
</template>
