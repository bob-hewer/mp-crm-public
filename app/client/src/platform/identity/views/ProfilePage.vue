<script setup lang="ts">
import { useSession } from '@core/auth/use-session';
import { useQuery } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { sessionPort } from '@core/runtime/ports';
import { useLabels } from '@core/i18n/use-labels';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import { namedRoute, routeNames } from '@core/routing/routes';
import UserRecordCard from './UserRecordCard.vue';
const { user, coordinator } = useSession();
const api = requireInjection(sessionPort).api;
const metadata = useQuery({
  queryKey: ['identity', 'self-profile-metadata'],
  queryFn: ({ signal }) => api.profileMetadata(signal),
});
const labels = useLabels();
</script>
<template>
  <div class="page page--wide user-card-page">
    <PageHeader
      :title="labels.t('profile')"
      :breadcrumbs="[{ label: labels.t('settings'), to: namedRoute(routeNames.settings) }]"
    />
    <ErrorState
      v-if="metadata.error.value"
      :error="metadata.error.value"
      @retry="metadata.refetch()"
    />
    <UserRecordCard
      v-else-if="user && metadata.data.value"
      :metadata="metadata.data.value"
      :record="user"
      @saved="coordinator.refresh()"
    />
    <LoadingState v-else />
  </div>
</template>
