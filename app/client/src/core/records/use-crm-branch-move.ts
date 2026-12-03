import { computed, onScopeDispose, shallowRef } from 'vue';
import { responseCommitIds } from '@core/http/commit-receipts';
import { invalidateRecords } from '@core/query/invalidation';
import { useQueryClient } from '@tanstack/vue-query';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import type { RecordEnvelope } from './contracts';

export function useCrmBranchMove() {
  const api = requireInjection(recordsPort);
  const labels = useLabels();
  const cache = useQueryClient();
  const pending = shallowRef<(confirmed: boolean) => void>();
  function settle(confirmed: boolean) {
    const reply = pending.value;
    pending.value = undefined;
    reply?.(confirmed);
  }
  onScopeDispose(() => settle(false));
  const disclosure = computed(() => ({
    open: !!pending.value,
    title: labels.t('taskMoveTitle'),
    description: labels.t('taskMovePrivateBranchDescription'),
    onConfirm: () => settle(true),
    'onUpdate:open': (open: boolean) => {
      if (!open) settle(false);
    },
  }));
  const move = async (
    record: RecordEnvelope,
    modelRevision: string,
    destination: {
      crmObject: string;
      crmRecordId?: string;
      parentId?: string;
      detachRecord?: boolean;
      linkOnly?: boolean;
    },
  ) => {
    const input = {
      ...destination,
      modelRevision,
      expectedVersion: record.version,
      timeZone: effectiveZone(labels.timeZone.value),
      confirmed: false,
    };
    let result = await api.moveTaskToList(record.id, input);
    if (result.confirmationRequired) {
      const confirmed = await new Promise<boolean>((resolve) => {
        settle(false);
        pending.value = resolve;
      });
      if (!confirmed) return false;
      result = await api.moveTaskToList(record.id, {
        ...input,
        confirmed: true,
      });
    }
    await Promise.all([
      invalidateRecords(
        cache,
        { Task: null },
        { Task: null },
        new Set(),
        responseCommitIds(result),
      ),
      cache.invalidateQueries({ queryKey: ['task-list-location'] }),
    ]);
    return true;
  };
  return { move, disclosure };
}
