<script setup lang="ts" generic="TBinding = never">
import { translateUi } from '@core/i18n/ui-text';

import { initialFilterOperator } from './filter-draft';
import { computed } from 'vue';
import ExpressionSourcePicker from '@core/ui/ExpressionSourcePicker.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import type { ConditionMetadata, ConditionSourceField } from './condition-types';
import { useLabels } from '@core/i18n/use-labels';
import type { FilterDraft, FilterValueSlot } from './filter-draft';
import type { VNodeChild } from 'vue';
import ConditionValue from './ConditionValue.vue';
import { conditionOperatorLabel } from './condition-types';
const props = defineProps<{
  metadata: ConditionMetadata;
  sourceFields?: ConditionSourceField[];
}>();
const row = defineModel<FilterDraft<TBinding>>({ required: true });
defineSlots<{ value?: (props: FilterValueSlot<TBinding>) => VNodeChild }>();
const labels = useLabels();
const fields = computed(() =>
  props.metadata.fields.filter(
    (field) =>
      field.filterOperators.length &&
      !props.metadata.relations.some(
        (relation) =>
          relation.field === field.key && relation.sharedTags && !relation.relatedObjects.length,
      ),
  ),
);
const options = computed(() =>
  fields.value.map((field) => ({
    label:
      props.metadata.labels?.[field.key] ??
      (props.metadata.relations.some(
        (relation) => relation.field === field.key && relation.sharedTags,
      )
        ? translateUi('relationDisplayTags')
        : labels.field(props.metadata.key, field.key)),
    value: field.key,
  })),
);
function descriptor(key: string) {
  return fields.value.find((field) => field.key === key)!;
}
function operators(key: string) {
  const field = descriptor(key);
  return field.filterOperators.map((value) => ({
    value,
    label: conditionOperatorLabel(field.resultType, value),
  }));
}
function changedField(row: FilterDraft<TBinding>, raw: unknown) {
  row.field = String(raw);
  row.op = initialFilterOperator(descriptor(row.field).filterOperators);
  row.sourceField = undefined;
  row.dynamic = undefined;
  row.binding = undefined;
  row.input = descriptor(row.field).resultType === 'boolean' ? false : '';
}
function changeOperator(row: FilterDraft<TBinding>, value: unknown) {
  if (!descriptor(row.field).filterOperators.includes(String(value))) return;
  row.op = String(value) as FilterDraft['op'];
  row.sourceField = undefined;
  row.dynamic = undefined;
  row.binding = undefined;
  row.input =
    ['eq', 'ne'].includes(row.op) && descriptor(row.field).resultType === 'boolean' ? false : '';
}
function updateRow(value: FilterDraft<TBinding>) {
  row.value = value;
}
</script>
<template>
  <ExpressionSourcePicker
    :placeholder="labels.t('field')"
    :items="options"
    :model-value="row.field"
    @update:model-value="changedField(row, $event)"
  />
  <USelect
    :items="operators(row.field)"
    :model-value="row.op"
    @update:model-value="changeOperator(row, $event)"
  />
  <slot
    v-if="!['is_null', 'is_not_null'].includes(row.op)"
    name="value"
    :row="row"
    :field="descriptor(row.field)"
    :metadata="metadata"
    :update="updateRow"
  >
    <ConditionValue
      :key="row.field"
      v-model="row"
      :metadata="metadata"
      :field="descriptor(row.field)"
      :source-fields="sourceFields"
    />
  </slot>
  <span v-else />
</template>
