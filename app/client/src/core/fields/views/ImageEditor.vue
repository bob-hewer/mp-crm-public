<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
import { LocalizedError } from '@core/i18n/localized-error';
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import UFileUpload from '@nuxt/ui/components/FileUpload.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import {
  CircleStencil,
  Cropper,
  Preview,
  RectangleStencil,
  type CropperResult,
} from 'vue-advanced-cropper';
import 'vue-advanced-cropper/dist/style.css';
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
const cropper = useTemplateRef<InstanceType<typeof Cropper>>('cropper');
const selection = ref<File | null>(null);
const open = ref(false),
  busy = ref(false),
  error = ref<unknown>('');
const errorMessage = computed(() =>
  error.value ? publicErrorDescription(error.value) : undefined,
);
const source = ref('');
const cropPreview = shallowRef<Pick<CropperResult, 'coordinates' | 'image'>>();
const initialCrop = ref<{ width: number; height: number; left: number; top: number }>();
const minimumSide = ref(1);
let original: File | undefined;
let retainedOriginal: string | undefined;
let revision = 0;
const immutable = computed(() => props.readOnly || props.variant === 'none');
const current = computed(() => {
  try {
    return imageSchema.parse(JSON.parse(String(props.input)));
  } catch {
    return undefined;
  }
});
const cover = computed(() => props.field.config['mode'] === 'cover');
function release() {
  if (source.value) URL.revokeObjectURL(source.value);
  source.value = '';
  original = undefined;
  retainedOriginal = undefined;
  cropPreview.value = undefined;
}
async function load(file: File, attempt: number, previous?: RecordImage) {
  const loaded = await createImageBitmap(file);
  const { width, height } = loaded;
  loaded.close();
  if (attempt !== revision) return;
  if (width * height > 40_000_000) throw new LocalizedError('fieldsImageTooLargeMaximum40MP');
  release();
  original = file;
  retainedOriginal = previous?.original;
  minimumSide.value = Math.max(1, Math.min(width, height) / 8);
  source.value = URL.createObjectURL(file);
  const scale = Math.max(width, height);
  const side = previous ? previous.crop.size * scale : Math.min(width, height);
  initialCrop.value = {
    width: side,
    height: side,
    left: previous ? previous.crop.x * scale : (width - side) / 2,
    top: previous ? previous.crop.y * scale : (height - side) / 2,
  };
  open.value = true;
}
function selectionFailed(cause: unknown) {
  error.value = cause;
  emit('pending', { input: String(props.input), invalid: true });
}
function rejectSelection() {
  if (!immutable.value && !props.disabled && !busy.value)
    selectionFailed(new LocalizedError('fieldsSelectAPNGJPEGWebPOrGIF'));
}
async function selected(file: File | null | undefined) {
  if (!file || immutable.value || props.disabled || busy.value) return;
  const attempt = ++revision;
  selection.value = file;
  await nextTick();
  selection.value = null;
  error.value = '';
  try {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type))
      throw new LocalizedError('fieldsSelectAPNGJPEGWebPOrGIF');
    await load(file, attempt);
  } catch (cause) {
    if (attempt === revision) selectionFailed(cause);
  }
}
function dismissSelectionError() {
  error.value = '';
  emit('pending', undefined);
}
async function recrop() {
  const image = current.value;
  if (!props.objectKey || !image || immutable.value || props.disabled || busy.value) return;
  const attempt = ++revision;
  busy.value = true;
  error.value = '';
  try {
    const [content, info] = await Promise.all([
      api.content(props.objectKey, image.original),
      api.info(props.objectKey, image.original),
    ]);
    if (attempt === revision)
      await load(new File([content], info.filename, { type: content.type }), attempt, image);
  } catch (cause) {
    error.value = cause;
  } finally {
    busy.value = false;
  }
}
function cropChanged({ coordinates, image }: CropperResult) {
  cropPreview.value = { coordinates, image };
}
async function apply() {
  if (!props.objectKey || !original || immutable.value || props.disabled || busy.value) return;
  const result = cropper.value?.getResult();
  if (!result?.canvas || !result.coordinates.width) return;
  const { canvas: cropped, coordinates, image } = result;
  const attempt = revision;
  const { objectKey, recordId, field } = props;
  busy.value = true;
  error.value = '';
  try {
    const originalId =
      retainedOriginal ?? (await api.upload(objectKey, original, recordId, field.key)).id;
    const variants: Record<string, string> = {};
    for (const size of imageSizes) {
      if (attempt !== revision) return;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext('2d');
      if (!context) throw new LocalizedError('fieldsCouldNotPrepareThumbnail');
      context.drawImage(cropped, 0, 0, size, size);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (value) =>
            value ? resolve(value) : reject(new LocalizedError('fieldsCouldNotCreateThumbnail')),
          'image/png',
        ),
      );
      variants[String(size)] = (
        await api.upload(
          objectKey,
          new File([blob], `image-${size}.png`, { type: 'image/png' }),
          recordId,
          field.key,
        )
      ).id;
    }
    if (attempt !== revision) return;
    const max = Math.max(image.width, image.height);
    const value: RecordImage = imageSchema.parse({
      original: originalId,
      variants,
      crop: { x: coordinates.left / max, y: coordinates.top / max, size: coordinates.width / max },
    });
    emit('change', JSON.stringify(value));
    emit('pending', undefined);
    open.value = false;
  } catch (cause) {
    if (attempt === revision) error.value = cause;
  } finally {
    if (attempt === revision) busy.value = false;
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
    revision++;
    resetting = true;
    busy.value = false;
    error.value = '';
    open.value = false;
    resetting = false;
  },
  { flush: 'sync' },
);
onBeforeUnmount(() => {
  revision++;
  release();
});
</script>
<template>
  <div class="grid justify-items-center gap-2">
    <ImageValue
      :value="current"
      :object-key="objectKey"
      :size="cover ? 1024 : 256"
      :cover="cover"
      large
    />
    <FieldErrorTooltip :error="open ? undefined : errorMessage" interactive>
      <template #default="{ invalid: selectionInvalid, describedBy: selectionDescription }">
        <UFileUpload
          v-if="!immutable"
          :id="id"
          :model-value="selection"
          :disabled="disabled || busy"
          :preview="false"
          :size="size"
          accept="image/*"
          variant="button"
          @update:model-value="selected"
          @reject="rejectSelection"
        >
          <template #default="{ open: choose }">
            <UFieldGroup :size="size">
              <UButton
                type="button"
                color="neutral"
                variant="outline"
                icon="i-tabler-photo"
                :aria-label="uiText('fieldsReplaceImage')"
                :aria-invalid="selectionInvalid || invalid || undefined"
                :aria-describedby="selectionDescription ?? describedBy"
                :disabled="disabled || busy"
                @click="choose()"
                >{{ uiText('replace') }}</UButton
              >
              <UButton
                v-if="current"
                type="button"
                variant="outline"
                color="neutral"
                icon="i-tabler-crop"
                square
                :aria-label="uiText('fieldsCrop')"
                :title="uiText('fieldsCrop')"
                :disabled="disabled || busy"
                :aria-invalid="selectionInvalid || undefined"
                :aria-describedby="selectionDescription"
                @click="recrop"
              />
              <UButton
                v-if="current"
                type="button"
                variant="outline"
                color="neutral"
                icon="i-tabler-x"
                square
                :aria-label="uiText('fieldsRemoveImage')"
                :title="uiText('fieldsRemoveImage')"
                :disabled="disabled || busy"
                @click="
                  error = '';
                  emit('pending', undefined);
                  emit('change', '');
                "
              />
            </UFieldGroup>
          </template>
        </UFileUpload>
      </template>
      <template #actions>
        <UButton
          v-if="errorMessage && !open"
          type="button"
          color="neutral"
          variant="link"
          :size="size"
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
        <Cropper
          ref="cropper"
          :src="source"
          :stencil-component="cover ? RectangleStencil : CircleStencil"
          :stencil-props="{ aspectRatio: 1, movable: !busy, resizable: !busy }"
          :default-size="initialCrop"
          :default-position="initialCrop"
          :min-width="minimumSide"
          :min-height="minimumSide"
          :resize-image="!busy"
          :move-image="!busy"
          :canvas="{ width: 1024, height: 1024 }"
          image-restriction="stencil"
          class="aspect-square w-full"
          @change="cropChanged"
        />
        <Preview
          v-if="cropPreview"
          :image="cropPreview.image"
          :coordinates="cropPreview.coordinates"
          :width="64"
          :height="64"
          :aria-label="uiText('fieldsCropPreview')"
          class="mt-2"
          :class="{ 'rounded-full': !cover }"
        />
      </template>
      <template #footer
        ><UButton
          type="button"
          :size="size"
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
            type="button"
            :size="size"
            :loading="busy"
            :disabled="!cropPreview"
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
