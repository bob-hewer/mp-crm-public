import { translateUi } from '@core/i18n/ui-text';
import { computed, inject, ref, toValue, type MaybeRefOrGetter } from 'vue';
import { recordActionsPort, type RecordAction } from './action-port';
import { actionScope } from './action-scope';
import { useRecordActionCatalogue } from './use-record-action-catalogue';
import { useNotifications } from '@core/ui/use-notifications';

// Published workflow actions accept at most 500 records per invocation.
const maxSelection = 500;

export function useRecordActionInvocation(
  objectKey: MaybeRefOrGetter<string>,
  surface: MaybeRefOrGetter<string>,
  recordIds: MaybeRefOrGetter<readonly string[]>,
  enabled: MaybeRefOrGetter<boolean> = true,
) {
  const api = inject(recordActionsPort, undefined);
  const notices = useNotifications();
  const busy = ref<string>();
  const pending = new Map<string, string>();
  const scope = computed(() => actionScope(toValue(surface)));
  const query = useRecordActionCatalogue(objectKey, scope, enabled);
  const ordered = computed(() =>
    [...(query.data.value?.items ?? [])]
      .filter(
        (action) =>
          toValue(enabled) &&
          (action.scope ?? (action.target === 'entity' ? 'object' : action.target)) === scope.value,
      )
      .sort(
        (a, b) =>
          a.position - b.position ||
          a.key.localeCompare(b.key) ||
          a.workflowId.localeCompare(b.workflowId),
      ),
  );
  function selectionLimitHint(action: RecordAction) {
    return action.target === 'selection' && toValue(recordIds).length > maxSelection
      ? translateUi('recordsSelectNoMoreThanValue1RecordsFor', maxSelection)
      : undefined;
  }
  function unavailable(action: RecordAction) {
    return (
      !!busy.value ||
      !!selectionLimitHint(action) ||
      (action.target === 'record' && toValue(recordIds).length !== 1) ||
      (action.target === 'selection' && !toValue(recordIds).length)
    );
  }
  async function invoke(action: RecordAction) {
    if (!api || unavailable(action)) return;
    const ids = action.target === 'entity' ? [] : [...toValue(recordIds)];
    const command = JSON.stringify([action.workflowId, toValue(objectKey), scope.value, ids]);
    const key = pending.get(command) ?? crypto.randomUUID();
    pending.set(command, key);
    busy.value = action.workflowId;
    try {
      await api.invoke(action.workflowId, toValue(objectKey), ids, scope.value, key);
      pending.delete(command);
    } catch (error) {
      notices.error(error);
    } finally {
      busy.value = undefined;
    }
  }
  return { query, ordered, busy, unavailable, selectionLimitHint, invoke };
}
