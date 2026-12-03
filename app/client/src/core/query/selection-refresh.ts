import type { Query } from '@tanstack/vue-query';
import type { RecordEnvelope } from '@core/records/contracts';
import { sameValue } from '@core/records/value-equality';
import type { RecordScopes } from './record-scopes';

export interface CommittedFields {
  objectKey: string;
  id: string;
  fields: readonly string[];
  modelRevision: string;
  policyRevision: number;
}

export function committedFields(
  before: RecordEnvelope,
  after: RecordEnvelope,
  modelRevision: string,
  policyRevision: number | undefined,
): CommittedFields | undefined {
  if (
    policyRevision === undefined ||
    before.objectKey !== after.objectKey ||
    before.id !== after.id ||
    before.deletedAt !== after.deletedAt ||
    after.pendingCalculations?.length ||
    Object.keys(before.values).length !== Object.keys(after.values).length ||
    Object.keys(after.values).some((key) => !Object.hasOwn(before.values, key))
  )
    return;
  return {
    objectKey: after.objectKey,
    id: after.id,
    modelRevision,
    policyRevision,
    fields: Object.keys(after.values).filter(
      (key) => !sameValue(before.values[key], after.values[key]),
    ),
  };
}

/** Only a complete server dependency proof permits retaining ordered coverage. */
export function selectionUnchanged(
  query: Query,
  scopes: RecordScopes | undefined,
  relations: RecordScopes | undefined,
  change: CommittedFields | undefined,
): boolean {
  if (
    !change ||
    !scopes ||
    !relations ||
    Object.keys(relations).length ||
    Object.keys(scopes).length !== 1 ||
    query.state.fetchStatus === 'fetching' ||
    query.queryKey[1] !== change.objectKey ||
    !['page', 'kanban', 'kanban-board'].includes(String(query.queryKey[2]))
  )
    return false;
  const ids = scopes[change.objectKey];
  if (!ids || ids.some((id) => id !== change.id)) return false;
  function safe(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const data = value as Record<string, unknown>;
    if (Array.isArray(data['pages'])) return data['pages'].length > 0 && data['pages'].every(safe);
    const dependencies = data['selectionDependencies'];
    return (
      data['modelRevision'] === change!.modelRevision &&
      data['policyRevision'] === change!.policyRevision &&
      Array.isArray(dependencies) &&
      dependencies.every((key: unknown) => typeof key === 'string') &&
      !change!.fields.some((field) => dependencies.includes(field))
    );
  }
  // A board has its own counts/aggregates as well as page coverage.
  const data = query.state.data as Record<string, unknown> | undefined;
  return (
    safe(data) && (query.queryKey[2] !== 'kanban-board' || safe({ ...data, pages: undefined }))
  );
}
