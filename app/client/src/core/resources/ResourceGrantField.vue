<script setup lang="ts">
import { computed } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { useRecordActions } from '@core/records/use-record-actions';
import RelationField from '@core/relations/views/RelationField.vue';
import ResourceGrantScope from './ResourceGrantScope.vue';
import { resourceGrantModes } from './resource-grants';

const props = defineProps<{
  metadata: ObjectDescriptor;
  record: RecordEnvelope;
  fieldKey: string;
  disabled?: boolean;
}>();
const labels = useLabels();
const actions = useRecordActions();
const mode = computed(() =>
  props.metadata.fields.find((field) => field.key === resourceGrantModes[props.fieldKey]),
);
</script>

<template>
  <ResourceGrantScope
    v-if="mode?.api.read"
    :label="labels.field(metadata.key, fieldKey)"
    :everyone="record.values[mode.key] === true"
    :disabled="
      disabled ||
      actions.busy.value ||
      !metadata.actions.update ||
      !mode.inlineEditable ||
      !mode.uiEditable
    "
    @change="actions.update(record, { [mode.key]: $event }, metadata.modelRevision)"
  >
    <RelationField
      :metadata="metadata"
      :record="record"
      :field-key="fieldKey"
      :disabled="disabled || actions.busy.value"
      hide-label
      chips
    />
  </ResourceGrantScope>
  <RelationField
    v-else
    :metadata="metadata"
    :record="record"
    :field-key="fieldKey"
    :disabled="disabled"
    chips
  />
</template>
