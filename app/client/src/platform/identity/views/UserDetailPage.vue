<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { identityPort } from '../ports';
import { requireInjection } from '@core/runtime/injection';
import { useObject } from '@core/records/use-record-queries';
import { recordTitle } from '@core/records/record-title';
import PageHeader from '@core/ui/PageHeader.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import UserRecordCard from './UserRecordCard.vue';
const route = useRoute();
const api = requireInjection(identityPort).identity;
const id = computed(() => String(route.params['userId']));
const metadata = useObject(() => 'User');
const record = useQuery({
  queryKey: computed(() => ['identity', 'user', id.value]),
  queryFn: ({ signal }) => api.get('users', id.value, signal),
});
</script>
<template>
  <div class="page page--wide user-card-page">
    <ErrorState
      v-if="record.error.value || metadata.error.value"
      :error="record.error.value ?? metadata.error.value"
      @retry="
        record.refetch();
        metadata.refetch();
      "
    />
    <LoadingState v-else-if="!record.data.value || !metadata.data.value" />
    <template v-else>
      <PageHeader :title="recordTitle(record.data.value, metadata.data.value.titleField)" />
      <UserRecordCard
        :metadata="metadata.data.value"
        :record="record.data.value"
        @saved="record.refetch()"
      />
    </template>
  </div>
</template>
