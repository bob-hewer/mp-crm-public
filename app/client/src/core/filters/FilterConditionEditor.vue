<script setup lang="ts" generic="TBinding = never">
import { translateUi } from '@core/i18n/ui-text';

import { initialFilterOperator, newFilterRow } from './filter-draft';
import { computed, ref } from 'vue';
import ExpressionInput from '@core/ui/ExpressionInput.vue';
import type { ExpressionMenuItem } from '@core/ui/expression-menu';
import { expressionSourceText } from '@core/formulas/expression-source';
import { versionedConditionFunctions } from '@core/formulas/local-expression';
import { newConditionExpression } from './dynamic-value';
import { formulaFunctions } from '@core/formulas/expression-parser';
import ExpressionSourcePicker from '@core/ui/ExpressionSourcePicker.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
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
const emit = defineEmits<{ subjectScope: [scope: string] }>();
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
const selectedSubject = computed(() =>
  props.metadata.subjectPicker?.choices.find(
    (item) =>
      item.scope === props.metadata.subjectPicker?.scope && item.field.key === row.value.field,
  ),
);
function reference(key: string) {
  return 'ref(' + JSON.stringify('currentRecord.values.' + key) + ')';
}
const subjectSource = computed(() =>
  row.value.left ? expressionSourceText(row.value.left.$expr) : reference(row.value.field),
);
const subjectOptions = computed(() => props.metadata.subjectPicker?.choices ?? options.value);
const subjectEditorOpen = ref(false);
const subjectActions = computed<ExpressionMenuItem[]>(() => {
  if (!props.metadata.subjectPicker) return [];
  const actions: ExpressionMenuItem[] = [
    {
      label: labels.t('expressionEditSource'),
      icon: 'i-tabler-math-function',
      onSelect: () => (subjectEditorOpen.value = true),
    },
  ];
  if (row.value.left) {
    actions.push({
      label: labels.t('filtersUseFieldValue'),
      onSelect: () => (row.value.left = undefined),
    });
  }
  return actions;
});
const subjectChoices = computed(() =>
  (props.metadata.subjectPicker?.choices ?? [])
    .filter((item) => item.scope === props.metadata.subjectPicker?.scope)
    .map((item) => ({
      value: item.value,
      insertion: reference(item.field.key),
      label: item.label,
      tokenLabel: item.tokenLabel,
    })),
);
const subjectFunctions = computed(() => {
  if (['relation', 'relation_many'].includes(descriptor(row.value.field).resultType)) return [];
  return typeof (
    row.value.left?.$expr ??
    newConditionExpression(
      '',
      descriptor(row.value.field).resultType,
      row.value.op,
      props.metadata.filterCapabilities?.defaultExpressionVersion,
    )
  ) === 'object'
    ? versionedConditionFunctions
    : Object.keys(formulaFunctions).filter((name) => name !== 'elapsedSeconds');
});
function setSubjectSource(source: string) {
  const current = row.value.left?.$expr;
  row.value.left = {
    $expr:
      typeof current === 'object'
        ? { ...current, source }
        : typeof current === 'string'
          ? source
          : newConditionExpression(
              source,
              descriptor(row.value.field).resultType,
              row.value.op,
              props.metadata.filterCapabilities?.defaultExpressionVersion,
            ),
  };
}
const unfinished = new Map<string, FilterDraft<TBinding>>();
function changeSubject(value: string) {
  const choice = props.metadata.subjectPicker?.choices.find((item) => item.value === value);
  const previous = selectedSubject.value;
  if (!choice || choice.value === previous?.value) return;
  if (previous) unfinished.set(previous.value, { ...row.value });
  row.value = { ...(unfinished.get(value) ?? newFilterRow(choice.field)), id: row.value.id };
  emit('subjectScope', choice.scope);
}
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
    :items="subjectOptions"
    :model-value="metadata.subjectPicker ? selectedSubject?.value : row.field"
    :actions="subjectActions"
    :icon="row.left ? 'i-tabler-math-function' : undefined"
    @update:model-value="metadata.subjectPicker ? changeSubject($event) : changedField(row, $event)"
  />
  <UModal
    v-if="metadata.subjectPicker"
    v-model:open="subjectEditorOpen"
    :title="labels.t('expressionEditSource')"
  >
    <template #body>
      <ExpressionInput
        raw
        tagged
        size="md"
        :label="labels.t('field')"
        :accessible-label="labels.t('field')"
        :model-value="subjectSource"
        :choices="subjectChoices"
        :functions="subjectFunctions"
        @update:model-value="setSubjectSource"
      />
    </template>
  </UModal>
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
