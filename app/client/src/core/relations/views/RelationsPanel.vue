<script setup lang="ts">
import type { RecordEnvelope } from '@core/records/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { useLabels } from '@core/i18n/use-labels';
import RelationSection from './RelationSection.vue';
defineProps<{
  record: RecordEnvelope;
  metadata: ObjectDescriptor;
}>();
const { t } = useLabels();
</script>
<template>
  <section class="space-y-4 border-t border-default pt-6">
    <h2 class="text-lg font-semibold">{{ t('relations') }}</h2>
    <RelationSection
      v-for="relation in metadata.relations"
      :key="`${relation.sourceObject}:${relation.key}:${relation.direction}`"
      :record="record"
      :metadata="metadata"
      :relation="relation"
    />
  </section>
</template>
