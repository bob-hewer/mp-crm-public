<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { reloadForClientUpdate } from '@core/forms/use-draft-unload-guard';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useClientUpdate } from './use-client-update';

const uiText = useUiText();
const updateRequired = useClientUpdate();
</script>
<template>
  <UModal
    :open="updateRequired"
    :dismissible="false"
    :close="false"
    :title="uiText('uiApplicationUpdated')"
    :description="uiText('uiReloadThePageToContinueUsingThe')"
  >
    <template #footer
      ><UButton :label="uiText('reload')" @click="reloadForClientUpdate"
    /></template>
  </UModal>
</template>
