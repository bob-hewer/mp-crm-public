<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { collaborationPort } from '@core/collaboration/api';
import { requireInjection } from '@core/runtime/injection';
import ErrorState from '@core/ui/ErrorState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import { useLabels } from '@core/i18n/use-labels';
import { namedRoute, routeNames } from '@core/routing/routes';
const uiText = useUiText();
const labels = useLabels();
const api = requireInjection(collaborationPort);
const query = useQuery({
  queryKey: ['configuration', 'storage-status'],
  queryFn: ({ signal }) => api.storage(signal),
});
</script>
<template>
  <div class="page">
    <PageHeader
      :title="labels.t('storage')"
      :breadcrumbs="[{ label: labels.t('settings'), to: namedRoute(routeNames.settings) }]"
    />
    <section class="mt-6 rounded-xl border border-default p-5">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-semibold">S3</h2>
        <UButton
          icon="i-tabler-refresh"
          color="neutral"
          variant="ghost"
          :loading="query.isFetching.value"
          @click="query.refetch()"
          >{{ uiText('settingsTestConnection') }}</UButton
        >
      </div>
      <ErrorState v-if="query.error.value" :error="query.error.value" @retry="query.refetch()" />
      <template v-else-if="query.data.value">
        <p v-if="!query.data.value.configured" class="mt-3 text-muted">
          {{ uiText('settingsS3IsNotConnectedFilesAreStored') }}
        </p>
        <template v-else>
          <p class="mt-3" :class="query.data.value.connected ? 'text-success' : 'text-error'">
            {{
              query.data.value.connected
                ? uiText('settingsStorageConnected')
                : uiText('settingsStorageIsConfiguredButTheConnectionIs')
            }}
          </p>
          <dl class="mt-3 grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 text-sm">
            <dt>{{ uiText('storageEndpointLabel') }}</dt>
            <dd>{{ query.data.value.endpoint }}</dd>
            <dt>{{ uiText('storageBucketLabel') }}</dt>
            <dd>{{ query.data.value.bucket }}</dd>
            <dt>{{ uiText('settingsRegion') }}</dt>
            <dd>{{ query.data.value.region }}</dd>
          </dl>
        </template>
      </template>
    </section>
  </div>
</template>
