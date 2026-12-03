<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import { useInfiniteQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import { collaborationPort } from './api';
import { requireInjection } from '@core/runtime/injection';
import FileUpload from './FileUpload.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useActiveCollaborationTab } from './use-active-tab';
const uiText = useUiText();
const props = defineProps<{ objectKey: string; recordId: string; canAttach: boolean }>();
const api = requireInjection(collaborationPort);
const error = ref<unknown>('');
const active = useActiveCollaborationTab();
const cache = useQueryClient();
const query = useInfiniteQuery({
  queryKey: computed(() => ['records', props.objectKey, props.recordId, 'attachments']),
  initialPageParam: 0,
  enabled: active,
  queryFn: ({ pageParam, signal }) =>
    api.attachments(props.objectKey, props.recordId, pageParam, signal),
  getNextPageParam: (last) => last.nextOffset ?? undefined,
});
const items = computed(() => query.data.value?.pages.flatMap((page) => page.items) ?? []);
async function download(id: string) {
  error.value = '';
  try {
    await api.download(props.objectKey, id);
  } catch (cause) {
    error.value = cause;
  }
}
</script>
<template>
  <div class="grid gap-4">
    <FileUpload
      v-if="canAttach"
      :object-key="objectKey"
      :record-id="recordId"
      @uploaded="
        cache.invalidateQueries({ queryKey: ['records', objectKey, recordId, 'attachments'] })
      "
    />
    <ErrorState v-if="query.error.value" :error="query.error.value" @retry="query.refetch()" />
    <p v-if="!items.length && !query.isPending.value" class="text-muted">
      {{ uiText('collaborationNoAttachmentsYet') }}
    </p>
    <div
      v-for="file in items"
      :key="file.id"
      class="flex items-center justify-between gap-3 rounded border border-default p-3"
    >
      <span
        >{{ file.filename }}
        <small class="text-muted"
          >{{ Math.ceil(file.size / 1024) }} {{ uiText('collaborationKB') }}</small
        ></span
      >
      <UButton
        icon="i-tabler-download"
        color="neutral"
        variant="ghost"
        :aria-label="uiText('download')"
        @click="download(file.id)"
      />
    </div>
    <ErrorState v-if="error" :error="error" />
    <UButton
      v-if="query.hasNextPage.value"
      variant="outline"
      color="neutral"
      :loading="query.isFetchingNextPage.value"
      @click="query.fetchNextPage()"
      >{{ uiText('collaboration50More') }}</UButton
    >
  </div>
</template>
