import { translateUi } from '@core/i18n/ui-text';
import { nextTick, ref, reactive, inject, toRaw } from 'vue';
import { recordUpdateCommand, type RecordUpdateCommand } from './record-update-command';
import { sameValue } from './value-equality';
import { commitRecord } from './record-cache';
import { fieldEditingPort } from '@core/fields/field-editing';
import { useQueryClient, type QueryClient } from '@tanstack/vue-query';
import type { RecordEnvelope, RecordValues } from './contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import {
  captureRecordQueryDependencies,
  invalidateRecords,
  withRecordRemoval,
} from '@core/query/invalidation';
import { recordsAffected } from '@core/query/record-scopes';
import { recordValidationContext } from '@core/forms/record-validation';
import { useNotifications } from '@core/ui/use-notifications';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { ApiError, CommandCancelledError } from '@core/http/errors';
import { responseCommitIds } from '@core/http/commit-receipts';
import { committedFields } from '@core/query/selection-refresh';
import { applyRelationDelta, inverseRelationDelta } from '@core/relations/relation-delta';

const pendingUpdates = new WeakMap<QueryClient, Map<string, Promise<void>>>();
interface RecordWriteOptions {
  errorMode?: 'notify' | 'throw';
  /** A field owner may invalidate a queued payload while it waits for an editing proof. */
  canDispatch?: () => boolean;
}
interface SavedChange {
  record: RecordEnvelope;
  before: RecordValues;
  after: RecordValues;
  undo: RecordValues;
  modelRevision: string;
}
const undoByCache = new WeakMap<QueryClient, Map<string, SavedChange>>();

