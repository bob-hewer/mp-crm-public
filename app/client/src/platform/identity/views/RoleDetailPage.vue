<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuery } from '@tanstack/vue-query';
import { identityPort } from '../ports';
import { requireInjection } from '@core/runtime/injection';
import { useObject } from '@core/records/use-record-queries';
import { recordTitle } from '@core/records/record-title';
import type { RecordEnvelope } from '@core/records/contracts';
import { useLabels } from '@core/i18n/use-labels';
import { namedRoute, routeNames } from '@core/routing/routes';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import IdentityEditor from './IdentityEditor.vue';

const route = useRoute();
const router = useRouter();
const api = requireInjection(identityPort).identity;
const labels = useLabels();
const id = computed(() => String(route.params['roleId']));
const creating = computed(() => id.value === 'new');
const metadata = useObject(() => 'Role');
const record = useQuery({
  queryKey: computed(() => ['identity', 'role', id.value]),
  enabled: computed(() => !creating.value),
  queryFn: ({ signal }) => api.get('roles', id.value, signal),
});
async function saved(value?: RecordEnvelope) {
  if (creating.value && value)
    await router.replace({ name: 'role-detail', params: { roleId: value.id } });
  else await record.refetch();
}
</script>

<template>
  <div class="page page--wide">
    <PageHeader
      :title="
        creating
          ? labels.t('create')
          : record.data.value
            ? recordTitle(record.data.value, metadata.data.value?.titleField)
            : labels.entity('Role')
      "
      :breadcrumbs="[
        { label: labels.t('settings'), to: namedRoute(routeNames.settings) },
        { label: labels.t('roles'), to: namedRoute(routeNames.roles) },
      ]"
    />
    <ErrorState
      v-if="metadata.error.value || (!creating && record.error.value)"
      :error="metadata.error.value ?? record.error.value"
      @retry="
        metadata.refetch();
        if (!creating) record.refetch();
      "
    />
    <LoadingState v-else-if="!metadata.data.value || (!creating && !record.data.value)" />
    <IdentityEditor
      v-else
      :key="id"
      kind="roles"
      :record="creating ? undefined : record.data.value"
      :metadata="metadata.data.value"
      @saved="saved"
      @cancel="router.push(namedRoute(routeNames.roles))"
    />
  </div>
</template>
