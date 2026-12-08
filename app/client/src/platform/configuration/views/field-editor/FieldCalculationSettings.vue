<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import USelect from '@nuxt/ui/components/Select.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import type { Filter } from '@core/records/contracts';
import { useFieldEditorContext } from '../../application/field-editor-context';
import RollupFilterEditor from './RollupFilterEditor.vue';
import { computed, ref, watch } from 'vue';
import { dynamicRefreshInterval } from '@core/filters/live-condition';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
const uiText = useUiText();
const model = useFieldEditorContext();
const savedPath = computed(() => String(model.calculation.value['path'] ?? ''));
const pendingRelation = ref<string>();
const relation = computed(() => pendingRelation.value ?? savedPath.value.split('.')[0] ?? '');
const relationPaths = computed(() => {
  const items = new Map<string, { value: string; label: string; disabled?: boolean }>();
  for (const path of model.calculationPaths.value) {
    const [value] = path.value.split('.');
    if (value && !items.has(value))
      items.set(value, {
        value,
        label: path.label.split(' → ')[0] ?? value,
      });
  }
  const savedRelation = savedPath.value.split('.')[0];
  if (savedRelation && !items.has(savedRelation)) {
    items.set(savedRelation, { value: savedRelation, label: savedRelation, disabled: true });
  }
  return [...items.values()];
});
const fieldPaths = computed(() => {
  const items: { value: string; label: string; disabled?: boolean }[] = model.calculationPaths.value
    .filter((path) => path.value.startsWith(`${relation.value}.`))
    .map((path) => ({
      value: path.value,
      label: path.label.split(' → ').slice(1).join(' → ') || path.label,
    }));
  if (
    savedPath.value.startsWith(`${relation.value}.`) &&
    !items.some((item) => item.value === savedPath.value)
  ) {
    items.push({ value: savedPath.value, label: savedPath.value, disabled: true });
  }
  return items;
});
const selectedFieldPath = computed(() => (pendingRelation.value ? undefined : savedPath.value));
watch(savedPath, () => {
  pendingRelation.value = undefined;
});
function selectRelation(value: string) {
  if (model.calculationPaths.value.some((path) => path.value === value)) {
    pendingRelation.value = undefined;
    model.setCalculation('path', value);
  } else pendingRelation.value = value;
}
function selectFieldPath(value: string) {
  pendingRelation.value = undefined;
  model.setCalculation('path', value);
}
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
    class="grid gap-4 settings-field-grid"
  >
    <UFormField
      size="md"
      :label="uiText('settingsLookupMode')"
      v-if="model.field.value.type === 'lookup'"
      class="col-span-full"
    >
      <USelect
        class="w-full"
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
    </UFormField>
    <div class="grid gap-2">
      <UFormField :label="model.t('calculationPath')">
        <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="model.inputErrors.value.path">
          <USelectMenu
            :model-value="relation"
            :items="relationPaths"
            value-key="value"
            class="w-full"
            :color="model.inputErrors.value.path ? 'error' : undefined"
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            :placeholder="model.t('calculationPathPlaceholder')"
            @update:model-value="selectRelation"
          />
        </FieldErrorTooltip>
      </UFormField>
      <UFormField v-if="fieldPaths.length" :label="uiText('field')">
        <USelectMenu
          :model-value="selectedFieldPath"
          :items="fieldPaths"
          value-key="value"
          class="w-full"
          :placeholder="uiText('selectValue')"
          @update:model-value="selectFieldPath"
        />
      </UFormField>
    </div>
    <UFormField
      v-if="model.field.value.type === 'rollup'"
      class="grid gap-1.5 text-sm"
      :label="model.t('aggregate')"
    >
      <USelect
        class="w-full"
        :model-value="String(model.calculation.value['aggregate'] ?? 'sum')"
        :items="
          ['count', 'count_distinct', 'sum', 'avg', 'min', 'max'].map((value) => ({
            value,
            label: model.t(`aggregate_${value}`),
          }))
        "
        @update:model-value="model.setCalculation('aggregate', String($event))"
      />
    </UFormField>
    <p v-if="model.calculationResultType.value" class="text-xs text-muted col-span-full">
      {{ model.t('calculationResultType') }}:
      {{ model.t(`fieldType_${model.calculationResultType.value}`) }}
    </p>
    <div v-if="model.field.value.type === 'rollup'" class="col-span-full">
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
