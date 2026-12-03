<script setup lang="ts">
import ErrorState from '@core/ui/ErrorState.vue';
import { useConfigurationDraft } from '../application/use-configuration-draft';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';

const draft = useConfigurationDraft();
const labels = useLabels();
</script>

<template>
  <ErrorState
    v-if="draft.saveStatus.value === 'error'"
    :error="draft.saveError.value"
    @retry="draft.save()"
  />
  <div
    v-for="conflict in draft.conflicts.value"
    :key="JSON.stringify(conflict.path)"
    class="space-y-2 rounded border border-default p-3"
  >
    <p class="font-medium">{{ conflict.path.join(' / ') }}</p>
    <div class="grid gap-2 sm:grid-cols-2">
      <div>
        <pre class="whitespace-pre-wrap text-xs">{{ JSON.stringify(conflict.local, null, 2) }}</pre>
        <UButton :disabled="draft.busy.value" @click="draft.resolveConflict(conflict, 'local')">{{
          labels.t('keepLocalConfiguration')
        }}</UButton>
      </div>
      <div>
        <pre class="whitespace-pre-wrap text-xs">{{
          JSON.stringify(conflict.remote, null, 2)
        }}</pre>
        <UButton :disabled="draft.busy.value" @click="draft.resolveConflict(conflict, 'remote')">{{
          labels.t('usePublishedConfiguration')
        }}</UButton>
      </div>
    </div>
  </div>
</template>
