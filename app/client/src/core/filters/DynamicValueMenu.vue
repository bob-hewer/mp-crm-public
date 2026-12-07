<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import { useQueries } from '@tanstack/vue-query';
import ExpressionInput from '@core/ui/ExpressionInput.vue';
import excelCatalogue from '@resources/calculations/excel-functions.json';
import { formulaFunctions } from '@core/formulas/expression-parser';
import ExpressionSourceList from '@core/ui/ExpressionSourceList.vue';
import type { RelationDescriptor, FieldDescriptor } from '@core/metadata/contracts';
import { fieldReferenceTarget } from '@core/metadata/field-reference';
import type { ConditionMetadata, ConditionSourceField } from './condition-types';
import { metadataPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { conditionRelation, conditionTypes } from './condition-types';
import { contextLabels, type DynamicValue } from './dynamic-value';
const uiText = useUiText();
const props = defineProps<{
  metadata: ConditionMetadata;
  field: FieldDescriptor;
  operator: string;
  value?: DynamicValue;
  sourceFields?: ConditionSourceField[];
  contextOnly?: boolean;
  fxLabel?: string;
  search?: string;
}>();
const emit = defineEmits<{ change: [value: DynamicValue | undefined]; 'toggle-expression': [] }>();
const labels = useLabels();
const api = requireInjection(metadataPort);

const membership = computed(() => ['in', 'not_in'].includes(props.operator));
const targets = computed(() => [
  ...new Set(
    props.metadata.relations
      .filter(
        (r) =>
          props.metadata.fields.some((field) => field.key === r.field && field.api.read) &&
          (r.cardinality === 'one' || membership.value),
      )
      .flatMap((r) => r.relatedObjects.filter((key) => key !== props.metadata.key)),
  ),
]);
const related = useQueries({
  queries: computed(() =>
    targets.value.map((key) => ({
      queryKey: ['metadata', 'object', key],
      enabled: true,
      queryFn: ({ signal }: { signal: AbortSignal }) => api.object(key, signal),
    })),
  ),
});
function compatible(
  field: FieldDescriptor,
  object: ConditionMetadata,
  via?: RelationDescriptor,
): boolean {
  if (!field.api.read || field.storage === 'virtual') return false;
  if (Boolean(fieldReferenceTarget(field)) !== Boolean(fieldReferenceTarget(props.field)))
    return false;
  const sourceRelation = conditionRelation(object, field);
  const leftRelation = conditionRelation(props.metadata, props.field);
  const collection = Boolean(
    via?.cardinality === 'many' ||
    sourceRelation?.cardinality === 'many' ||
    conditionTypes.get(field.resultType)?.collection ||
    object.collections?.includes(field.key),
  );
  // has/not_has compare an element of a multi-relation with a scalar reference.
  if (collection !== membership.value) return false;
  if (leftRelation)
    return Boolean(
      sourceRelation &&
      sourceRelation.relatedObjects.every((key) => leftRelation.relatedObjects.includes(key)),
    );
  if (sourceRelation) return false;
  return conditionTypes.compatible(
    props.field.resultType,
    field.resultType,
    membership.value && !object.collections?.includes(field.key),
  );
}
const functions = [
  ...Object.keys(formulaFunctions).filter((name) => name !== 'elapsedSeconds'),
  ...excelCatalogue.sqlBindings,
];
const catalogue = computed(() => {
  const sources: { label: string; value: string; insertion: string }[] = [];
  const presets: { label: string; value: string; dynamic: DynamicValue }[] = [];
  function preset(label: string, dynamic: DynamicValue) {
    presets.push({ label, value: JSON.stringify(dynamic), dynamic });
  }
  const type = props.field.resultType;
  const contexts = !props.metadata.filterCapabilities?.localFieldsOnly;
  if (contexts && !membership.value && (type === 'date' || type === 'datetime')) {
    const key = type === 'date' ? 'current_date' : 'current_datetime';
    preset(key === 'current_date' ? labels.t('today') : contextLabels[key], {
      $context: key,
      timeZone: labels.timeZone.value,
    });
    if (['eq', 'ne'].includes(props.operator))
      preset(contextLabels.current_year, {
        $context: 'current_year',
        timeZone: labels.timeZone.value,
      });
  }
  const relation = conditionRelation(props.metadata, props.field);
  if (contexts && !membership.value && relation?.relatedObjects.includes('User'))
    preset(contextLabels.current_user, { $context: 'current_user' });
  if (
    contexts &&
    !membership.value &&
    !fieldReferenceTarget(props.field) &&
    relation?.relatedObjects.includes(props.metadata.key)
  )
    preset(contextLabels.current_record, { $context: 'current_record' });
  function add(label: string, path: string) {
    const key = 'currentRecord.values.' + path;
    sources.push({ label, value: key, insertion: 'ref(' + JSON.stringify(key) + ')' });
    if (props.contextOnly) preset(label, { $field: path, $scope: 'record' });
  }
  for (const field of props.metadata.fields) {
    if (compatible(field, props.metadata))
      add(
        props.metadata.labels?.[field.key] ?? labels.field(props.metadata.key, field.key),
        field.key,
      );
  }
  for (const endpoint of props.metadata.relations) {
    const root = props.metadata.fields.find((item) => item.key === endpoint.field);
    if (!root?.api.read || (endpoint.cardinality === 'many' && !membership.value)) continue;
    for (const key of endpoint.relatedObjects) {
      if (key === props.metadata.key) continue;
      const object = related.value.find((query) => query.data?.key === key)?.data;
      if (!object) continue;
      for (const field of object.fields) {
        if (!compatible(field, object, endpoint)) continue;
        const path = endpoint.field + '.' + field.key;
        const label = [
          labels.field(props.metadata.key, endpoint.field),
          ...(endpoint.relatedObjects.length > 1 ? [labels.entity(key)] : []),
          labels.field(key, field.key),
        ].join(' → ');
        if (endpoint.relatedObjects.length > 1)
          preset(label, { $field: path, $object: key, $scope: 'record' });
        else add(label, path);
      }
    }
  }
  for (const field of relation ? [] : (props.sourceFields ?? [])) {
    if (
      field.type &&
      conditionTypes.compatible(type, field.type, membership.value) &&
      Boolean(conditionTypes.get(field.type)?.collection) === membership.value
    )
      preset(field.label, { $field: field.value });
  }
  return { sources, presets };
});
const expression = computed(() => {
  if (!props.value) return '';
  if ('$expr' in props.value) return props.value.$expr;
  return '$field' in props.value
    ? 'ref(' + JSON.stringify('currentRecord.values.' + props.value.$field) + ')'
    : '';
});
</script>
<template>
  <ExpressionSourceList
    v-if="contextOnly && catalogue.presets.length"
    :items="catalogue.presets"
    :search="search"
    @select="emit('change', $event.dynamic)"
  />
  <ExpressionInput
    v-else-if="!contextOnly"
    raw
    tagged
    :fx-label="fxLabel"
    @toggle-expression="emit('toggle-expression')"
    :model-value="expression"
    :choices="catalogue.sources"
    :functions="functions"
    :label="uiText('automationsExpression')"
    @update:model-value="emit('change', { $expr: $event })"
  >
    <template #context="{ search }"
      ><ExpressionSourceList
        v-if="catalogue.presets.length"
        :items="catalogue.presets"
        :search="search"
        @select="emit('change', $event.dynamic)"
    /></template>
  </ExpressionInput>
</template>
