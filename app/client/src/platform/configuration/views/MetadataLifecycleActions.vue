<script setup lang="ts">
import { ref } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import type { LifecycleTarget, LifecycleOperation } from '../application/contracts';
import { useConfigurationDraft } from '../application/use-configuration-draft';
const props = defineProps<{
  target: LifecycleTarget;
  archived?: boolean;
  disabled?: boolean;
  allowArchive?: boolean;
  allowDelete?: boolean;
}>();
const labels = useLabels();
const draft = useConfigurationDraft();
const dialog = ref(false);
const permanent = ref(false);
const confirmation = ref('');
function show() {
  permanent.value = false;
  confirmation.value = '';
  dialog.value = true;
}
async function apply(operation: LifecycleOperation) {
  if (await draft.lifecycle(props.target, operation, confirmation.value)) dialog.value = false;
}
</script>
<template>
  <div class="inline-flex gap-1">
    <UButton
      color="neutral"
      variant="ghost"
      :icon="archived ? 'i-tabler-archive-off' : 'i-tabler-archive'"
      :aria-label="archived ? labels.t('restore') : labels.t('archive')"
      :disabled="disabled || allowArchive === false || draft.busy.value"
      @click="apply(archived ? 'restore' : 'archive')"
    />
    <UButton
      color="neutral"
      variant="ghost"
      icon="i-tabler-trash"
      class="hover:bg-error/15 hover:text-error"
      :aria-label="labels.t('delete')"
      :disabled="disabled || allowDelete === false || draft.busy.value"
      @click="show"
    />
    <UModal
      v-model:open="dialog"
      :title="labels.t('confirmDeleteResource').replace('{name}', () => target.key)"
      :dismissible="!draft.busy.value"
    >
      <template #body>
        <p v-if="!permanent">
          {{ labels.t('metadataDeleteHelp') }}
        </p>
        <div v-else class="grid gap-3">
          <p>
            {{ labels.t('confirmPermanentResource').replace('{name}', () => target.key) }}
          </p>
          <UInput
            v-model="confirmation"
            :placeholder="target.key"
            :aria-label="labels.t('confirmDeleteKey')"
            autocomplete="off"
          />
        </div>
      </template>
      <template #footer>
        <div class="flex flex-wrap justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :disabled="draft.busy.value"
            @click="dialog = false"
            >{{ labels.t('cancel') }}</UButton
          >
          <UButton
            v-if="!permanent"
            color="neutral"
            :disabled="draft.busy.value"
            @click="apply('soft')"
            >{{ labels.t('softDelete') }}</UButton
          >
          <UButton
            color="error"
            :disabled="draft.busy.value || (permanent && confirmation !== target.key)"
            :loading="draft.busy.value"
            @click="permanent ? apply('hard') : (permanent = true)"
            >{{ labels.t('hardDelete') }}</UButton
          >
        </div>
      </template>
    </UModal>
  </div>
</template>
