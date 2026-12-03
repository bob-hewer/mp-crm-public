<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import FileUpload from '@core/collaboration/FileUpload.vue';
import AttachmentLinks from '@core/collaboration/AttachmentLinks.vue';
import type { Attachment } from '@core/collaboration/api';
import type { ControlProps } from './control-props';
import type { ControlDraft } from '@core/forms/record-draft';
const uiText = useUiText();
const props = defineProps<ControlProps>();
const emit = defineEmits<{ change: [value: string | boolean]; pending: [value?: ControlDraft] }>();
const uploading = ref(false);
const failed = ref(false);
let completed: string[] = [];
watch(
  () => [props.resetKey, props.objectKey, props.recordId, props.field.key],
  () => {
    uploading.value = false;
    failed.value = false;
    completed = [];
  },
  { flush: 'sync' },
);
function busy(value: boolean) {
  uploading.value = value;
  if (value) {
    if (!failed.value) completed = [];
    failed.value = false;
    emit('pending', { input: JSON.stringify([...ids.value, ...completed]), invalid: true });
  } else if (!failed.value) {
    // Publish the new value before clearing pending: clearing a pristine draft
    // can synchronously reset its quiet session and discard this batch.
    const value = completed.length ? JSON.stringify([...ids.value, ...completed]) : undefined;
    completed = [];
    if (value !== undefined) emit('change', value);
    emit('pending', undefined);
  }
}
function cancel() {
  completed = [];
  failed.value = false;
  emit('pending', undefined);
}
const ids = computed<string[]>(() =>
  props.input ? (JSON.parse(String(props.input)) as string[]) : [],
);
function uploaded(file: Attachment) {
  completed.push(file.id);
  emit('pending', { input: JSON.stringify([...ids.value, ...completed]), invalid: true });
}
function remove(id: string) {
  emit('change', JSON.stringify(ids.value.filter((item) => item !== id)));
}
</script>
<template>
  <div v-if="objectKey" class="grid gap-3">
    <div v-for="attachmentId in ids" :key="attachmentId" class="flex items-center gap-2">
      <AttachmentLinks :object-key="objectKey" :ids="[attachmentId]" />
      <UButton
        v-if="!disabled && !readOnly"
        :disabled="uploading || failed"
        icon="i-tabler-x"
        :aria-label="uiText('fieldsRemoveFromField')"
        variant="link"
        color="neutral"
        @click="remove(attachmentId)"
      />
    </div>
    <FileUpload
      :object-key="objectKey"
      :field-key="field.key"
      :record-id="recordId"
      :disabled="disabled || readOnly"
      :reset-key="resetKey"
      :invalid="invalid"
      :described-by="describedBy"
      @busy="busy"
      @uploaded="uploaded"
      @failed="failed = true"
      @cancelled="cancel"
    />
  </div>
</template>
