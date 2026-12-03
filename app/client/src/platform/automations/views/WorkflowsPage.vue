<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { useLabels } from '@core/i18n/use-labels';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { routeNames } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import { workflowsPort } from '../ports';
import WorkflowActivationSwitch from './WorkflowActivationSwitch.vue';
const uiText = useUiText();
const api = requireInjection(workflowsPort);
const query = useQuery({ queryKey: ['workflows'], queryFn: ({ signal }) => api.list(signal) });
const { t } = useLabels();
</script>
<template>
  <div class="page">
    <PageHeader
      :title="uiText('workflows')"
      :breadcrumbs="[{ label: t('settings'), to: { name: routeNames.settings } }]"
      ><template #actions
        ><UButton
          :to="{ name: routeNames.workflowEditor, params: { workflowId: 'new' } }"
          icon="i-tabler-plus"
          >{{ uiText('pipelinesCreateAutomation') }}</UButton
        ></template
      ></PageHeader
    >
    <LoadingState v-if="query.isPending.value" /><ErrorState
      v-else-if="query.error.value"
      :error="query.error.value"
      @retry="query.refetch"
    />
    <div v-else class="overflow-auto rounded-xl border border-default">
      <table class="w-full text-sm">
        <thead class="bg-elevated text-left text-muted">
          <tr>
            <th scope="col" class="p-3">{{ uiText('label') }}</th>
            <th scope="col" class="p-3">{{ uiText('automationsStatus') }}</th>
            <th scope="col" class="p-3">{{ uiText('automationsActivity') }}</th>
            <th scope="col" class="p-3">{{ uiText('automationsRevision') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="workflow in query.data.value?.items ?? []"
            :key="workflow.id"
            class="border-t border-default hover:bg-elevated/50"
          >
            <td class="p-3">
              <RouterLink
                :to="{ name: routeNames.workflowEditor, params: { workflowId: workflow.id } }"
                class="font-medium text-primary hover:underline"
                >{{ workflow.name }}</RouterLink
              >
            </td>
            <td class="p-3">
              {{ workflow.publishedVersionId ? uiText('automationsPublished') : uiText('draft') }}
            </td>
            <td class="p-3">
              <WorkflowActivationSwitch
                :workflow="workflow"
                :label="uiText('automationsAutomationActivityValue1', workflow.name)"
              />
            </td>
            <td class="p-3">{{ workflow.revision }}</td>
          </tr>
          <tr v-if="!query.data.value?.items.length">
            <td colspan="4" class="p-8 text-center text-muted">
              {{ uiText('automationsCreateYourFirstAutomationByAddingSteps') }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
