import { computed, watch } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import type { RecordEnvelope, TableRecordQuery } from './contracts';
import { useNotifications } from '@core/ui/use-notifications';

export function useTaskAssignmentSeen(record: () => RecordEnvelope | undefined) {
  const api = requireInjection(recordsPort);
  const cache = useQueryClient();
  const notices = useNotifications();
  const displayed = computed(() => {
    const task = record();
    return task?.objectKey === 'Task' && !task.deletedAt ? task : undefined;
  });
  watch(
    [
      () => displayed.value?.id,
      () => displayed.value?.version,
      () => displayed.value?.modelRevision,
    ],
    ([id, version, modelRevision], _previous, cleanup) => {
      if (!id || version === undefined) return;
      const task = { id, version, modelRevision };
      let pending = false;
      let acknowledged = false;
      const controller = new AbortController();
      async function report() {
        if (pending || acknowledged || document.hidden || controller.signal.aborted) return;
        pending = true;
        try {
          const result = await api.markTaskAssignmentSeen(task, controller.signal);
          acknowledged = true;
          if (result.changed) {
            await cache.invalidateQueries({
              queryKey: ['records', 'Task', 'page'],
              predicate: ({ queryKey }) =>
                (queryKey[3] as TableRecordQuery | undefined)?.taskWorkspace?.kind === 'inbox',
            });
          }
        } catch (error) {
          if (!controller.signal.aborted) notices.error(error);
        } finally {
          pending = false;
        }
      }
      function whenVisible() {
        void report();
      }
      document.addEventListener('visibilitychange', whenVisible);
      // A refreshed projection can retry a transient failure for this version.
      const stopRefresh = watch(displayed, whenVisible, { flush: 'post' });
      cleanup(() => {
        stopRefresh();
        controller.abort();
        document.removeEventListener('visibilitychange', whenVisible);
      });
      whenVisible();
    },
    { immediate: true, flush: 'post' },
  );
}
