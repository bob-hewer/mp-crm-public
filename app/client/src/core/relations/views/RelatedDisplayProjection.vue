<script setup lang="ts">
import { computed } from 'vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { useRelatedDisplayFields, useRelatedDisplayRecords } from '../related-display-fields';
const props = defineProps<{
  metadata: ObjectDescriptor;
  keys?: readonly string[];
  rows: readonly RecordEnvelope[];
  selected?: readonly string[];
  active: boolean;
}>();
const catalogue = useRelatedDisplayFields(() => props.metadata);
const fields = computed(() =>
  catalogue.value.filter((field) => !props.keys || props.keys.includes(field.key)),
);
const records = useRelatedDisplayRecords(
  () =>
    props.selected
      ? fields.value.filter((field) => props.selected!.includes(field.key))
      : fields.value,
  () => props.rows,
  () => props.active,
);
defineExpose({ fields, records });
</script>
<template><slot /></template>
