<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { collaborationPort, type Attachment } from './api';
import { requireInjection } from '@core/runtime/injection';
const uiText = useUiText();
const props = defineProps<{
  objectKey: string;
  recordId?: string;
  fieldKey?: string;
  disabled?: boolean;
  compact?: boolean;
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
}>();
const api = requireInjection(collaborationPort);
const input = ref<HTMLInputElement>();
const busy = ref(false);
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
  if (input.value) input.value.value = '';
}
function discard() {
  cancel();
  emit('cancelled');
}
watch(() => [props.resetKey, props.objectKey, props.recordId, props.fieldKey], cancel, {
  flush: 'sync',
});
onBeforeUnmount(cancel);
async function selected(event: Event) {
  const element = event.target as HTMLInputElement;
  if (!element.files?.length || busy.value || props.disabled) return;
  remaining = Array.from(element.files);
  await upload();
}
async function upload() {
  if (!remaining.length || busy.value || props.disabled) return;
  const current = (operation = new AbortController());
  const { objectKey, recordId, fieldKey } = props;
  busy.value = true;
  emit('busy', true);
  error.value = '';
  try {
    while (remaining.length) {
      const file = remaining[0]!;
      const uploaded = await api.upload(objectKey, file, recordId, fieldKey, current.signal);
      if (operation !== current) return;
      remaining.shift();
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
      if (input.value) input.value.value = '';
    }
  }
}
</script>
<template>
  <div>
    <input
      ref="input"
      type="file"
      multiple
      hidden
      :disabled="disabled || busy"
      @change="selected"
    />
    <FieldErrorTooltip :error="errorMessage" interactive>
      <template #default="{ invalid, describedBy }">
        <UButton
          :icon="busy ? 'i-tabler-loader-2' : 'i-tabler-paperclip'"
          :ui="{ leadingIcon: busy ? 'animate-spin' : undefined }"
          type="button"
          :aria-label="iconOnly ? uiText('collaborationAttachFiles') : undefined"
          :aria-busy="busy"
          :aria-invalid="invalid || props.invalid || undefined"
          :aria-describedby="describedBy ?? props.describedBy"
          :size="compact ? 'xs' : undefined"
          :variant="compact ? 'ghost' : 'outline'"
          color="neutral"
          :disabled="disabled"
          @click="!busy && input?.click()"
          ><template v-if="!iconOnly">{{
            compact ? uiText('collaborationFile') : uiText('collaborationUploadFiles')
          }}</template></UButton
        >
      </template>
      <template #actions>
        <div class="flex gap-2">
          <UButton
            type="button"
            color="neutral"
            variant="link"
            size="xs"
            class="p-0 text-white underline hover:text-white"
            :disabled="disabled || busy"
            @click="upload"
            >{{ uiText('collaborationRetryUpload') }}</UButton
          >
          <UButton
            type="button"
            color="neutral"
            variant="link"
            size="xs"
            class="p-0 text-white underline hover:text-white"
            :disabled="busy"
            @click="discard"
            >{{ uiText('collaborationCancelUpload') }}</UButton
          >
        </div>
      </template>
    </FieldErrorTooltip>
  </div>
</template>
