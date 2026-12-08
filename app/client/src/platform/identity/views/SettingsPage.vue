<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { computed, watch } from 'vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useSession } from '@core/auth/use-session';
import { usePreferences } from '@core/preferences/use-preferences';
import { supportedTimeZones, systemTimeZone } from '@core/fields/time-zones';
import { namedRoute, routeNames } from '@core/routing/routes';
import PageHeader from '@core/ui/PageHeader.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import PhoneDefaultsSettings from '@core/fields/views/PhoneDefaultsSettings.vue';
const labels = useLabels();
const session = useSession();
const preferences = usePreferences();
const timeZone = computed({
  get: () => preferences.values.value.timeZone,
  set: (value: string) => preferences.writer.patch({ timeZone: value }),
});
const timeZones = computed(() => [
  { label: `${labels.t('system')} · ${systemTimeZone}`, value: systemTimeZone },
  ...supportedTimeZones
    .filter((value) => value !== systemTimeZone)
    .map((value) => ({ label: value, value })),
]);
watch(
  () => preferences.data.value?.version,
  (version) => {
    if (version === 0) preferences.writer.patch({ timeZone: systemTimeZone });
  },
  { immediate: true },
);
</script>
<template>
  <div class="page page--form">
    <PageHeader
      :title="labels.t('generalSettings')"
      :breadcrumbs="[{ label: labels.t('settings'), to: namedRoute(routeNames.settings) }]"
    />
    <ErrorState
      v-if="preferences.error.value"
      :error="preferences.error.value"
      @retry="preferences.refetch()"
    />
    <LoadingState v-else-if="!preferences.data.value" />
    <section v-else class="panel">
      <UFormField :label="labels.t('timeZone')">
        <USelectMenu
          v-model="timeZone"
          :items="timeZones"
          value-key="value"
          :aria-label="labels.t('timeZone')"
          :search-input="{ placeholder: labels.t('search'), icon: 'i-tabler-search' }"
          class="w-full"
        />
      </UFormField>
      <ErrorState
        v-if="preferences.writer.error.value"
        :error="preferences.writer.error.value"
        @retry="preferences.writer.retry()"
      />
    </section>
    <PhoneDefaultsSettings v-if="session.administrator.value" />
  </div>
</template>
