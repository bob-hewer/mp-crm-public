<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { collaborationPort } from './api';
import { requireInjection } from '@core/runtime/injection';
import { useCollaborationTabActive } from './use-active-tab';
import ErrorState from '@core/ui/ErrorState.vue';
const props = defineProps<{ objectKey: string; ids: string[] }>();
const api = requireInjection(collaborationPort);
const error = ref<unknown>('');
const active = useCollaborationTabActive();
const query = useQuery({
  queryKey: computed(() => ['records', props.objectKey, 'attachment-info', props.ids]),
  queryFn: ({ signal }) =>
    Promise.all(props.ids.map((id) => api.info(props.objectKey, id, signal))),
  enabled: computed(() => active.value && props.ids.length > 0),
});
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
  <div class="flex flex-wrap gap-2">
    <UButton
      v-for="file in query.data.value"
      :key="file.id"
      icon="i-tabler-file-download"
      variant="soft"
      color="neutral"
      @click="download(file.id)"
      >{{ file.filename }}</UButton
    >
    <ErrorState
      v-if="query.error.value || error"
      :error="query.error.value ?? error"
      @retry="query.refetch()"
    />
  </div>
</template>
