<script setup lang="ts">
import { ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useUiText } from '@core/i18n/ui-text';
import { namedRoute, routeNames } from '@core/routing/routes';
import { requireInjection } from '@core/runtime/injection';
import ErrorState from '@core/ui/ErrorState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import FieldRetirementsDialog from './FieldRetirementsDialog.vue';
import { configurationPort } from '../ports';

const { api } = requireInjection(configurationPort);
const labels = useLabels();
const uiText = useUiText();
type Operation = 'reload' | 'rebuild';
const retirementDialog = ref<InstanceType<typeof FieldRetirementsDialog>>();
const busy = ref<Operation>();
const error = ref<unknown>();
const result = ref<Awaited<ReturnType<typeof api.applyFiles>>>();

function repairText(diagnostic: string) {
  const [path, reason] = diagnostic.split(': ', 2);
  if (reason === 'restored invalid resource from checkpoint')
    return uiText('metadataRepairInvalid', path);
  if (reason === 'restored unreadable JSON from checkpoint')
    return uiText('metadataRepairUnreadable', path);
  const property = 'restored protected property ';
  if (reason?.startsWith(property))
    return uiText('metadataRepairProperty', path, reason.slice(property.length));
  return diagnostic;
}

async function apply(operation: Operation) {
  if (busy.value) return;
  busy.value = operation;
  result.value = undefined;
  error.value = undefined;
  try {
    result.value = await api.applyFiles(operation);
    if (operation === 'rebuild') await retirementDialog.value?.refresh();
  } catch (cause) {
    error.value = cause;
  } finally {
    busy.value = undefined;
  }
}
</script>

<template>
  <div class="page">
    <PageHeader
      :title="labels.t('metadataSettings')"
      :breadcrumbs="[{ label: labels.t('settings'), to: namedRoute(routeNames.settings) }]"
    />
    <div class="mt-6 flex gap-3">
      <UButton
        icon="i-tabler-refresh"
        :disabled="!!busy"
        :loading="busy === 'reload'"
        @click="apply('reload')"
        >{{ labels.t('metadataReload') }}</UButton
      >
      <UButton
        color="neutral"
        variant="outline"
        :disabled="!!busy"
        :loading="busy === 'rebuild'"
        @click="apply('rebuild')"
        >{{ labels.t('metadataRebuild') }}</UButton
      >
    </div>
    <FieldRetirementsDialog ref="retirementDialog" />
    <ErrorState v-if="error" :error="error" class="mt-4" />
    <div v-if="result" class="mt-4" role="status">
      <p>{{ labels.t(result.changed ? 'metadataApplied' : 'metadataUpToDate') }}</p>
      <template v-if="result.repairs.length">
        <p>{{ labels.t('metadataRepairs') }}</p>
        <ul>
          <li v-for="repair in result.repairs" :key="repair">{{ repairText(repair) }}</li>
        </ul>
      </template>
    </div>
  </div>
</template>
