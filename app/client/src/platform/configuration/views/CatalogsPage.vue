<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { useRoute } from 'vue-router';
import { useLabels } from '@core/i18n/use-labels';
import { routeNames } from '@core/routing/routes';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import ConfigurationSaveStatus from './ConfigurationSaveStatus.vue';
import CatalogsEditor from './CatalogsEditor.vue';
const uiText = useUiText();
const route = useRoute();
const draft = useConfigurationDraft();
const labels = useLabels();
</script>
<template>
  <ErrorState
    v-if="draft.loaded.error.value"
    :error="draft.loaded.error.value"
    @retry="draft.reload"
  />
  <LoadingState v-else-if="!draft.bundle.value" />
  <div v-else class="page page--wide">
    <PageHeader
      :title="uiText('catalogs')"
      :breadcrumbs="[{ label: labels.t('settings'), to: { name: routeNames.settings } }]"
    />
    <ConfigurationSaveStatus />
    <CatalogsEditor
      :bundle="draft.bundle.value"
      :catalog-id="typeof route.query['catalog'] === 'string' ? route.query['catalog'] : undefined"
      @change="draft.change"
    />
  </div>
</template>
