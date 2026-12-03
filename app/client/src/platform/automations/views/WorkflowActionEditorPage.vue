<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { useDraftUnloadGuard } from '@core/forms/use-draft-unload-guard';
import { computed, ref, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { requireInjection } from '@core/runtime/injection';
import { metadataPort } from '@core/runtime/ports';
import { routeNames } from '@core/routing/routes';
import { useNotifications } from '@core/ui/use-notifications';
import { cloneJson } from '@core/value/clone-json';
import { workflowsPort } from '../ports';
import type { WorkflowDefinition } from '../application/workflows-api';
import WorkflowActionSettings from './WorkflowActionSettings.vue';
const uiText = useUiText();
const props = defineProps<{ actionId: string }>();
const api = requireInjection(workflowsPort),
  metadata = requireInjection(metadataPort);
const cache = useQueryClient(),
  route = useRoute(),
  router = useRouter(),
  notices = useNotifications();
const id = props.actionId === 'new' ? crypto.randomUUID() : props.actionId;
const revision = ref(0),
  busy = ref(false),
  baseline = ref('');
const trigger = ref<WorkflowDefinition['trigger']>({
  kind: 'action',
  object_key: null,
  config: {
    action: {
      key: '',
      label: '',
      object_key: '',
      mode: 'button_api',
      scope: 'record',
      position: 10,
      icon_only: false,
      icon: 'bolt',
      color: '#3b82f6',
    },
  },
});
const query = useQuery({
  queryKey: ['workflow-actions-catalogue'],
  queryFn: ({ signal }) => api.actions(signal),
});
const catalogue = useQuery({
  queryKey: ['workflow-metadata'],
  queryFn: ({ signal }) => metadata.catalogue(signal),
});
watch(
  query.data,
  (data) => {
    if (revision.value || props.actionId === 'new') return;
    const action = data?.items.find((item) => item.id === id);
    if (!action) return;
    trigger.value = {
      kind: 'action',
      object_key: String(action.definition['object_key']),
      config: { action: cloneJson(action.definition) },
    };
    revision.value = action.revision;
    baseline.value = JSON.stringify(trigger.value);
  },
  { immediate: true },
);
baseline.value ||= JSON.stringify(trigger.value);
const dirty = computed(() => JSON.stringify(trigger.value) !== baseline.value);
const missing = computed(
  () =>
    props.actionId !== 'new' &&
    query.data.value &&
    !query.data.value.items.some((item) => item.id === id),
);
async function save() {
  busy.value = true;
  try {
    const value = trigger.value.config['action'] as Record<string, unknown>;
    const result = await api.saveAction(id, revision.value, value);
    revision.value = result.revision;
    baseline.value = JSON.stringify(trigger.value);
    await cache.invalidateQueries({ queryKey: ['workflow-actions-catalogue'] });
    await cache.invalidateQueries({ queryKey: ['record-actions'] });
    notices.success();
    const workflowId = route.query['workflowId'];
    if (typeof workflowId === 'string')
      await router.push({
        name: routeNames.workflowEditor,
        params: { workflowId },
        query: { actionId: id },
      });
    else await router.replace({ name: routeNames.workflowActionEditor, params: { actionId: id } });
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
useDraftUnloadGuard(() => dirty.value);
onBeforeRouteLeave(
  () => !dirty.value || window.confirm(translateUi('automationsLeaveSettingsWithoutSaving')),
);
</script>
<template>
  <div class="page">
    <PageHeader
      :title="uiText('automationsActionSettings')"
      :breadcrumbs="[
        { label: uiText('settings'), to: { name: routeNames.settings } },
        { label: uiText('workflowActions'), to: { name: routeNames.workflowActions } },
      ]"
    >
      <template #actions
        ><UButton
          :loading="busy"
          :disabled="
            !!missing || !!query.error.value || (props.actionId !== 'new' && query.isPending.value)
          "
          @click="save"
          >{{ uiText('automationsSaveAction') }}</UButton
        ></template
      >
    </PageHeader>
    <LoadingState v-if="query.isPending.value && props.actionId !== 'new'" />
    <ErrorState
      v-else-if="query.error.value || missing"
      :error="query.error.value || new LocalizedError('automationsActionNotFound')"
      @retry="query.refetch"
    />
    <WorkflowActionSettings
      v-else
      :trigger="trigger"
      :objects="catalogue.data.value?.objects ?? []"
      @change="trigger = $event"
    />
    <p class="text-sm text-muted">
      {{ uiText('automationsSavedSettingsApplyImmediatelyToButtonsAnd') }}
    </p>
  </div>
</template>
