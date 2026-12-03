<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { LocalizedError } from '@core/i18n/localized-error';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import ImageValue from './ImageValue.vue';
import type { ControlProps } from './control-props';
import type { ControlDraft } from '@core/forms/record-draft';
import { requireInjection } from '@core/runtime/injection';
import { collaborationPort } from '@core/collaboration/api';
import { imageSchema, imageSizes, type RecordImage } from '../image';
const uiText = useUiText();
const props = defineProps<ControlProps>();
const emit = defineEmits<{ change: [value: string]; pending: [value?: ControlDraft] }>();
const api = requireInjection(collaborationPort);
const input = ref<HTMLInputElement>();
const open = ref(false),
  busy = ref(false),
  error = ref<unknown>('');
const errorMessage = computed(() =>
  error.value ? publicErrorDescription(error.value) : undefined,
);
const source = ref('');
const sourceWidth = ref(1),
  sourceHeight = ref(1);
const zoom = ref(1),
  horizontal = ref(50),
  vertical = ref(50);
let bitmap: ImageBitmap | undefined;
let original: File | undefined;
let retainedOriginal: string | undefined;
const current = computed(() => {
  try {
    return imageSchema.parse(JSON.parse(String(props.input)));
  } catch {
    return undefined;
  }
});
const cover = computed(() => props.field.config['mode'] === 'cover');
const side = computed(() => Math.min(sourceWidth.value, sourceHeight.value) / zoom.value);
const left = computed(() => ((sourceWidth.value - side.value) * horizontal.value) / 100);
const top = computed(() => ((sourceHeight.value - side.value) * vertical.value) / 100);
const preview = computed(() => ({
  width: `${(sourceWidth.value / side.value) * 100}%`,
  height: `${(sourceHeight.value / side.value) * 100}%`,
  left: `${(-left.value / side.value) * 100}%`,
  top: `${(-top.value / side.value) * 100}%`,
}));
function release() {
  if (source.value) URL.revokeObjectURL(source.value);
  source.value = '';
  bitmap?.close();
  bitmap = undefined;
}
async function load(file: File, recrop = false) {
  const loaded = await createImageBitmap(file);
  if (loaded.width * loaded.height > 40_000_000) {
    loaded.close();
    throw new LocalizedError('fieldsImageTooLargeMaximum40MP');
  }
  release();
  bitmap = loaded;
  original = file;
  retainedOriginal = recrop ? current.value?.original : undefined;
  sourceWidth.value = loaded.width;
  sourceHeight.value = loaded.height;
  source.value = URL.createObjectURL(file);
  zoom.value = 1;
  horizontal.value = 50;
  vertical.value = 50;
  if (recrop && current.value) {
    const max = Math.max(loaded.width, loaded.height),
      crop = current.value.crop;
    const cropSide = crop.size * max;
    zoom.value = Math.min(8, Math.max(1, Math.min(loaded.width, loaded.height) / cropSide));
    horizontal.value =
      loaded.width === cropSide ? 50 : ((crop.x * max) / (loaded.width - cropSide)) * 100;
    vertical.value =
      loaded.height === cropSide ? 50 : ((crop.y * max) / (loaded.height - cropSide)) * 100;
  }
  open.value = true;
}
async function selected(event: Event) {
  const element = event.target as HTMLInputElement,
    file = element.files?.[0];
  element.value = '';
  if (!file || props.disabled || busy.value) return;
  error.value = '';
  try {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type))
      throw new LocalizedError('fieldsSelectAPNGJPEGWebPOrGIF');
    await load(file);
  } catch (cause) {
    error.value = cause;
    emit('pending', { input: String(props.input), invalid: true });
  }
}
function dismissSelectionError() {
  error.value = '';
  emit('pending', undefined);
}
async function recrop() {
  if (!props.objectKey || !current.value || props.disabled || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const [content, info] = await Promise.all([
      api.content(props.objectKey, current.value.original),
      api.info(props.objectKey, current.value.original),
    ]);
    await load(new File([content], info.filename), true);
  } catch (cause) {
    error.value = cause;
  } finally {
    busy.value = false;
  }
}
async function apply() {
  if (!props.objectKey || !bitmap || !original || props.disabled || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const originalId =
      retainedOriginal ??
      (await api.upload(props.objectKey, original, props.recordId, props.field.key)).id;
    const variants: Record<string, string> = {};
    for (const size of imageSizes) {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext('2d');
      if (!context) throw new LocalizedError('fieldsCouldNotPrepareThumbnail');
      context.drawImage(bitmap, left.value, top.value, side.value, side.value, 0, 0, size, size);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (value) =>
            value ? resolve(value) : reject(new LocalizedError('fieldsCouldNotCreateThumbnail')),
          'image/png',
        ),
      );
      variants[String(size)] = (
        await api.upload(
          props.objectKey,
          new File([blob], `image-${size}.png`, { type: 'image/png' }),
          props.recordId,
          props.field.key,
        )
      ).id;
    }
    const max = Math.max(sourceWidth.value, sourceHeight.value);
    const value: RecordImage = imageSchema.parse({
      original: originalId,
      variants,
      crop: { x: left.value / max, y: top.value / max, size: side.value / max },
    });
    emit('change', JSON.stringify(value));
    emit('pending', undefined);
    open.value = false;
  } catch (cause) {
    error.value = cause;
  } finally {
    busy.value = false;
  }
}
let resetting = false;
watch(
  open,
  (value) => {
    if (!resetting)
      emit('pending', value ? { input: String(props.input), invalid: true } : undefined);
    if (!value) {
      error.value = '';
      release();
    }
  },
  { flush: 'sync' },
);
watch(
  () => props.resetKey,
  () => {
    resetting = true;
    error.value = '';
    open.value = false;
    resetting = false;
  },
  { flush: 'sync' },
);
onBeforeUnmount(release);
</script>
<template>
  <div class="record-image-editor">
    <input
      ref="input"
      type="file"
      accept="image/png,image/jpeg,image/webp,image/gif"
      hidden
      :disabled="disabled || busy"
      @change="selected"
    />
    <FieldErrorTooltip :error="open ? undefined : errorMessage" interactive>
      <template #default="{ invalid: selectionInvalid, describedBy: selectionDescription }">
        <button
          type="button"
          class="record-image-editor__preview"
          :disabled="disabled || busy"
          :aria-invalid="selectionInvalid || invalid || undefined"
          :aria-describedby="selectionDescription ?? describedBy"
          :aria-label="uiText('fieldsReplaceImage')"
          @click="input?.click()"
        >
          <ImageValue
            :value="current"
            :object-key="objectKey"
            :size="cover ? 1024 : 256"
            :cover="cover"
            large
          />
          <span v-if="!disabled" class="record-image-editor__hint">{{ uiText('replace') }}</span>
        </button>
        <div v-if="!disabled && current" class="flex justify-center gap-1">
          <UButton
            size="xs"
            variant="link"
            color="neutral"
            icon="i-tabler-crop"
            :disabled="busy"
            :aria-invalid="selectionInvalid || undefined"
            :aria-describedby="selectionDescription"
            @click="recrop"
            >{{ uiText('fieldsCrop') }}</UButton
          >
          <UButton
            size="xs"
            variant="link"
            color="neutral"
            icon="i-tabler-x"
            :disabled="busy"
            @click="
              error = '';
              emit('pending', undefined);
              emit('change', '');
            "
            >{{ uiText('fieldsRemoveImage') }}</UButton
          >
        </div>
      </template>
      <template #actions>
        <UButton
          v-if="errorMessage && !open"
          type="button"
          color="neutral"
          variant="link"
          size="xs"
          class="justify-self-start p-0 text-white underline hover:text-white"
          :disabled="busy"
          data-cancel-image-selection
          @click="dismissSelectionError"
          >{{ uiText('fieldsCancelSelection') }}</UButton
        >
      </template>
    </FieldErrorTooltip>
    <UModal
      v-model:open="open"
      :title="uiText('fieldsCropImage')"
      :dismissible="!busy"
      :close="!busy"
      :ui="{ content: 'max-w-md' }"
    >
      <template #body>
        <div class="image-crop-preview" :class="{ 'image-crop-preview--avatar': !cover }">
          <img :src="source" :style="preview" :alt="uiText('fieldsCropPreview')" />
        </div>
        <label class="image-crop-control"
          >{{ uiText('fieldsZoom')
          }}<input v-model.number="zoom" type="range" min="1" max="8" step="0.01" :disabled="busy"
        /></label>
        <label class="image-crop-control"
          >{{ uiText('fieldsHorizontalPosition')
          }}<input
            v-model.number="horizontal"
            type="range"
            min="0"
            max="100"
            step="0.1"
            :disabled="busy"
        /></label>
        <label class="image-crop-control"
          >{{ uiText('fieldsVerticalPosition')
          }}<input
            v-model.number="vertical"
            type="range"
            min="0"
            max="100"
            step="0.1"
            :disabled="busy"
        /></label>
      </template>
      <template #footer
        ><UButton
          size="sm"
          color="neutral"
          variant="ghost"
          :disabled="busy"
          @click="open = false"
          >{{ uiText('cancel') }}</UButton
        ><FieldErrorTooltip
          v-slot="{ invalid: applyInvalid, describedBy: applyDescription }"
          :error="errorMessage"
        >
          <UButton
            size="sm"
            :loading="busy"
            :aria-invalid="applyInvalid || undefined"
            :aria-describedby="applyDescription"
            @click="apply"
            >{{ uiText('fieldsUseImage') }}</UButton
          >
        </FieldErrorTooltip></template
      >
    </UModal>
  </div>
</template>
<style scoped>
.record-image-editor {
  width: 100%;
  text-align: center;
}
.record-image-editor__preview {
  display: block;
  position: relative;
  width: 100%;
  border: 0;
  padding: 0;
  background: none;
}
.record-image-editor__hint {
  position: absolute;
  bottom: 8px;
  left: 50%;
  transform: translateX(-50%);
  padding: 2px 8px;
  border-radius: 4px;
  background: #0009;
  color: white;
  font-size: 11px;
  opacity: 0;
}
.record-image-editor__preview:is(:hover, :focus-visible) .record-image-editor__hint {
  opacity: 1;
}
.image-crop-preview {
  position: relative;
  width: 100%;
  aspect-ratio: 1;
  overflow: hidden;
  border-radius: 6px;
  background: var(--surface-muted);
}
.image-crop-preview--avatar {
  border-radius: 50%;
}
.image-crop-preview img {
  position: absolute;
  max-width: none;
}
.image-crop-control {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  margin-top: 12px;
  font-size: 13px;
}
</style>