export function useRecordActions(command?: RecordUpdateCommand) {
  const adapter = command ?? inject(recordUpdateCommand, undefined);
  const api = requireInjection(recordsPort);
  const editing = inject(fieldEditingPort, undefined);
  const cache = useQueryClient();
  const undoChanges = undoByCache.get(cache) ?? reactive(new Map<string, SavedChange>());
  undoByCache.set(cache, undoChanges);
  const notifications = useNotifications();
  const validation = inject(recordValidationContext, undefined);
  const { timeZone, locale } = useLabels();
  const busy = ref(false);
  async function update(
    record: RecordEnvelope,
    values: RecordValues,
    modelRevision: string,
    remember = true,
    baseline?: RecordValues,
    unchangedOnConflict?: (latest: RecordEnvelope) => boolean,
    options: RecordWriteOptions = {},
  ): Promise<RecordEnvelope | undefined> {
    if (busy.value) return;
    values = structuredClone(toRaw(values));
    const identity = `${record.objectKey}:${record.id}`;
    const pending = pendingUpdates.get(cache) ?? new Map<string, Promise<void>>();
    pendingUpdates.set(cache, pending);
    if (pending.has(identity)) {
      notifications.error(translateUi('recordsThisRecordIsBeingSavedWaitFor'));
      return;
    }
    let complete!: () => void;
    pending.set(identity, new Promise<void>((resolve) => (complete = resolve)));
    busy.value = true;
    let dispatchBlocked = false;
    const canDispatch = () => {
      dispatchBlocked = options.canDispatch?.() === false;
      return !dispatchBlocked;
    };
    // Drafts already render locally. Shared Query state contains only committed data.
    try {
      await editing?.prepare(record, Object.keys(values));
      if (!canDispatch()) return;
      editing?.saving(record, Object.keys(values), true);
      const writer = adapter?.objectKey === record.objectKey ? adapter : undefined;
      const write = (version: number) => {
        const args = [
          record.objectKey,
          record.id,
          version,
          modelRevision,
          values,
          effectiveZone(timeZone.value),
          locale.value,
        ] as const;
        return options.canDispatch ? api.update(...args, canDispatch) : api.update(...args);
      };
      const result = writer
        ? await writer.update(record, values)
        : await write(record.version).catch(async (error: unknown) => {
            if (
              !(error instanceof ApiError) ||
              error.status !== 409 ||
              error.code !== 'CONFLICT' ||
              !unchangedOnConflict
            )
              throw error;
            const fresh = await api.get(record.objectKey, record.id);
            if (!canDispatch()) return;
            if (fresh.version <= record.version || !unchangedOnConflict(fresh)) throw error;
            return write(fresh.version);
          });
      if (!result) return;
      for (const key of Object.keys(values)) validation?.accepted(key);
      editing?.committed(result, Object.keys(values));
      // Restore the last successful read before publishing the committed value.
      // Non-reverting cancellation exposes CancelledError to card observers.
      await cache.cancelQueries({
        queryKey: ['records'],
        predicate: (query) =>
          query.queryKey[2] === 'one' &&
          recordsAffected(query.queryKey, { [record.objectKey]: [record.id] }),
      });
      const metadata = cache.getQueryData<ObjectDescriptor>([
        'metadata',
        'object',
        record.objectKey,
      ]);
      const relations = metadata
        ? metadata.relations.some((relation) => Object.hasOwn(values, relation.field))
          ? { [record.objectKey]: [record.id] }
          : {}
        : undefined;
      const scopes = { [record.objectKey]: [record.id] };
      const captured = captureRecordQueryDependencies(cache, scopes);
      commitRecord(cache, result, {
        relations,
        policyRevision: metadata?.policyRevision,
        modelRevision: metadata?.modelRevision,
        preserveUnavailable: Boolean(metadata && relations && !Object.keys(relations).length),
      });
      writer?.committed(result);
      void invalidateRecords(
        cache,
        scopes,
        relations,
        captured,
        responseCommitIds(result),
        committedFields(record, result, modelRevision, metadata?.policyRevision),
      );
      if (
        remember &&
        Object.keys(values).every((key) => Object.hasOwn(baseline ?? record.values, key))
      ) {
        const change: SavedChange = {
          record: result,
          before: Object.fromEntries(
            Object.keys(values).map((key) => [key, (baseline ?? record.values)[key]]),
          ),
          after: Object.fromEntries(
            Object.keys(values).map((key) => [
              key,
              Object.hasOwn(result.values, key)
                ? result.values[key]
                : metadata?.relations.some(
                      (relation) => relation.field === key && relation.cardinality === 'many',
                    )
                  ? (applyRelationDelta((baseline ?? record.values)[key], values[key]) ??
                    values[key])
                  : values[key],
            ]),
          ),
          undo: Object.fromEntries(
            Object.keys(values).map((key) => [
              key,
              metadata?.relations.some(
                (relation) => relation.field === key && relation.cardinality === 'many',
              )
                ? (inverseRelationDelta(values[key]) ?? (baseline ?? record.values)[key])
                : (baseline ?? record.values)[key],
            ]),
          ),
          modelRevision,
        };
        undoChanges.set(identity, change);
        setTimeout(() => {
          if (undoChanges.get(identity)?.record.version === result.version)
            undoChanges.delete(identity);
        }, 10_000);
      }
      return result;
    } catch (error) {
      if (dispatchBlocked && error instanceof CommandCancelledError) return;
      editing?.failed(record, Object.keys(values), error);
      // A failed write owns no shared snapshot to restore. Reconcile a possible
      // lost success response without replacing local drafts.
      void invalidateRecords(cache, { [record.objectKey]: [record.id] });
      if (unchangedOnConflict || options.errorMode === 'throw') throw error;
      if (!validation?.report(error, Object.keys(values)[0])) notifications.error(error);
      return undefined;
    } finally {
      editing?.saving(record, Object.keys(values), false);
      pending.delete(identity);
      complete();
      busy.value = false;
    }
  }
  async function updateQueued(
    source: () => RecordEnvelope,
    values: RecordValues,
    modelRevision: string,
    unchanged: (record: RecordEnvelope) => boolean,
    baseline?: RecordValues,
    options: RecordWriteOptions = {},
  ): Promise<RecordEnvelope | undefined> {
    const first = source();
    const identity = `${first.objectKey}:${first.id}`;
    let coordinated = false;
    try {
      coordinated = (await editing?.prepare(first, Object.keys(values))) ?? false;
    } catch (error) {
      if (options.errorMode === 'throw') throw error;
      notifications.error(error);
      return;
    }
    await nextTick();
    let previous = pendingUpdates.get(cache)?.get(identity);
    while (previous) {
      await previous;
      await nextTick();
      previous = pendingUpdates.get(cache)?.get(identity);
    }
    const supplied = source();
    if (`${supplied.objectKey}:${supplied.id}` !== identity) return;
    const cached = cache.getQueryData<RecordEnvelope>([
      'records',
      first.objectKey,
      'one',
      first.id,
    ]);
    const record = cached && cached.version > supplied.version ? cached : supplied;
    // Rebase only after the field owner confirms its baseline still matches.
    const description =
      first.objectKey === 'Task' &&
      Object.keys(values).length === 1 &&
      Object.hasOwn(values, 'descriptionMarkdown');
    if ((!coordinated || description) && !unchanged(record)) return;
    return update(
      record,
      values,
      modelRevision,
      true,
      baseline,
      description ? unchanged : undefined,
      options,
    );
  }
  async function remove(
    record: RecordEnvelope,
    modelRevision: string,
    removed?: () => void,
  ): Promise<boolean> {
    if (busy.value) return false;
    busy.value = true;
    let committed = false;
    try {
      await withRecordRemoval(cache, record, () =>
        api.delete(record.objectKey, record.id, record.version, modelRevision),
      );
      committed = true;
      try {
        removed?.();
      } catch (error) {
        // A view callback cannot reverse the server's committed deletion or
        // prevent collections from reconciling it.
        notifications.error(error);
      }
      await invalidateRecords(cache, { [record.objectKey]: [record.id] });
      return true;
    } catch (error) {
      notifications.error(error);
      return committed;
    } finally {
      busy.value = false;
    }
  }
  async function undo(record: RecordEnvelope) {
    const identity = `${record.objectKey}:${record.id}`;
    const change = undoChanges.get(identity);
    if (!change) return;
    const latest =
      cache.getQueryData<RecordEnvelope>(['records', record.objectKey, 'one', record.id]) ?? record;
    if (
      !Object.keys(change.after).every((key) =>
        Object.hasOwn(latest.values, key)
          ? sameValue(latest.values[key], change.after[key])
          : latest.version === change.record.version,
      )
    ) {
      notifications.error(translateUi('recordsTheFieldHasAlreadyChangedUndoCannot'));
      return;
    }
    if (await update(latest, change.undo, change.modelRevision, false))
      undoChanges.delete(identity);
  }
  async function taskOutcome(
    record: RecordEnvelope,
    outcome: 'open' | 'success' | 'failure',
    modelRevision: string,
  ) {
    if (record.values.isCrmRoot !== true) {
      if (outcome !== 'failure')
        await update(record, { completed: outcome === 'success' }, modelRevision);
      return;
    }
    if (busy.value) return;
    busy.value = true;
    try {
      await api.crmTaskOutcome(
        record.id,
        outcome,
        record.version,
        modelRevision,
        effectiveZone(timeZone.value),
      );
      await invalidateRecords(cache, { Task: [record.id] });
    } catch (error) {
      notifications.error(error);
    } finally {
      busy.value = false;
    }
  }
  return { busy, update, updateQueued, remove, undo, undoChanges, taskOutcome };
}
