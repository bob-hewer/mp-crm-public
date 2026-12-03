import type { QueryClient } from '@tanstack/vue-query';
import type { RecordValues } from '@core/records/contracts';

// Enable only after the compatible server has been rebuilt and verified locally.
const PAYLOAD_REUSE_ENABLED = true;
const MAX_KNOWN = 1000;
const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const utf8 = new TextEncoder();
interface KnownItem {
  id: string;
  version: number;
  fields: string[];
}
export interface PayloadSnapshot {
  request: {
    policyRevision: number;
    modelRevision: string;
    payloadRevision: string;
    items: KnownItem[];
  };
  restore(value: unknown): unknown;
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** One request's immutable value snapshots. Query remains the only persistent owner. */
export function snapshotKnownRecords(
  cache: QueryClient,
  objectKey: string,
): PayloadSnapshot | undefined {
  const queries = cache
    .getQueryCache()
    .findAll({ queryKey: ['records', objectKey] })
    .sort((left, right) => right.state.dataUpdatedAt - left.state.dataUpdatedAt);
  const source = queries
    .map((query) => object(query.state.data))
    .find(
      (data) =>
        typeof data?.['policyRevision'] === 'number' &&
        typeof data?.['modelRevision'] === 'string' &&
        typeof data?.['payloadRevision'] === 'string',
    );
  if (!source) return undefined;
  const policyRevision = source['policyRevision'] as number;
  const modelRevision = source['modelRevision'] as string;
  const payloadRevision = source['payloadRevision'] as string;
  const rows = new Map<
    string,
    { version: number; values: RecordValues; bytes: number; requestBytes: number }
  >();
  let snapshotBytes = 0;
  let exhausted = false;
  let inspected = 0;
  const rejected = new Set<string>();
  function reject(id: string) {
    rejected.add(id);
    // Allow a small payload after an oversized first candidate, but never scan
    // an unbounded sequence of rejected values or serialize one ID repeatedly.
    exhausted = rows.size > 0 || rejected.size >= 8;
  }
  let requestBytes = utf8.encode(
    JSON.stringify({ policyRevision, modelRevision, payloadRevision, items: [] }),
  ).length;
  function collect(value: unknown): void {
    if (exhausted) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        collect(item);
        if (exhausted) break;
      }
      return;
    }
    const data = object(value);
    if (!data) return;
    const id = data['id'] ?? data['recordId'];
    const version = data['version'] ?? data['recordVersion'];
    const matchingObject = data['objectKey'] === objectKey || typeof data['recordId'] === 'string';
    if (
      matchingObject &&
      typeof id === 'string' &&
      typeof version === 'number' &&
      object(data['values']) &&
      !('referenceReadable' in data)
    ) {
      if (++inspected > MAX_KNOWN) {
        exhausted = true;
        return;
      }
      const before = rows.get(id);
      if (rejected.has(id)) return;
      const values = data['values'] as RecordValues;
      const fields = Object.keys(values);
      if (
        fields.length > 4096 ||
        (before && version <= before.version) ||
        (!before && rows.size >= MAX_KNOWN)
      )
        return;
      const itemBytes = utf8.encode(JSON.stringify({ id, version, fields })).length + 1;
      if (requestBytes - (before?.requestBytes ?? 0) + itemBytes > MAX_REQUEST_BYTES) {
        reject(id);
        return;
      }
      const serialized = JSON.stringify(values);
      const bytes = utf8.encode(serialized).length;
      if (snapshotBytes - (before?.bytes ?? 0) + bytes > MAX_SNAPSHOT_BYTES) {
        reject(id);
        return;
      }
      snapshotBytes += bytes - (before?.bytes ?? 0);
      requestBytes += itemBytes - (before?.requestBytes ?? 0);
      rows.set(id, {
        version,
        values: JSON.parse(serialized) as RecordValues,
        bytes,
        requestBytes: itemBytes,
      });
      return;
    }
    for (const key of ['items', 'pages', 'events']) collect(data[key]);
  }
  for (const query of queries) {
    if (exhausted) break;
    const data = object(query.state.data);
    if (
      data?.['policyRevision'] === policyRevision &&
      data['modelRevision'] === modelRevision &&
      data['payloadRevision'] === payloadRevision
    )
      collect(data);
  }
  if (!rows.size) return undefined;
  const request = {
    policyRevision,
    modelRevision,
    payloadRevision,
    items: [...rows].map(([id, row]) => ({
      id,
      version: row.version,
      fields: Object.keys(row.values),
    })),
  };
  return {
    request,
    restore(value: unknown): unknown {
      const root = object(value);
      function visit(value: unknown): unknown {
        if (Array.isArray(value)) return value.map(visit);
        const data = object(value);
        if (!data) return value;
        if (data['reuseValues'] === true) {
          const id = data['id'] ?? data['recordId'];
          const version = data['version'] ?? data['recordVersion'];
          const known = typeof id === 'string' ? rows.get(id) : undefined;
          const fields = data['reusedFields'];
          if (
            root?.['policyRevision'] !== policyRevision ||
            root['modelRevision'] !== modelRevision ||
            root['payloadRevision'] !== payloadRevision ||
            !known ||
            known.version !== version ||
            !Array.isArray(fields) ||
            fields.some(
              (field) => typeof field !== 'string' || !Object.hasOwn(known.values, field),
            ) ||
            'values' in data
          )
            throw new Error('Invalid reused record payload');
          const { reuseValues: _reuse, reusedFields: _fields, ...current } = data;
          return {
            ...current,
            values: Object.fromEntries(fields.map((field) => [field, known.values[field]])),
          };
        }
        const result = { ...data };
        for (const key of ['items', 'pages', 'events'])
          if (Array.isArray(data[key])) result[key] = visit(data[key]);
        return result;
      }
      return visit(value);
    },
  };
}
export function capturePayloadReuse(cache: QueryClient | undefined, objectKey: string) {
  return PAYLOAD_REUSE_ENABLED && cache ? snapshotKnownRecords(cache, objectKey) : undefined;
}

/** Preserve the existing authenticated request byte limit even with large filters. */
export function payloadRequest(body: Record<string, unknown>, reuse?: PayloadSnapshot) {
  if (!reuse) return body;
  const candidate = { ...body, knownRecords: reuse.request };
  return utf8.encode(JSON.stringify(candidate)).length <= 64 * 1024 ? candidate : body;
}

export function restorePayload(value: unknown, reuse?: PayloadSnapshot): unknown {
  if (reuse) return reuse.restore(value);
  function inspect(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(inspect);
      return;
    }
    const data = object(value);
    if (!data) return;
    if (data['reuseValues'] === true) throw new Error('Unrequested reused record payload');
    for (const key of ['items', 'pages', 'events']) inspect(data[key]);
  }
  inspect(value);
  return value;
}
