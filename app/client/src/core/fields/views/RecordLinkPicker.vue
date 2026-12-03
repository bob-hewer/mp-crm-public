<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import RecordPicker from '@core/ui/RecordPicker.vue';
import type { RecordPickerValue } from '@core/ui/record-picker';
import { metadataPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
const uiText = useUiText();
const emit = defineEmits<{ select: [value: RecordPickerValue] }>();
const open = ref(false);
const objectKey = ref('');
const api = requireInjection(metadataPort);
const catalogue = useQuery({
  queryKey: ['rich-text', 'link-objects'],
  enabled: open,
  queryFn: ({ signal }) => api.catalogue(signal),
});
const objects = computed(
  () =>
    catalogue.data.value?.objects
      .filter((item) => item.persistence === 'physical' && item.actions['read'])
      .map((item) => item.key) ?? [],
);
function select(value: RecordPickerValue | RecordPickerValue[] | undefined) {
  if (value && !Array.isArray(value)) {
    emit('select', value);
    open.value = false;
  }
}
</script>
<template>
  <UPopover v-model:open="open">
    <UButton icon="i-tabler-link-plus" variant="ghost" color="neutral" size="sm">{{
      uiText('fieldsRecordLink')
    }}</UButton>
    <template #content>
      <div class="grid w-80 gap-3 p-4">
        <USelect v-model="objectKey" :items="objects" :placeholder="uiText('object')" />
        <RecordPicker v-if="objectKey" :object-key="objectKey" @update:model-value="select" />
      </div>
    </template>
  </UPopover>
</template>
