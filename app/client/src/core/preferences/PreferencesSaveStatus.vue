<script setup lang="ts">
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useLabels } from '@core/i18n/use-labels';
import { usePreferences } from './use-preferences';
const { writer } = usePreferences();
const { t } = useLabels();
</script>
<template>
  <div
    v-if="writer.error.value"
    class="fixed bottom-4 right-4 z-50 max-w-md rounded-lg bg-default p-4 shadow-lg"
  >
    <ErrorState :error="writer.error.value" @retry="writer.retry()" />
  </div>
  <UModal
    :open="writer.conflicts.value.length > 0"
    :dismissible="false"
    :title="t('preferencesChangedElsewhere')"
  >
    <template #body>
      <div v-for="conflict in writer.conflicts.value" :key="conflict.path" class="mb-4 space-y-2">
        <p class="font-medium">{{ conflict.path }}</p>
        <p class="break-all">
          {{ t('preferencesYourValue') }}:
          {{ JSON.stringify(conflict.local) }}
        </p>
        <p class="break-all">
          {{ t('preferencesSavedValue') }}:
          {{ JSON.stringify(conflict.remote) }}
        </p>
        <div class="flex gap-2">
          <UButton @click="writer.resolve(conflict.path, 'local')">{{
            t('preferencesKeepMine')
          }}</UButton>
          <UButton variant="outline" @click="writer.resolve(conflict.path, 'remote')">{{
            t('preferencesUseSaved')
          }}</UButton>
        </div>
      </div>
    </template>
  </UModal>
</template>
