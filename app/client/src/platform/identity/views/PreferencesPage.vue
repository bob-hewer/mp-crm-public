<script setup lang="ts">
import URadioGroup from '@nuxt/ui/components/RadioGroup.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInputTime from '@nuxt/ui/components/InputTime.vue';
import { parseTime } from '@internationalized/date';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import { usePreferences } from '@core/preferences/use-preferences';
import {
  defaultKanbanColumnWidth,
  defaultTaskDayStart,
  kanbanColumnWidths,
  taskDayStartSchema,
  type Preferences,
} from '@core/preferences/contracts';
import { useLabels } from '@core/i18n/use-labels';
import ColorPicker from '@core/ui/ColorPicker.vue';
import NotificationPreferences from '@core/ui/NotificationPreferences.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { namedRoute, routeNames } from '@core/routing/routes';
const uiText = useUiText();
const query = usePreferences();
const labels = useLabels();
const settingsRoute = namedRoute(routeNames.settings);
const resettable = [
  ['theme', 'theme'],
  ['language', 'language'],
  ['accentColor', 'accent'],
  ['interfaceMode', 'preferenceInterfaceMode'],
  ['kanbanColumnWidth', 'kanbanColumnWidth'],
  ['taskDayStart', 'taskDayStart'],
  ['notifications', 'notifications'],
] as const;
const resetItems = computed(() =>
  resettable.map(([key, label]) => ({
    label: labels.t(label),
    onSelect: () => query.writer.patch({ [key]: undefined }),
  })),
);
const themeOptions = [
  {
    value: 'system',
    get title() {
      return translateUi('shellUseSystemSetting');
    },
    get description() {
      return translateUi('identityFollowDeviceSettings');
    },
  },
  {
    value: 'light',
    get title() {
      return translateUi('identityLight');
    },
    get description() {
      return translateUi('identityAlwaysUseLightTheme');
    },
  },
  {
    value: 'dark',
    get title() {
      return translateUi('identityDark');
    },
    get description() {
      return translateUi('identityAlwaysUseDarkTheme');
    },
  },
] as const;
function preference<K extends keyof Preferences>(key: K) {
  return computed({
    get: () => query.values.value[key],
    set: (value: Preferences[K]) => query.writer.patch({ [key]: value }),
  });
}
const theme = preference('theme');
const interfaceMode = preference('interfaceMode');
const language = preference('language');
const accentColor = preference('accentColor');
const kanbanColumnWidth = preference('kanbanColumnWidth');
const kanbanWidthOptions = kanbanColumnWidths.map((value) => ({ label: `${value} px`, value }));
const dayStart = computed(() => parseTime(query.values.value.taskDayStart ?? defaultTaskDayStart));
function setDayStart(value: string) {
  const parsed = taskDayStartSchema.safeParse(value);
  if (parsed.success) query.writer.patch({ taskDayStart: parsed.data });
}
</script>
<template>
  <div class="page page--form">
    <PageHeader
      :title="labels.t('preferences')"
      :subtitle="uiText('preferencesAutosave')"
      :breadcrumbs="[{ label: labels.t('settings'), to: settingsRoute }]"
    />
    <ErrorState v-if="query.error.value" :error="query.error.value" @retry="query.refetch()" />
    <LoadingState v-else-if="!query.data.value" />
    <div v-else>
      <ErrorState
        v-if="query.writer.error.value"
        :error="query.writer.error.value"
        @retry="query.writer.retry()"
      />
      <section class="panel">
        <URadioGroup
          id="theme"
          v-model="theme"
          name="theme"
          :legend="labels.t('theme')"
          :items="
            themeOptions.map(({ title, value, description }) => ({
              label: title,
              value,
              description,
            }))
          "
          orientation="horizontal"
          variant="card"
        />
      </section>
      <section class="panel settings-grid settings-grid--two">
        <UFormField :label="uiText('preferenceInterfaceMode')">
          <USelect
            class="w-full"
            :model-value="interfaceMode ?? 'auto'"
            :items="[
              { label: uiText('identityAutomaticDeviceSetting'), value: 'auto' },
              { label: uiText('identityDesktop'), value: 'desktop' },
              { label: uiText('identityMobile'), value: 'mobile' },
            ]"
            @update:model-value="
              interfaceMode = $event === 'desktop' || $event === 'mobile' ? $event : 'auto'
            "
          />
        </UFormField>
        <UFormField size="md" :label="labels.t('language')">
          <USelect
            class="w-full"
            v-model="language"
            :items="[
              { label: uiText('identityRussian'), value: 'ru' },
              { label: 'English', value: 'en' },
            ]"
          />
        </UFormField>
        <UFormField size="md" :label="labels.t('accent')">
          <ColorPicker v-model="accentColor" :label="labels.t('accent')" />
        </UFormField>
      </section>
      <section class="panel">
        <UFormField size="md" :label="labels.t('kanbanColumnWidth')">
          <USelect
            class="w-full"
            :model-value="kanbanColumnWidth ?? defaultKanbanColumnWidth"
            :items="kanbanWidthOptions"
            @update:model-value="kanbanColumnWidth = $event"
          />
        </UFormField>
      </section>
      <section class="panel">
        <UFormField
          size="md"
          :label="labels.t('taskDayStart')"
          :help="labels.t('taskDayStartDescription')"
        >
          <UInputTime
            class="w-full"
            :model-value="dayStart"
            :hour-cycle="24"
            granularity="minute"
            @update:model-value="$event && setDayStart($event.toString().slice(0, 5))"
          />
        </UFormField>
      </section>
      <NotificationPreferences />
      <UDropdownMenu :items="resetItems">
        <UButton color="neutral" variant="outline" icon="i-tabler-restore">
          {{ labels.t('inheritSetting') }}
        </UButton>
      </UDropdownMenu>
    </div>
  </div>
</template>
