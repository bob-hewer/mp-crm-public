<script setup lang="ts">
import UModal from '@nuxt/ui/components/Modal.vue';
import { useLabels } from '@core/i18n/use-labels';
import RecordCreate from '@core/records/views/RecordCreate.vue';
import { ref } from 'vue';
defineProps<{ open: boolean }>();
const emit = defineEmits<{ 'update:open': [value: boolean] }>();
const labels = useLabels();
const form = ref<InstanceType<typeof RecordCreate>>();
async function close(open: boolean) {
  if (!open && (!form.value || (await form.value.requestLeave()))) emit('update:open', false);
}
</script>
<template>
  <UModal :open="open" :title="labels.t('create')" :dismissible="false" @update:open="close">
    <template #body
      ><RecordCreate
        object-key="User"
        notify-on-leave
        ref="form"
        v-if="open"
        @created="emit('update:open', false)"
        @cancel="emit('update:open', false)"
    /></template>
  </UModal>
</template>
