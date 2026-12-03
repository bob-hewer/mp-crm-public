<script setup lang="ts">
import { computed } from 'vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { useRelatedDisplayRecords, type RelatedDisplayField } from '../related-display-fields';
import RelatedDisplayValue from './RelatedDisplayValue.vue';
const props = defineProps<{
  option: RelatedDisplayField;
  anchor: RecordEnvelope;
  widget?: LayoutWidget;
}>();
const label = computed(() => props.widget?.title || props.option.label);
const records = useRelatedDisplayRecords(
  () => [props.option],
  () => [props.anchor],
  () => true,
);
</script>
<template>
  <RecordFieldShell
    :data-field-key="option.key"
    :data-label-position="option.field.type === 'rich_text' ? 'top' : widget?.labelPosition"
    :data-hide-title="widget?.hideTitle || undefined"
  >
    <div class="record-field-heading">
      <span class="text-sm font-medium" :title="label">{{ label }}</span>
    </div>
    <div class="record-control" :data-field-type="option.field.resultType">
      <span class="min-w-0 grow">
        <RelatedDisplayValue
          control
          :option="option"
          :record="records.get(option.relation.field)?.get(anchor.id)"
        />
      </span>
    </div>
  </RecordFieldShell>
</template>
