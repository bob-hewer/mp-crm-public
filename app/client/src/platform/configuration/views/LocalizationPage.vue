<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { useLabels } from '@core/i18n/use-labels';
import { routeNames } from '@core/routing/routes';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import TranslationsEditor from './TranslationsEditor.vue';
import ConfigurationSaveStatus from './ConfigurationSaveStatus.vue';
const uiText = useUiText();
const draft = useConfigurationDraft();
const { t } = useLabels();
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
      :title="uiText('settingsLocalization')"
      :breadcrumbs="[{ label: t('settings'), to: { name: routeNames.settings } }]"
      :subtitle="t('localizationSubtitle')"
    />
    <ConfigurationSaveStatus />
    <TranslationsEditor :bundle="draft.bundle.value" @change="draft.change" />
  </div>
</template>
