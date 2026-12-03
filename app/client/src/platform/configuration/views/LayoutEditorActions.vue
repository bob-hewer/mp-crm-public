<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { onBeforeUnmount, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLayoutEditorMode } from '@core/shell/use-layout-editor-mode';
import ErrorState from '@core/ui/ErrorState.vue';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import ConfigurationSaveStatus from './ConfigurationSaveStatus.vue';
const uiText = useUiText();
const draft = useConfigurationDraft();
const editing = useLayoutEditorMode();
const starting = ref(true);
let mounted = true;
void draft.beginLayoutEditing().then((begun) => {
  starting.value = false;
  if (!mounted && begun) draft.cancelLayoutEditing();
});
onBeforeUnmount(() => {
  mounted = false;
  draft.cancelLayoutEditing();
});
async function save() {
  if (await draft.saveLayoutEditing()) editing.value = false;
}
function cancel() {
  if (draft.cancelLayoutEditing()) editing.value = false;
}
</script>
<template>
  <div class="flex items-center gap-1">
    <ErrorState
      v-if="draft.loaded.error.value"
      :error="draft.loaded.error.value"
      @retry="draft.loaded.refetch()"
    />
    <ConfigurationSaveStatus v-if="draft.conflicts.value.length" />
    <template v-else-if="draft.dashboard.error.value">
      <span role="alert" class="text-sm text-error">{{
        draft.configurationPublished.value
          ? uiText('settingsConfigurationPublishedCouldNotSaveYourPersonal')
          : uiText('settingsCouldNotSaveYourPersonalHomePage')
      }}</span>
      <ErrorState :error="draft.dashboard.error.value" @retry="save" />
    </template>
    <template v-else-if="draft.saveError.value">
      <span role="alert" class="text-sm text-error">{{
        uiText('settingsCouldNotSaveChanges')
      }}</span>
      <ErrorState :error="draft.saveError.value" @retry="save" />
    </template>
    <UButton
      size="sm"
      color="neutral"
      variant="ghost"
      :disabled="draft.busy.value"
      @click="cancel"
      >{{ uiText('cancel') }}</UButton
    >
    <UButton
      size="sm"
      icon="i-tabler-check"
      :loading="draft.busy.value"
      :disabled="starting || !draft.bundle.value || !draft.layoutEditing.value"
      @click="save"
      >{{ uiText('save') }}</UButton
    >
  </div>
</template>
