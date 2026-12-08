<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import UChatAttachment from '@nuxt/ui/components/ChatAttachment.vue';
import { formatFileSize } from '@nuxt/ui/utils/file';
import ErrorState from '@core/ui/ErrorState.vue';
import { useUiText } from '@core/i18n/ui-text';
import type { FieldSize } from '@core/fields/field-theme';
import { useAttachmentFiles } from './use-attachment-files';
const props = defineProps<{ objectKey: string; ids: string[]; size?: FieldSize }>();
const uiText = useUiText();
const { files, download, error, reload } = useAttachmentFiles(
  () => props.objectKey,
  () => props.ids,
);
</script>
<template>
  <div class="flex flex-wrap gap-2">
    <div
      v-for="file in files"
      :key="file.id"
      data-attachment-row
      class="inline-flex min-w-0 items-center"
    >
      <UChatAttachment
        :size="size ?? 'sm'"
        :name="file.filename"
        :description="formatFileSize(file.size)"
        :ui="{ root: 'min-w-0' }"
      />
      <UButton
        type="button"
        icon="i-tabler-file-download"
        variant="link"
        color="neutral"
        :size="size"
        :aria-label="`${uiText('download')} ${file.filename}`"
        @click="download(file.id)"
      />
    </div>
    <ErrorState v-if="error" :error="error" @retry="reload" />
  </div>
</template>
