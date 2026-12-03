<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import UModal from '@nuxt/ui/components/Modal.vue';
import UButton from '@nuxt/ui/components/Button.vue';
const uiText = useUiText();
withDefaults(defineProps<{ open: boolean; busy: boolean; title?: string }>(), {
  title: translateUi('formsTheRecordHasChangedSaveYourChanges'),
});
const emit = defineEmits<{ save: []; discard: []; cancel: [] }>();
</script>

<template>
  <UModal :open="open" :title="title" :dismissible="!busy" @update:open="!$event && emit('cancel')">
    <template #footer>
      <div class="ml-auto flex gap-2">
        <UButton :loading="busy" @click="emit('save')">{{ uiText('yes') }}</UButton>
        <UButton color="neutral" variant="outline" :disabled="busy" @click="emit('discard')">{{
          uiText('no')
        }}</UButton>
        <UButton color="neutral" variant="ghost" :disabled="busy" @click="emit('cancel')">{{
          uiText('cancel')
        }}</UButton>
      </div>
    </template>
  </UModal>
</template>
