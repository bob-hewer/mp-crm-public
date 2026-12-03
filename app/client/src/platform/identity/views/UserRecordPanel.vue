<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { identityPort } from '../ports';
import { requireInjection } from '@core/runtime/injection';
import { useObject } from '@core/records/use-record-queries';
import { recordTitle } from '@core/records/record-title';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import UserRecordCard from './UserRecordCard.vue';
defineOptions({ inheritAttrs: false });
const props = defineProps<{
  recordId: string;
  page?: boolean;
  back?: boolean;
  managed?: boolean;
  administration?: boolean;
}>();
const emit = defineEmits<{ mode: [full: boolean]; back: []; close: []; title: [title: string] }>();
const api = requireInjection(identityPort).identity;
const metadata = useObject(() => 'User');
const card = ref<InstanceType<typeof UserRecordCard>>();
const record = useQuery({
  queryKey: computed(() => ['identity', 'user', props.recordId]),
  queryFn: ({ signal }) => api.get('users', props.recordId, signal),
});
watch(
  () =>
    record.data.value &&
    metadata.data.value &&
    recordTitle(record.data.value, metadata.data.value.titleField),
  (title) => {
    if (title) emit('title', title);
  },
  { immediate: true },
);
defineExpose({ requestLeave: () => card.value?.requestLeave() ?? Promise.resolve(true) });
</script>
<template>
  <ErrorState
    v-if="metadata.error.value || record.error.value"
    :error="metadata.error.value ?? record.error.value"
    @retry="
      metadata.refetch();
      record.refetch();
    "
  />
  <UserRecordCard
    v-else-if="metadata.data.value && record.data.value"
    ref="card"
    :metadata="metadata.data.value"
    :record="record.data.value"
    :page="page"
    :back="back"
    :managed="managed"
    :administration="administration"
    @saved="record.refetch()"
    @mode="emit('mode', $event)"
    @back="emit('back')"
    @close="emit('close')"
  />
  <LoadingState v-else />
</template>
