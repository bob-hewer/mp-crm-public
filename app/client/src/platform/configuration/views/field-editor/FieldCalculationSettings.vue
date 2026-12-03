<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import ExpressionSourcePicker from '@core/ui/ExpressionSourcePicker.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import type { Filter } from '@core/records/contracts';
import { useFieldEditorContext } from '../../application/field-editor-context';
import RollupFilterEditor from './RollupFilterEditor.vue';
import { computed } from 'vue';
import { dynamicRefreshInterval } from '@core/filters/live-condition';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
const uiText = useUiText();
const model = useFieldEditorContext();
function updateFilters(filters: Filter[]) {
  model.setCalculation('filter', filters);
  if (dynamicRefreshInterval(filters)) model.field.value.storage = 'virtual';
}
const savedFilters = computed(() => (model.calculation.value['filter'] ?? '') as string | Filter[]);
function setMode(mode: string) {
  model.setCalculation('mode', mode);
  if (mode !== 'sync') model.field.value.storage = 'column';
}
</script>
<template>
  <fieldset
    v-if="model.derived.value"
    :disabled="!model.canEdit('config.calculation')"
    class="grid gap-4 sm:grid-cols-2"
  >
    <label v-if="model.field.value.type === 'lookup'" class="grid gap-1.5 text-sm sm:col-span-2">
      <span class="font-medium">{{ uiText('settingsLookupMode') }}</span>
      <USelect
        :model-value="String(model.calculation.value['mode'] ?? 'sync')"
        :items="[
          { value: 'sync', label: uiText('settingsSynchronize') },
          { value: 'copy_once', label: uiText('settingsCopyOnce') },
          { value: 'copy_on_relation_change', label: uiText('settingsCopyWhenTheRelationChanges') },
        ]"
        @update:model-value="setMode(String($event))"
      />
      <span class="text-xs text-muted">{{
        uiText('settingsChangingTheModeDoesNotRefreshExisting')
      }}</span>
    </label>
    <label class="grid gap-1.5 text-sm">
      <span class="font-medium">{{ model.t('calculationPath') }}</span>
      <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="model.inputErrors.value.path">
        <ExpressionSourcePicker
          :model-value="String(model.calculation.value['path'] ?? '')"
          :items="[...model.calculationPaths.value]"
          :color="model.inputErrors.value.path ? 'error' : undefined"
          :aria-invalid="invalid || undefined"
          :aria-describedby="describedBy"
          :placeholder="model.t('calculationPathPlaceholder')"
          @update:model-value="model.setCalculation('path', String($event))"
        />
      </FieldErrorTooltip>
    </label>
    <label v-if="model.field.value.type === 'rollup'" class="grid gap-1.5 text-sm">
      <span class="font-medium">{{ model.t('aggregate') }}</span>
      <USelect
        :model-value="String(model.calculation.value['aggregate'] ?? 'sum')"
        :items="
          ['count', 'count_distinct', 'sum', 'avg', 'min', 'max'].map((value) => ({
            value,
            label: model.t(`aggregate_${value}`),
          }))
        "
        @update:model-value="model.setCalculation('aggregate', String($event))"
      />
    </label>
    <p v-if="model.calculationResultType.value" class="text-xs text-muted sm:col-span-2">
      {{ model.t('calculationResultType') }}:
      {{ model.t(`fieldType_${model.calculationResultType.value}`) }}
    </p>
    <div v-if="model.field.value.type === 'rollup'" class="sm:col-span-2">
      <FieldErrorTooltip :error="model.inputErrors.value.filter">
        <RollupFilterEditor
          :key="String(model.calculation.value['path'] ?? '')"
          :model-value="savedFilters"
          :fields="model.calculationFilterFields.value"
          @update:model-value="updateFilters"
          @validity="model.calculationFilterValid.value = $event"
        />
      </FieldErrorTooltip>
    </div>
  </fieldset>
</template>
