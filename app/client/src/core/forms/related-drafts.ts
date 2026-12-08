import { computed, shallowRef, type InjectionKey } from 'vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordValues, RelatedDraftInput } from '@core/records/contracts';
import { inverseCreateRelation } from '@core/relations/relation-values';
import type { RecordReference } from '@core/relations/contracts';
import { ApiError } from '@core/http/errors';

export interface DraftRecordSnapshot extends RecordReference {
  label: string;
  metadata: ObjectDescriptor;
  values: Readonly<RecordValues>;
}
export interface StagedRecord {
  input: RelatedDraftInput;
  snapshot: DraftRecordSnapshot;
  discard?: () => void;
}
export interface DraftChildTarget {
  fieldKey: string;
  inverse: string;
  objectKey: string;
  values: RecordValues;
  existing?: StagedRecord;
  error?: unknown;
  owner: RelatedDraftContext;
}
export interface RelatedDraftContext {
  self(): DraftRecordSnapshot | undefined;
  parent(): RelatedDraftInput | undefined;
  children(): RelatedDraftInput[];
  ownerInput(fieldKey: string): RelatedDraftInput | undefined;
  resolve(reference: RecordReference): DraftRecordSnapshot | undefined;
  open(
    fieldKey: string,
    inverse: string,
    objectKey: string,
    values: RecordValues,
  ): Promise<DraftRecordSnapshot | undefined>;
  edit(reference: RecordReference): void;
  prune(fieldKey: string, selected: RecordReference[]): void;
}
export const relatedDraftContext = Symbol(
  'Related record drafts',
) as InjectionKey<RelatedDraftContext>;

// Temporary first-level aggregate until the ORM owns a graph of unsaved records.
// Only writable values cross the API boundary. Display/preview values stay in this form.
export function useRelatedDrafts(
  self: () => DraftRecordSnapshot | undefined,
  writeValues: () => RecordValues,
  target: () => DraftChildTarget | undefined,
) {
  const staged = shallowRef<StagedRecord[]>([]);
  const active = shallowRef<DraftChildTarget>();
  let complete: ((record?: DraftRecordSnapshot) => void) | undefined;
  const inputs = computed(() => staged.value.map((row) => row.input));
  function close(record?: DraftRecordSnapshot) {
    active.value = undefined;
    complete?.(record);
    complete = undefined;
  }
  function reopen(record: StagedRecord, error?: unknown) {
    const owner = self();
    const endpoint = owner?.metadata.relations.find((item) => item.field === record.input.fieldKey);
    const inverse =
      owner &&
      endpoint &&
      inverseCreateRelation(endpoint, record.snapshot.metadata, owner.objectKey);
    if (!inverse || active.value) return false;
    active.value = {
      fieldKey: record.input.fieldKey,
      inverse: inverse.field,
      objectKey: record.input.objectKey,
      values: record.input.values,
      existing: record,
      owner: context,
      error,
    };
    return true;
  }
  const context: RelatedDraftContext = {
    self,
    parent: () => {
      const child = target();
      return child?.owner.ownerInput(child.fieldKey);
    },
    children: () => target()?.owner.children() ?? inputs.value,
    ownerInput(fieldKey) {
      const parent = self();
      return (
        parent && {
          objectKey: parent.objectKey,
          recordId: parent.recordId,
          modelRevision: parent.metadata.modelRevision,
          fieldKey,
          values: writeValues(),
        }
      );
    },
    resolve(reference) {
      const current = self();
      if (current?.recordId === reference.recordId && current.objectKey === reference.objectKey)
        return current;
      return (
        staged.value.find(
          (item) =>
            item.input.recordId === reference.recordId &&
            item.input.objectKey === reference.objectKey,
        )?.snapshot ?? target()?.owner.resolve(reference)
      );
    },
    open(fieldKey, inverse, objectKey, values) {
      if (!self() || target() || active.value) return Promise.resolve(undefined);
      active.value = { fieldKey, inverse, objectKey, values, owner: context };
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
    edit(reference) {
      const row = staged.value.find(
        (item) =>
          item.input.recordId === reference.recordId &&
          item.input.objectKey === reference.objectKey,
      );
      if (row) reopen(row);
    },
    prune(fieldKey, selected) {
      staged.value = staged.value.filter((row) => {
        if (
          row.input.fieldKey !== fieldKey ||
          selected.some(
            (ref) => ref.objectKey === row.input.objectKey && ref.recordId === row.input.recordId,
          )
        )
          return true;
        row.discard?.();
        return false;
      });
    },
  };
  function accept(record: StagedRecord) {
    if (
      !active.value ||
      active.value.fieldKey !== record.input.fieldKey ||
      active.value.objectKey !== record.input.objectKey
    )
      return;
    const previous = active.value.existing;
    staged.value = [
      ...staged.value.filter((row) => row !== previous),
      { ...record, discard: previous?.discard ?? record.discard },
    ];
    close(record.snapshot);
  }
  function rejected(error: unknown) {
    const rejected = error instanceof ApiError && error.details?.['relatedDraft'];
    if (
      !rejected ||
      typeof rejected !== 'object' ||
      !('recordId' in rejected) ||
      !('fieldKey' in rejected) ||
      !('objectKey' in rejected)
    )
      return false;
    const row = staged.value.find(
      (row) =>
        row.input.recordId === rejected.recordId &&
        row.input.objectKey === rejected.objectKey &&
        row.input.fieldKey === rejected.fieldKey,
    );
    return !!row && reopen(row, error);
  }
  function clear(discard = true) {
    close();
    if (discard) staged.value.forEach((row) => row.discard?.());
    staged.value = [];
  }
  return { context, active, accept, close, clear, rejected };
}
