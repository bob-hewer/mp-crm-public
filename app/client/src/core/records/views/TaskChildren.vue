<script setup lang="ts">
import { ref } from 'vue';
import type { RelationDescriptor } from '@core/metadata/contracts';
import { useRelationPage } from '@core/relations/use-relation-page';
import PaginationBar from '@core/ui/PaginationBar.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import type { RecordEnvelope } from '../contracts';

const props = defineProps<{
  record: RecordEnvelope;
  relation: RelationDescriptor;
  revealPending?: boolean;
}>();
const offset = ref(0);
const page = useRelationPage(
  () => ({
    descriptor: props.relation,
    anchor: { objectKey: props.record.objectKey, recordId: props.record.id },
  }),
  () => offset.value,
);
</script>
<template>
  <ErrorState v-if="page.error.value" :error="page.error.value" @retry="page.refetch()" />
  <slot v-else-if="page.isPending.value && revealPending" :items="[]" />
  <LoadingState v-else-if="page.isPending.value" />
  <template v-else-if="page.data.value">
    <slot :items="page.data.value.items" />
    <PaginationBar
      v-if="page.data.value.total > 50"
      :total="page.data.value.total"
      :limit="50"
      :offset="offset"
      :page-sizes="[50]"
      :busy="page.isFetching.value"
      @change="offset = $event"
    />
  </template>
</template>
