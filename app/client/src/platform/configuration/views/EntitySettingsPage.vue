<script setup lang="ts">
import { computed } from 'vue';
import { onBeforeRouteLeave, useRoute } from 'vue-router';
import UButton from '@nuxt/ui/components/Button.vue';
import { namedRoute, recordsRoute, routeNames } from '@core/routing/routes';
import { useLabels } from '@core/i18n/use-labels';
import EmptyState from '@core/ui/EmptyState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import EntityEditor from './EntityEditor.vue';
import ConfigurationSaveStatus from './ConfigurationSaveStatus.vue';

const route = useRoute();
const labels = useLabels();
const draft = useConfigurationDraft();
const key = computed(() => String(route.params['objectKey']));
const entity = computed(() => draft.bundle.value?.entities.find((item) => item.key === key.value));
const settingsRoute = namedRoute(routeNames.settings);
const managerRoute = namedRoute(routeNames.entityManager);
const title = computed(() => {
  const locale = labels.locale.value.split('-')[0] ?? labels.locale.value;
  return (
    draft.bundle.value?.translations[locale]?.entities[key.value]?.plural ??
    labels.entity(key.value, true)
  );
});
const types = computed(() => [
  ...(draft.capabilities.data.value?.types ?? []),
  ...(draft.capabilities.data.value?.derivedTypes ?? []).map((type) => ({ key: type })),
]);
onBeforeRouteLeave(async () => !draft.dirty.value || (await draft.save()));
</script>

<template>
  <ErrorState
    v-if="draft.loaded.error.value"
    :error="draft.loaded.error.value"
    @retry="draft.reload"
  />
  <LoadingState v-else-if="!draft.bundle.value || !draft.capabilities.data.value" />
  <EmptyState
    v-else-if="
      !entity ||
      !(
        draft.capabilities.data.value?.objectSettingsPolicy?.[key]?.visible ??
        !entity.serviceManaged
      ) ||
      draft.capabilities.data.value?.objectSettingsPolicy?.[key]?.editor === false
    "
    :message="labels.t('objectSettingsUnavailable')"
  />
  <div v-else class="page page--wide">
    <PageHeader
      :title="title"
      :breadcrumbs="[
        { label: labels.t('settings'), to: settingsRoute },
        { label: labels.t('objectManager'), to: managerRoute },
      ]"
    >
      <template #actions>
        <UButton color="neutral" variant="outline" :to="recordsRoute(key)">{{
          labels.t('openRecords')
        }}</UButton>
      </template>
    </PageHeader>

    <ConfigurationSaveStatus />

    <EntityEditor
      :key="entity.key"
      :entity="entity"
      :initial-tab="route.query['tab'] === 'pipelines' ? 'pipelines' : undefined"
      :bundle="draft.bundle.value"
      :types="types"
      :prepare-pipeline="draft.save"
      @change="draft.change"
      @save="draft.save"
      @pipeline-change="draft.reload"
    />
  </div>
</template>
