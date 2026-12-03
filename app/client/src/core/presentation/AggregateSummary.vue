<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { computed } from 'vue';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import FieldValue from '@core/fields/FieldValue.vue';
import { useLabels } from '@core/i18n/use-labels';
import { aggregateOperations, aggregateResultField, type AggregateChoice } from './aggregate';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  aggregates: (AggregateChoice & { value: string | number | null })[];
  valueOnly?: boolean;
  resultField?: FieldDescriptor;
}>();
const labels = useLabels();
const items = computed(() =>
  props.aggregates.map((aggregate) => {
    const field =
      props.resultField ?? props.metadata.fields.find((field) => field.key === aggregate.field);
    return {
      ...aggregate,
      label: aggregateOperations.find((item) => item.value === aggregate.operation)?.label,
      field: aggregateResultField(aggregate.operation, field),
    };
  }),
);
</script>
<template>
  <div
    :class="valueOnly ? 'contents' : 'grid gap-1 text-xs text-muted text-left'"
    :aria-label="valueOnly ? undefined : uiText('presentationColumnTotals')"
  >
    <div
      v-for="(item, index) in items"
      :key="index"
      :class="valueOnly ? 'contents' : 'flex flex-wrap gap-1'"
    >
      <span v-if="!valueOnly"
        >{{ item.label }} · {{ labels.field(metadata.key, aggregates[index]!.field) }}:</span
      >
      <span v-if="item.value === null"></span>
      <FieldValue v-else-if="item.field" :field="item.field" :value="item.value" />
      <span v-else>{{ item.value }}</span>
    </div>
  </div>
</template>
