<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { createReusableTemplate } from '@vueuse/core';
import UButton from '@nuxt/ui/components/Button.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import UFileUpload, { type FileUploadItem } from '@nuxt/ui/components/FileUpload.vue';
import UProgress from '@nuxt/ui/components/Progress.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { collaborationPort, type Attachment } from './api';
import { requireInjection } from '@core/runtime/injection';
import type { FieldSize } from '@core/fields/field-theme';
import { useAttachmentFiles } from './use-attachment-files';
const uiText = useUiText();
const props = defineProps<{
  objectKey: string;
  recordId?: string;
  fieldKey?: string;
  disabled?: boolean;
  compact?: boolean;
  area?: boolean;
  size?: FieldSize;
  existingIds?: string[];
  iconOnly?: boolean;
  resetKey?: number;
  invalid?: boolean;
  describedBy?: string;
}>();
const emit = defineEmits<{
  uploaded: [file: Attachment];
  busy: [value: boolean];
  failed: [];
  cancelled: [];
  remove: [id: string];
}>();
const api = requireInjection(collaborationPort);
const [DefineTrigger, UploadTrigger] = createReusableTemplate<{
  open: () => void;
  invalid?: boolean;
  describedBy?: string;
}>({ inheritAttrs: false });
const saved = useAttachmentFiles(
  () => props.objectKey,
  () => (props.area ? (props.existingIds ?? []) : []),
);
interface StoredFile extends FileUploadItem {
  id: string;
  filename: string;
}
const stored = computed<StoredFile[]>(() =>
  // Nuxt keys the rendered model by name. Attachment IDs stay unique even for
  // several uploads with the same original filename.
  (saved.files.value ?? []).map(({ id, filename, size }) => ({ id, name: id, filename, size })),
);
const busy = ref(false);
const progress = ref(0);
const total = ref(0);
const error = ref<unknown>('');
const errorMessage = computed(() =>
  error.value ? publicErrorDescription(error.value) : undefined,
);
let operation: AbortController | undefined;
let remaining: File[] = [];
function cancel() {
  operation?.abort();
  operation = undefined;
  busy.value = false;
  error.value = '';
  remaining = [];
}
function discard() {
  const wasBusy = busy.value;
  cancel();
  emit('cancelled');
  if (wasBusy) emit('busy', false);
}
watch(() => [props.resetKey, props.objectKey, props.recordId, props.fieldKey], cancel, {
  flush: 'sync',
});
onBeforeUnmount(cancel);
function selected(value: (File | StoredFile)[] | null | undefined) {
  if (busy.value || props.disabled || !value) return;
  const selectedFiles = value.filter((file): file is File => file instanceof File);
  if (selectedFiles.length) {
    remaining = selectedFiles;
    void upload();
    return;
  }
  const removed = stored.value.find(
    ({ id }) => !value.some((file) => 'id' in file && file.id === id),
  );
  if (removed) emit('remove', removed.id);
}
async function upload() {
  if (!remaining.length || busy.value || props.disabled) return;
  const current = (operation = new AbortController());
  const { objectKey, recordId, fieldKey } = props;
  total.value = remaining.length;
  progress.value = 0;
  busy.value = true;
  emit('busy', true);
  error.value = '';
  try {
    while (remaining.length) {
      const file = remaining[0]!;
      const uploaded = await api.upload(objectKey, file, recordId, fieldKey, current.signal);
      if (operation !== current) return;
      remaining.shift();
      progress.value++;
      emit('uploaded', uploaded);
    }
  } catch (cause) {
    if (operation === current) {
      error.value = cause;
      emit('failed');
    }
  } finally {
    if (operation === current) {
      operation = undefined;
      busy.value = false;
      emit('busy', false);
    }
  }
}
</script>
<template>
  <div class="grid min-w-0 gap-2">
    <DefineTrigger v-slot="{ open, invalid: triggerInvalid, describedBy: triggerDescription }">
      <UButton
        icon="i-tabler-paperclip"
        type="button"
        :aria-label="iconOnly ? uiText('collaborationAttachFiles') : undefined"
        :aria-busy="busy"
        :aria-invalid="triggerInvalid || invalid || undefined"
        :aria-describedby="triggerDescription ?? describedBy"
        :size="size"
        :variant="compact ? 'ghost' : 'outline'"
        color="neutral"
        :disabled="disabled || busy"
        @click="open()"
        ><template v-if="!iconOnly">{{
          compact ? uiText('collaborationFile') : uiText('collaborationUploadFiles')
        }}</template></UButton
      >
    </DefineTrigger>
    <FieldErrorTooltip :error="errorMessage" interactive>
      <template #default="{ invalid: uploadInvalid, describedBy: uploadDescription }">
        <UFileUpload
          :model-value="stored"
          multiple
          reset
          variant="area"
          layout="list"
          :disabled="disabled || busy"
          :interactive="false"
          :dropzone="area"
          :file-delete="false"
          :file-image="false"
          :size="size"
          :color="uploadInvalid || invalid ? 'error' : 'neutral'"
          :highlight="uploadInvalid || invalid"
          @update:model-value="selected"
        >
          <template v-if="!area" #default="{ open }">
            <UploadTrigger
              :open="open"
              :invalid="uploadInvalid"
              :described-by="uploadDescription"
            />
          </template>
          <template v-else #actions="{ open }">
            <UploadTrigger
              :open="open"
              :invalid="uploadInvalid"
              :described-by="uploadDescription"
            />
          </template>
          <template #file-name="{ file }">{{
            'filename' in file ? file.filename : file.name
          }}</template>
          <template #file-trailing="{ file, index, removeFile }">
            <UFieldGroup v-if="'id' in file" :size="size">
              <UButton
                type="button"
                color="neutral"
                variant="outline"
                icon="i-tabler-file-download"
                :aria-label="`${uiText('download')} ${file.filename}`"
                @click="saved.download(file.id)"
              />
              <UButton
                v-if="!disabled"
                type="button"
                color="neutral"
                variant="outline"
                icon="i-tabler-x"
                :aria-label="`${uiText('fieldsRemoveFromField')} ${file.filename}`"
                :disabled="busy || Boolean(error)"
                @click="removeFile(index)"
              />
            </UFieldGroup>
          </template>
        </UFileUpload>
      </template>
      <template #actions>
        <UFieldGroup :size="size">
          <UButton
            type="button"
            color="neutral"
            variant="link"
            :disabled="disabled || busy"
            @click="upload"
            >{{ uiText('collaborationRetryUpload') }}</UButton
          >
          <UButton type="button" color="neutral" variant="link" :disabled="busy" @click="discard">{{
            uiText('collaborationCancelUpload')
          }}</UButton>
        </UFieldGroup>
      </template>
    </FieldErrorTooltip>
    <UFieldGroup v-if="busy" :size="size" class="items-center gap-2">
      <UProgress
        :model-value="progress || undefined"
        :max="total"
        :aria-label="uiText('collaborationUploadFiles')"
        :size="size"
      />
      <UButton
        type="button"
        variant="link"
        color="neutral"
        icon="i-tabler-x"
        :aria-label="uiText('collaborationCancelUpload')"
        @click="discard"
      />
    </UFieldGroup>
    <ErrorState v-if="saved.error.value" :error="saved.error.value" @retry="saved.reload" />
  </div>
</template>
