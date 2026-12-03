import type { QueryClient } from '@tanstack/vue-query';
import {
  recordSchema,
  type RecordEnvelope,
  type HydratedRecordEnvelope,
  type RelationPreview,
} from './contracts';
import { queryObjectsAffected, type RecordScopes } from '@core/query/record-scopes';
import { sameValue } from './value-equality';
import { projectQueryData } from '@core/query/project-query-data';

export interface RecordProjectionProof {
  relations?: RecordScopes;
  policyRevision?: number;
  modelRevision?: string;
  preserveUnavailable?: boolean;
  preserveDisplay?: boolean;
}

/** Trusted Query-local projection; it must preserve the query's selected IDs. */
export type RecordCommitProjection = (
  current: unknown,
  record: RecordEnvelope,
  proof: RecordProjectionProof,
) => unknown;

function isRecordCommitProjection(value: unknown): value is RecordCommitProjection {
  return typeof value === 'function';
}

/** Query-owned decoration: visible while refreshing, never valid hydration/edit coverage. */
export function relationPreviewDisplayOnly(preview: RelationPreview): boolean {
  return (preview as RelationPreview & { displayOnly?: boolean }).displayOnly === true;
}
function displayOnlyPreview(preview: RelationPreview): RelationPreview {
  return { ...preview, ...{ displayOnly: true } };
}

function membershipChanged(record: { objectKey: string; id: string }, relations?: RecordScopes) {
  if (relations === undefined) return true;
  return (
    Object.hasOwn(relations, record.objectKey) &&
    (relations[record.objectKey] === null || !!relations[record.objectKey]?.includes(record.id))
  );
}

/** Merge HTTP coverage in the canonical Query, never replacing a newer committed row. */
export function mergeRecordProjection(
  current: HydratedRecordEnvelope,
  incoming: HydratedRecordEnvelope,
  proof: RecordProjectionProof = {},
): HydratedRecordEnvelope {
  if (incoming.version < current.version) return current;
  const next = { ...current, ...incoming };
  const changed = incoming.version > current.version || !sameValue(current.values, incoming.values);
  if (changed) {
    if (!Object.hasOwn(incoming, 'referenceLabel')) delete next.referenceLabel;
    if (!Object.hasOwn(incoming, 'referencePresentation')) delete next.referencePresentation;
    if (!Object.hasOwn(incoming, 'referenceReadable')) delete next.referenceReadable;
  }
  if (current.relationPreviews === undefined && incoming.relationPreviews === undefined)
    return next;
  const previews: Record<string, RelationPreview | null> = {};
  const unchanged =
    (incoming.version === current.version && proof.relations === undefined) ||
    !membershipChanged(current, proof.relations);
  for (const [field, preview] of Object.entries(current.relationPreviews ?? {})) {
    if (preview === null) {
      if (proof.preserveUnavailable) previews[field] = null;
    } else if (
      preview.policyRevision === proof.policyRevision &&
      preview.modelRevision === proof.modelRevision
    ) {
      if (
        unchanged &&
        preview.atVersion === current.version &&
        !relationPreviewDisplayOnly(preview)
      )
        previews[field] = { ...preview, atVersion: incoming.version };
      else if (proof.preserveDisplay) previews[field] = displayOnlyPreview(preview);
    }
  }
  next.relationPreviews = { ...previews, ...incoming.relationPreviews };
  return next;
}

