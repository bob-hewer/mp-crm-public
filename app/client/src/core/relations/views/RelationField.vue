<script setup lang="ts">
import { computed } from 'vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import RelationSection from './RelationSection.vue';

const props = defineProps<{
  record: RecordEnvelope;
  metadata: ObjectDescriptor;
  fieldKey: string;
  compact?: boolean;
  lazy?: boolean;
  previewLimit?: number;
  disabled?: boolean;
  chips?: boolean;
  hideLabel?: boolean;
}>();
const relation = computed(() =>
  props.metadata.relations.find((item) => item.field === props.fieldKey),
);
</script>

<template>
  <RelationSection
    v-if="relation"
    :record="record"
    :metadata="metadata"
    :relation="relation"
    :compact="compact"
    :lazy="lazy"
    :chips="chips"
    :preview-limit="previewLimit"
    :disabled="disabled"
    :hide-label="hideLabel"
  />
  <div v-else class="field">
    <span v-if="!compact">{{ fieldKey }}</span>
    <span class="field-value"></span>
  </div>
</template>
