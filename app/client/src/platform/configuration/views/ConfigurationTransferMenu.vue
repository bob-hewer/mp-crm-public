<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import JsonEditor from '@core/ui/JsonEditor.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { bundleSchema } from '../application/contracts';
import { useConfigurationDraft } from '../application/use-configuration-draft';
const uiText = useUiText();
const draft = useConfigurationDraft();
const { t } = useLabels();
const notices = useNotifications();
const open = ref(false);
const working = ref(false);
const source = ref('');
const revision = ref<string>();
const disabled = computed(() => !draft.bundle.value || draft.busy.value || working.value);
watch(open, (value) => {
  if (!value) {
    source.value = '';
    revision.value = undefined;
  }
});

async function transfer(action: 'import' | 'export') {
  if (disabled.value) return;
  working.value = true;
  try {
    if (!(await draft.save())) {
      notices.error(draft.saveError.value || t('error'));
      return;
    }
    await draft.reload();
    if (draft.loaded.error.value) throw draft.loaded.error.value;
    const bundle = draft.bundle.value;
    if (!bundle || !draft.revision.value || draft.dirty.value)
      throw new LocalizedError('planStale');
    const json = JSON.stringify(bundle, null, 2);
    if (action === 'import') {
      source.value = json;
      revision.value = draft.revision.value;
      open.value = true;
      return;
    }
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = 'mp-crm-configuration.json';
      link.click();
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch (error) {
    notices.error(error);
  } finally {
    working.value = false;
  }
}

async function apply() {
  if (working.value || draft.busy.value || !revision.value) return;
  try {
    const next = bundleSchema.parse(JSON.parse(source.value));
    working.value = true;
    if (await draft.save(next, revision.value, { restoreOnFailure: true })) open.value = false;
    else notices.error(draft.saveError.value || t('error'));
  } catch (error) {
    notices.error(error);
  } finally {
    working.value = false;
  }
}
</script>

<template>
  <UDropdownMenu
    :items="[
      {
        label: t('export'),
        icon: 'i-tabler-download',
        disabled,
        onSelect: () => transfer('export'),
      },
      { label: t('import'), icon: 'i-tabler-upload', disabled, onSelect: () => transfer('import') },
    ]"
  >
    <UButton
      color="neutral"
      variant="ghost"
      icon="i-tabler-dots-vertical"
      :disabled="disabled"
      :loading="working && !open"
      :aria-label="`${t('configuration')}: ${t('import')} / ${t('export')}`"
    />
  </UDropdownMenu>
  <UModal
    v-model:open="open"
    :title="`${t('import')} · ${t('configuration')}`"
    :dismissible="!working"
    :close="!working"
    :ui="{ content: 'sm:max-w-4xl' }"
  >
    <template #body>
      <p class="mb-3 text-sm text-muted">
        {{ uiText('settingsPasteTheCompleteConfigurationJSONChangesWill') }}
      </p>
      <JsonEditor v-model="source" :label="t('source')" :rows="20" :disabled="working" />
    </template>
    <template #footer>
      <UButton color="neutral" variant="ghost" :disabled="working" @click="open = false">{{
        t('cancel')
      }}</UButton>
      <UButton class="ml-auto" :loading="working" :disabled="draft.busy.value" @click="apply">{{
        t('apply')
      }}</UButton>
    </template>
  </UModal>
</template>