/** Drop invalid display prefixes while retaining modern coverage's no-probe boundary. */
export function clearRecordRelationPreviews(
  value: unknown,
  scopes?: RecordScopes,
  relations?: RecordScopes,
  preserveDisplay = false,
): unknown {
  if (Array.isArray(value)) {
    let next: unknown[] | undefined;
    for (let index = 0; index < value.length; index++) {
      const item = clearRecordRelationPreviews(value[index], scopes, relations, preserveDisplay);
      if (!next && item !== value[index]) next = value.slice(0, index);
      if (next) next.push(item);
    }
    return next ?? value;
  }
  if (!value || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const map = source['relationPreviews'];
  if (
    map &&
    typeof map === 'object' &&
    typeof source['objectKey'] === 'string' &&
    typeof source['id'] === 'string'
  ) {
    const anchorChanged =
      scopes === undefined ||
      (Object.hasOwn(scopes, source['objectKey']) &&
        membershipChanged({ objectKey: source['objectKey'], id: source['id'] }, relations));
    let retained: Record<string, unknown> | undefined;
    for (const field in map) {
      if (!Object.hasOwn(map, field)) continue;
      const preview: unknown = (map as Record<string, unknown>)[field];
      if (!preview || typeof preview !== 'object') {
        if (anchorChanged && !preserveDisplay) {
          retained ??= { ...map };
          delete retained[field];
        }
        continue;
      }
      const dependencies = (preview as Record<string, unknown>)['dependencies'];
      const affected =
        anchorChanged ||
        (Array.isArray(dependencies) &&
          dependencies.some(
            (object: unknown) =>
              typeof object === 'string' && !!scopes && Object.hasOwn(scopes, object),
          ));
      if (!affected) continue;
      if (preserveDisplay && relationPreviewDisplayOnly(preview as RelationPreview)) continue;
      retained ??= { ...map };
      if (preserveDisplay) retained[field] = displayOnlyPreview(preview as RelationPreview);
      else delete retained[field];
    }
    return retained ? { ...source, relationPreviews: retained } : value;
  }
  let copy: Record<string, unknown> | undefined;
  for (const key of ['items', 'pages']) {
    if (!Object.hasOwn(source, key)) continue;
    const next = clearRecordRelationPreviews(source[key], scopes, relations, preserveDisplay);
    if (next !== source[key]) {
      copy ??= { ...source };
      copy[key] = next;
    }
  }
  return copy ?? value;
}

/** Reuse a committed row from detail or page projections without a second cache. */
export function cachedRecord(
  cache: QueryClient,
  objectKey: string,
  id: string,
): RecordEnvelope | undefined {
  return cachedRecords(cache, objectKey, new Set([id])).get(id);
}

/** One operation-local index for page reconciliation; Query remains the owner. */
export function cachedRecords(
  cache: QueryClient,
  objectKey: string,
  ids: ReadonlySet<string>,
  proof?: { policyRevision: number; modelRevision: string; payloadRevision?: string },
): ReadonlyMap<string, RecordEnvelope> {
  const newest = new Map<string, RecordEnvelope>();
  if (!ids.size) return newest;
  function inspect(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) inspect(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const source = value as Record<string, unknown>;
    if (
      typeof source['id'] === 'string' &&
      ids.has(source['id']) &&
      source['objectKey'] === objectKey
    ) {
      const result = recordSchema.safeParse(value);
      if (result.success) {
        // Preserve local display freshness decoration through schema validation.
        result.data.relationPreviews = (value as RecordEnvelope).relationPreviews;
        const current = newest.get(result.data.id);
        if (!current || result.data.version > current.version)
          newest.set(result.data.id, result.data);
      }
      return;
    }
    for (const key of ['items', 'pages']) inspect(source[key]);
  }
  for (const query of cache.getQueryCache().findAll({
    queryKey: ['records'],
    predicate: (query) => queryObjectsAffected(query, { [objectKey]: null }),
  })) {
    const data = query.state.data as Record<string, unknown> | undefined;
    if (
      proof &&
      (data?.['policyRevision'] !== proof.policyRevision ||
        data?.['modelRevision'] !== proof.modelRevision ||
        (proof.payloadRevision !== undefined &&
          data?.['payloadRevision'] !== proof.payloadRevision))
    )
      continue;
    inspect(data);
  }
  return newest;
}

/** Reconcile payload versions without adding IDs or changing ordered query coverage. */
interface ReconciledPage {
  items: RecordEnvelope[];
  policyRevision: number;
  modelRevision?: string;
  payloadRevision?: string;
}
export function reconcileRecordPage<T extends ReconciledPage>(
  cache: QueryClient,
  objectKey: string,
  page: T,
): T {
  return reconcileRecordPages(cache, objectKey, [page])[0]!;
}

/** One cache scan per publication proof, shared by every page in a board response. */
export function reconcileRecordPages<T extends ReconciledPage>(
  cache: QueryClient,
  objectKey: string,
  pages: T[],
): T[] {
  const groups = new Map<string, T[]>();
  const signature = (page: T) =>
    JSON.stringify([page.policyRevision, page.modelRevision, page.payloadRevision]);
  for (const page of pages) {
    if (!page.modelRevision || !page.payloadRevision) continue;
    const key = signature(page);
    const group = groups.get(key) ?? [];
    group.push(page);
    groups.set(key, group);
  }
  const indexes = new Map<string, ReadonlyMap<string, RecordEnvelope>>();
  for (const [key, group] of groups) {
    const first = group[0]!;
    indexes.set(
      key,
      cachedRecords(
        cache,
        objectKey,
        new Set(group.flatMap((page) => page.items.map((row) => row.id))),
        {
          policyRevision: first.policyRevision,
          modelRevision: first.modelRevision!,
          payloadRevision: first.payloadRevision!,
        },
      ),
    );
  }
  return pages.map((page) => reconcilePage(page, indexes.get(signature(page))));
}

function reconcilePage<T extends ReconciledPage>(
  page: T,
  existing?: ReadonlyMap<string, RecordEnvelope>,
): T {
  if (!page.modelRevision || !page.payloadRevision) return page;
  const proof = {
    policyRevision: page.policyRevision,
    modelRevision: page.modelRevision,
    payloadRevision: page.payloadRevision,
  };
  return {
    ...page,
    items: page.items.map((incoming) => {
      const current = existing?.get(incoming.id);
      if (
        !current ||
        Object.keys(incoming.values).some((key) => !Object.hasOwn(current.values, key))
      )
        return incoming;
      const merged = mergeRecordProjection(current, incoming, proof);
      return {
        ...merged,
        values: Object.fromEntries(
          Object.keys(incoming.values).map((key) => [key, merged.values[key]]),
        ),
      };
    }),
  };
}

export function replaceRecord(
  value: unknown,
  record: RecordEnvelope,
  proof: RecordProjectionProof = {},
): unknown {
  if (Array.isArray(value)) {
    let next: unknown[] | undefined;
    for (let index = 0; index < value.length; index++) {
      const item = replaceRecord(value[index], record, proof);
      if (!next && item !== value[index]) next = value.slice(0, index);
      if (next) next.push(item);
    }
    return next ?? value;
  }
  if (!value || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  if (source['id'] === record.id && source['objectKey'] === record.objectKey)
    return mergeRecordProjection(source as RecordEnvelope, record, proof);
  let copy: Record<string, unknown> | undefined;
  for (const key of ['items', 'pages']) {
    if (!Object.hasOwn(source, key)) continue;
    const next = replaceRecord(source[key], record, proof);
    if (next !== source[key]) {
      copy ??= { ...source };
      copy[key] = next;
    }
  }
  return copy ?? value;
}

export function commitRecord(
  cache: QueryClient,
  record: RecordEnvelope,
  proof: RecordProjectionProof = {},
): void {
  const scopes = { [record.objectKey]: [record.id] };
  const previous = cachedRecord(cache, record.objectKey, record.id);
  if (previous && record.version < previous.version) return;
  projectQueryData(
    cache,
    { queryKey: ['records'], predicate: (query) => queryObjectsAffected(query, scopes) },
    (current, query) => {
      let next = clearRecordRelationPreviews(
        replaceRecord(current, record, { ...proof, preserveDisplay: true }),
        scopes,
        proof.relations,
        true,
      );
      const project = query.meta?.['recordCommitProjection'];
      if (isRecordCommitProjection(project)) next = project(next, record, proof);
      return next === current ? undefined : next;
    },
  );
  projectQueryData(cache, { queryKey: ['identity'] }, (current) => {
    const next = replaceRecord(current, record, proof);
    return next === current ? undefined : next;
  });
  cache.setQueryData<RecordEnvelope>(['records', record.objectKey, 'one', record.id], (current) =>
    current
      ? (replaceRecord(current, record, { ...proof, preserveDisplay: true }) as RecordEnvelope)
      : record,
  );
}
