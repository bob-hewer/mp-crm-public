<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { useUiText } from '@core/i18n/ui-text';
import { isTextConditionOperator } from '@core/filters/condition-types';
import { computed } from 'vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import type { Filter } from '@core/records/contracts';
import { conditionOperators } from '@core/filters/condition-types';
import { sourceFieldDescriptor } from '../../application/source-field-descriptor';
import {
  readRollupFilter,
  type RollupFilterField,
  type RollupNode,
} from '../../application/rollup-filter';
const uiText = useUiText();
const props = defineProps<{
  modelValue: string | Filter[];
  fields: readonly RollupFilterField[];
}>();
const emit = defineEmits<{ 'update:modelValue': [value: Filter[]]; validity: [valid: boolean] }>();
function convert(node: RollupNode): Filter {
  if ('logic' in node) return { logic: node.logic, filters: node.children.map(convert) };
  const op = (
    {
      '==': 'eq',
      '!=': 'ne',
      '<': 'lt',
      '<=': 'lte',
      '>': 'gt',
      '>=': 'gte',
      contains: 'contains',
      '!contains': 'not_contains',
      startsWith: 'starts_with',
      '!startsWith': 'not_starts_with',
      endsWith: 'ends_with',
      '!endsWith': 'not_ends_with',
    } as const
  )[
    node.operator as
      | '=='
      | '!='
      | '<'
      | '<='
      | '>'
      | '>='
      | 'contains'
      | '!contains'
      | 'startsWith'
      | '!startsWith'
      | 'endsWith'
      | '!endsWith'
  ];
  if (!op) throw new Error('Unsupported saved rollup predicate');
  if (node.kind === 'null')
    return { field: node.field, op: op === 'ne' ? 'is_not_null' : 'is_null' };
  const value =
    node.kind === 'duration' ||
    (node.kind === 'number' &&
      props.fields.find((field) => field.value === node.field)?.type === 'integer')
      ? Number(node.value)
      : node.kind === 'boolean'
        ? node.value === 'true'
        : node.kind === 'array'
          ? (JSON.parse(node.value) as unknown)
          : node.value;
  if (isTextConditionOperator(op)) {
    if (typeof value !== 'string') throw new Error('Expected text predicate');
    return { field: node.field, op, value };
  }
  return { field: node.field, op, value };
}
const migrated = computed(() => {
  try {
    const filters = Array.isArray(props.modelValue)
      ? props.modelValue
      : props.modelValue.trim()
        ? [convert(readRollupFilter(props.modelValue))]
        : [];
    return { filters, unsupported: false };
  } catch {
    return { filters: [], unsupported: true };
  }
});
const filters = computed(() => migrated.value.filters);
const unsupported = computed(() => migrated.value.unsupported);
const metadata = computed(() => ({
  key: 'rollup',
  relations: [],
  collections: props.fields.filter((field) => field.many).map((field) => field.value),
  labels: Object.fromEntries(props.fields.map((field) => [field.value, field.label])),
  fields: props.fields.map((field) => ({
    ...sourceFieldDescriptor(field.value, { type: field.type, config: field.config }),
    query: { filter: true, sort: false, search: false },
    filterOperators:
      field.many || ['relation', 'relation_many'].includes(field.type)
        ? []
        : conditionOperators(field.type),
  })),
}));
function update(value: Filter[]) {
  emit('update:modelValue', value);
  emit('validity', true);
}
</script>
<template>
  <div class="grid gap-2">
    <span class="text-sm font-medium">{{ uiText('settingsAggregationCriteria') }}</span>
    <div v-if="unsupported" class="text-sm">
      <FieldErrorTooltip
        v-slot="{ describedBy }"
        :error="uiText('settingsRollupRequiresConditions')"
      >
        <UButton
          type="button"
          variant="link"
          aria-invalid="true"
          :aria-describedby="describedBy"
          @click="update([])"
        >
          {{ uiText('clear') }}
        </UButton>
      </FieldErrorTooltip>
    </div>
    <FilterBuilder
      v-else
      class="field-settings-action justify-start"
      :metadata="metadata"
      :model-value="filters"
      @update:model-value="update"
    />
  </div>
</template>
