<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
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
        <fieldset id="theme" class="choice-group">
          <legend>{{ labels.t('theme') }}</legend>
          <label
            v-for="option in themeOptions"
            :key="option.value"
            class="choice-card"
            :class="{ 'choice-card--selected': theme === option.value }"
          >
            <input v-model="theme" type="radio" name="theme" :value="option.value" />
            <span
              ><strong>{{ option.title }}</strong
              ><small>{{ option.description }}</small></span
            >
          </label>
        </fieldset>
      </section>
      <section class="panel settings-grid settings-grid--two">
        <label class="field">
          <span>{{ uiText('preferenceInterfaceMode') }}</span>
          <USelect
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
        </label>
        <label class="field">
          <span id="language">{{ labels.t('language') }}</span>
          <USelect
            v-model="language"
            :items="[
              { label: uiText('identityRussian'), value: 'ru' },
              { label: 'English', value: 'en' },
            ]"
          />
        </label>
        <label class="field">
          <span id="accent">{{ labels.t('accent') }}</span>
          <ColorPicker v-model="accentColor" :label="labels.t('accent')" />
        </label>
      </section>
      <section class="panel">
        <label class="field">
          <span id="kanban-column-width">{{ labels.t('kanbanColumnWidth') }}</span>
          <USelect
            aria-labelledby="kanban-column-width"
            :model-value="kanbanColumnWidth ?? defaultKanbanColumnWidth"
            :items="kanbanWidthOptions"
            @update:model-value="kanbanColumnWidth = $event"
          />
        </label>
      </section>
      <section class="panel">
        <label class="field">
          <span>{{ labels.t('taskDayStart') }}</span>
          <UInput
            type="time"
            :model-value="query.values.value.taskDayStart ?? defaultTaskDayStart"
            @update:model-value="setDayStart"
          />
          <small class="text-muted">{{ labels.t('taskDayStartDescription') }}</small>
        </label>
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
