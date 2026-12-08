<script setup lang="ts">
import { computed } from 'vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import FieldTheme from '@core/fields/FieldTheme.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import type { RelatedDisplayField } from '../related-display-fields';
import RelatedDisplayValue from './RelatedDisplayValue.vue';
const props = defineProps<{
  option: RelatedDisplayField;
  record?: RecordEnvelope;
  widget?: LayoutWidget;
}>();
const label = computed(() => props.widget?.title || props.option.label);
const horizontal = computed(
  () =>
    props.option.field.type !== 'rich_text' &&
    (props.widget?.height === 0.5 || props.widget?.labelPosition === 'left'),
);
</script>
<template>
  <FieldTheme size="sm">
    <UFormField
      :as="RecordFieldShell"
      :label="widget?.hideTitle ? undefined : label"
      :orientation="horizontal ? 'horizontal' : 'vertical'"
      size="sm"
      :ui="{
        wrapper: 'record-field-heading',
        container: 'record-field-body mt-0 min-w-0',
        label: 'truncate',
      }"
      :data-field-key="option.key"
      :data-label-position="horizontal ? 'left' : 'top'"
      :data-hide-title="widget?.hideTitle || undefined"
    >
      <div class="record-control text-xs" :data-field-type="option.field.resultType">
        <div class="min-w-0 grow ps-2.5">
          <RelatedDisplayValue :option="option" :record="record" copy />
        </div>
      </div>
    </UFormField>
  </FieldTheme>
</template>

<style scoped>
.record-control :deep(.field-link) {
  font-size: inherit;
  line-height: inherit;
}
</style>
