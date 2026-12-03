<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
import PageHeader from '@core/ui/PageHeader.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { routeNames } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import { workflowsPort } from '../ports';
const uiText = useUiText();
const api = requireInjection(workflowsPort);
const labels = useLabels();
const modes: Record<string, string> = {
  get button() {
    return translateUi('automationsButton');
  },
  api: 'API',
  get button_api() {
    return translateUi('automationsButtonAndAPI');
  },
};
const query = useQuery({
  queryKey: ['workflow-actions-catalogue'],
  queryFn: ({ signal }) => api.actions(signal),
});
</script>
<template>
  <div class="page">
    <PageHeader
      :title="uiText('workflowActions')"
      :breadcrumbs="[{ label: uiText('settings'), to: { name: routeNames.settings } }]"
    >
      <template #actions
        ><UButton :to="{ name: routeNames.workflowActionEditor, params: { actionId: 'new' } }">{{
          uiText('automationsAddAction')
        }}</UButton></template
      >
    </PageHeader>
    <LoadingState v-if="query.isPending.value" />
    <ErrorState v-else-if="query.error.value" :error="query.error.value" @retry="query.refetch" />
    <div v-else class="overflow-auto rounded-xl border border-default">
      <table class="w-full text-sm">
        <thead class="bg-elevated text-left text-muted">
          <tr>
            <th class="p-3">{{ uiText('label') }}</th>
            <th class="p-3">{{ uiText('key') }}</th>
            <th class="p-3">{{ uiText('object') }}</th>
            <th class="p-3">{{ uiText('automationsLaunchMethod') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="action in query.data.value?.items ?? []"
            :key="action.id"
            class="border-t border-default"
          >
            <td class="p-3">
              <RouterLink
                class="text-primary"
                :to="{ name: routeNames.workflowActionEditor, params: { actionId: action.id } }"
                >{{ action.definition['label'] }}</RouterLink
              >
            </td>
            <td class="p-3">{{ action.definition['key'] }}</td>
            <td class="p-3">{{ labels.entity(String(action.definition['object_key'])) }}</td>
            <td class="p-3">{{ modes[String(action.definition['mode'])] }}</td>
          </tr>
          <tr v-if="!query.data.value?.items.length">
            <td colspan="4" class="p-8 text-center text-muted">
              {{ uiText('automationsNoActions') }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
