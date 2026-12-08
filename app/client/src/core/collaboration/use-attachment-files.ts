import { useQuery } from '@tanstack/vue-query';
import { computed, ref } from 'vue';
import { requireInjection } from '@core/runtime/injection';
import { collaborationPort, type Attachment } from './api';
import { useCollaborationTabActive } from './use-active-tab';

export function useAttachmentFiles(objectKey: () => string, ids: () => readonly string[]) {
  const api = requireInjection(collaborationPort);
  const active = useCollaborationTabActive();
  const query = useQuery({
    queryKey: computed(() => ['records', objectKey(), 'attachment-info', ids()]),
    async queryFn({ signal }) {
      const results = await Promise.allSettled(
        ids().map((id) => api.info(objectKey(), id, signal)),
      );
      const files: Attachment[] = [];
      let error: unknown;
      for (const result of results) {
        if (result.status === 'fulfilled') files.push(result.value);
        else error ??= result.reason;
      }
      if (!files.length && error) throw error;
      return { files, error };
    },
    enabled: computed(() => active.value && ids().length > 0),
  });
  const failure = ref<unknown>();
  const files = computed(() => query.data.value?.files);
  const error = computed(() => failure.value ?? query.error.value ?? query.data.value?.error);
  async function download(id: string) {
    failure.value = undefined;
    try {
      await api.download(objectKey(), id);
    } catch (cause) {
      failure.value = cause;
    }
  }
  return { files, error, reload: query.refetch, download };
}
