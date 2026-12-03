import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/vue-query';
import {
  hydratedRecordSchema,
  relationReferenceSchema,
  type HydratedRecordEnvelope,
} from '@core/records/contracts';
import {
  cachedRecord,
  cachedRecords,
  commitRecord,
  clearRecordRelationPreviews,
  mergeRecordProjection,
  relationPreviewDisplayOnly,
  reconcileRecordPage,
  reconcileRecordPages,
  replaceRecord,
} from '@core/records/record-cache';
import {
  captureRecordQueryDependencies,
  invalidateRecords,
  invalidateConfiguration,
} from '@core/query/invalidation';
import { conditionDependenciesAffected } from '@core/query/record-scopes';
import { cachedRelationValue } from '@core/relations/relation-values';
import { field, object } from './fixtures';

const revision = 'a'.repeat(64);
it('scans the cache once for an entire board and copies only changed branches', () => {
  const cache = new QueryClient();
  const pages = Array.from({ length: 20 }, (_, index) => ({
    ...proof,
    payloadRevision: 'same',
    items: [{ ...root, id: `row-${index}` }],
  }));
  cache.setQueryData(['records', root.objectKey, 'kanban-board'], {
    ...proof,
    payloadRevision: 'same',
    pages,
  });
  const find = vi.spyOn(cache.getQueryCache(), 'findAll');
  try {
    expect(reconcileRecordPages(cache, root.objectKey, pages)).toEqual(pages);
    expect(find).toHaveBeenCalledOnce();
    const container = { pages, metadata: { untouched: true } };
    expect(replaceRecord(container, { ...root, id: 'absent' })).toBe(container);
    const changed = replaceRecord(container, {
      ...root,
      id: 'row-0',
      version: 9,
    }) as typeof container;
    expect(changed.pages[0]).not.toBe(pages[0]);
    expect(changed.pages[1]).toBe(pages[1]);
    expect(changed.metadata).toBe(container.metadata);
  } finally {
    find.mockRestore();
    cache.clear();
  }
});
const targetId = '32876896-1d28-49cd-9239-e6f8e2a19cc4';
const root: HydratedRecordEnvelope = {
  objectKey: 'WorkItem',
  id: '0bff4279-5025-4c36-b8cd-55bf6b3bd1ee',
  version: 3,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-10-05T09:00:00Z',
  updatedAt: '2026-10-05T09:00:00Z',
  deletedAt: null,
  values: { name: 'Root' },
};
const reference = relationReferenceSchema.parse({
  ...root,
  id: targetId,
  objectKey: 'Payment',
  referenceLabel: 'Payment 1',
  referenceReadable: true,
  referencePresentation: { open: 'record' as const, hasImage: false },
  values: {},
});
const preview = {
  items: [reference],
  total: 1,
  complete: true,
  atVersion: root.version,
  policyRevision: 5,
  modelRevision: revision,
  dependencies: ['Payment'],
};
const proof = { policyRevision: 5, modelRevision: revision };
const key = ['records', root.objectKey, 'one', root.id];

describe('canonical Query relation coverage', () => {
  it.each([1, 10, 100])(
    'retains unrelated pages and copies only a changed membership path among %i pages',
    (count) => {
      const rows = Array.from({ length: count }, (_, page) =>
        Array.from({ length: 20 }, (_, row) => ({
          ...root,
          id: `${page}-${row}`,
          relationPreviews: { payments: { ...preview, dependencies: [] } },
        })),
      );
      const data = {
        pages: rows.map((items) => ({ items })),
        pageParams: rows.map((_, index) => index),
      };
      Object.defineProperty(data.pages[0]!, 'unrelated', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('unrelated payload traversed');
        },
      });
      expect(clearRecordRelationPreviews(data, { Other: ['changed'] }, {})).toBe(data);
      Reflect.deleteProperty(data.pages[0]!, 'unrelated');
      const next = clearRecordRelationPreviews(
        data,
        { WorkItem: [`${count - 1}-19`] },
        { WorkItem: [`${count - 1}-19`] },
      ) as typeof data;
      expect(next).not.toBe(data);
      expect(next.pageParams).toBe(data.pageParams);
      expect(next.pages.at(-1)!.items.at(-1)!.relationPreviews).toEqual({});
      for (let page = 0; page < count - 1; page++) expect(next.pages[page]).toBe(data.pages[page]);
      expect(next.pages.at(-1)!.items[0]).toBe(data.pages.at(-1)!.items[0]);
      expect(data.pages.at(-1)!.items.at(-1)!.relationPreviews.payments).toBeDefined();
    },
  );

  it('retains displayed relations during ordinary global reconnect refresh and purges explicit configuration invalidation', async () => {
    const cache = new QueryClient();
    const current = { ...root, relationPreviews: { payments: preview } };
    cache.setQueryData(key, current);
    let finish!: () => void;
    const pending = new Promise<typeof current>((resolve) => {
      finish = () => resolve(current);
    });
    const observer = new QueryObserver(cache, {
      queryKey: key,
      queryFn: () => pending,
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => {});
    const refreshing = invalidateRecords(cache);
    const retained = cache.getQueryData<HydratedRecordEnvelope>(key)!;
    expect(retained.relationPreviews?.payments?.items).toEqual(preview.items);
    expect(relationPreviewDisplayOnly(retained.relationPreviews!.payments!)).toBe(true);
    finish();
    await refreshing;
    expect(observer.getCurrentResult().data?.relationPreviews.payments).toEqual(preview);
    await invalidateConfiguration(cache);
    // The active reader has revalidated; a disabled cached view stays purged.
    stop();
    observer.destroy();
    await invalidateConfiguration(cache);
    expect(cache.getQueryData<HydratedRecordEnvelope>(key)?.relationPreviews).toEqual({});
    cache.clear();
  });
  it('keeps scoped stale display through a version update without accepting it as current coverage', () => {
    const current = { ...root, relationPreviews: { payments: preview } };
    const stale = clearRecordRelationPreviews(
      current,
      { Payment: [targetId] },
      {},
      true,
    ) as HydratedRecordEnvelope;
    expect(stale.relationPreviews?.payments?.items).toBe(preview.items);
    expect(relationPreviewDisplayOnly(stale.relationPreviews!.payments!)).toBe(true);
    const updated = mergeRecordProjection(
      stale,
      { ...root, version: 4 },
      { ...proof, preserveDisplay: true },
    );
    expect(updated.relationPreviews?.payments?.items).toBe(preview.items);
    expect(updated.relationPreviews?.payments?.atVersion).toBe(root.version);
    expect(relationPreviewDisplayOnly(updated.relationPreviews!.payments!)).toBe(true);
    const denied = mergeRecordProjection(
      updated,
      { ...root, version: 4, relationPreviews: { payments: null } },
      { ...proof, preserveDisplay: true },
    );
    expect(denied.relationPreviews?.payments).toBeNull();
    expect(
      mergeRecordProjection(
        updated,
        { ...root, version: 4 },
        { ...proof, policyRevision: 6, preserveDisplay: true },
      ).relationPreviews,
    ).toEqual({});
    expect(clearRecordRelationPreviews(stale)).toEqual({ ...root, relationPreviews: {} });
  });
  it('reuses payload versions without borrowing selection, policy or model coverage', () => {
    const cache = new QueryClient();
    const newer = { ...root, version: 9, values: { name: 'Committed' } };
    cache.setQueryData(['records', root.objectKey, 'kanban-board'], {
      ...proof,
      payloadRevision: 'identities',
      pages: [{ items: [newer, { ...root, id: targetId }] }],
    });
    const incoming = { ...proof, payloadRevision: 'identities', items: [root], total: 1 };
    expect(reconcileRecordPage(cache, root.objectKey, incoming)).toEqual({
      ...incoming,
      items: [newer],
    });
    for (const changed of [
      { policyRevision: 6 },
      { modelRevision: 'new' },
      { payloadRevision: 'new-identities' },
    ]) {
      const page = { ...incoming, ...changed };
      expect(reconcileRecordPage(cache, root.objectKey, page)).toEqual(page);
    }
    const refreshed = { ...incoming, items: [{ ...newer, values: { name: 'Virtual refreshed' } }] };
    expect(reconcileRecordPage(cache, root.objectKey, refreshed)).toEqual(refreshed);
    cache.clear();
  });
  it('indexes a whole page once and preserves the newest committed version', () => {
    const cache = new QueryClient();
    const rows = Array.from({ length: 50 }, () => ({ ...root, id: crypto.randomUUID() }));
    cache.setQueryData(['records', root.objectKey, 'page', 0], { items: rows });
    const current = { ...rows[0]!, version: 7, values: { name: 'Newer detail' } };
    cache.setQueryData(['records', root.objectKey, 'one', current.id], current);
    const scan = vi.spyOn(cache.getQueryCache(), 'findAll');
    const result = cachedRecords(cache, root.objectKey, new Set(rows.map((row) => row.id)));
    expect(scan).toHaveBeenCalledTimes(1);
    expect(result.size).toBe(50);
    expect(result.get(current.id)).toEqual(current);
    expect(cache.getQueryData(['records', root.objectKey, 'page', 0])).toEqual({ items: rows });
    cache.clear();
  });
  it('uses only complete verified embedded membership as an editing baseline', () => {
    const cache = new QueryClient();
    const metadata = { ...object([field('payments', 'relation_many')]), ...proof };
    metadata.relations = [
      {
        sourceObject: 'WorkItem',
        key: 'payments',
        field: 'payments',
        kind: 'many_to_many',
        direction: 'forward',
        relatedObjects: ['Payment'],
        cardinality: 'many',
      },
    ];
    cache.setQueryData(['metadata', 'object', root.objectKey], metadata);
    const address = { objectKey: root.objectKey, recordId: root.id, fieldKey: 'payments' };
    for (const entry of [
      null,
      { ...preview, total: 2, complete: false },
      { ...preview, displayOnly: true },
    ]) {
      cache.setQueryData(key, { ...root, relationPreviews: { payments: entry } });
      expect(cachedRelationValue(cache, address)).toBeUndefined();
    }
    cache.setQueryData(key, { ...root, relationPreviews: { payments: preview } });
    expect(cachedRelationValue(cache, address)).toEqual({ value: [targetId] });
    cache.setQueryData(key, {
      ...root,
      relationPreviews: { payments: { ...preview, items: [], total: 0 } },
    });
    expect(cachedRelationValue(cache, address)).toEqual({ value: [] });
    cache.clear();
  });
  it('applies freshness to actual commit paths and clears target dependencies before rendering', () => {
    const cache = new QueryClient();
    cache.setQueryData(key, { ...root, relationPreviews: { payments: preview } });
    const targetKey = ['records', reference.objectKey, 'one', reference.id];
    cache.setQueryData(targetKey, reference);
    const captures = captureRecordQueryDependencies(cache, { Payment: [targetId] });
    expect(captures.has(cache.getQueryCache().find({ queryKey: key })!.queryHash)).toBe(true);
    commitRecord(
      cache,
      {
        ...reference,
        version: 4,
        values: { name: 'New' },
        referenceLabel: undefined,
        referencePresentation: undefined,
      },
      { relations: {} },
    );
    expect(cache.getQueryData<Record<string, unknown>>(key)?.relationPreviews).toEqual({
      payments: { ...preview, displayOnly: true },
    });
    expect(
      cache.getQueryData<Record<string, unknown>>(targetKey)?.referencePresentation,
    ).toBeUndefined();
    cache.clear();
  });
  it('merges verified same-version field coverage without a second detail cache', () => {
    const existing = { ...root, relationPreviews: { first: preview, denied: null } };
    const incoming = { ...root, relationPreviews: { second: preview } };
    const merged = mergeRecordProjection(existing, incoming, proof);
    expect(Object.keys(merged.relationPreviews ?? {})).toEqual(['first', 'second']);
    expect(existing.relationPreviews).toHaveProperty('denied', null);
    expect(
      mergeRecordProjection(existing, incoming, { ...proof, preserveUnavailable: true })
        .relationPreviews,
    ).toHaveProperty('denied', null);
  });

  it.each([
    { ...preview, atVersion: root.version - 1 },
    { ...preview, policyRevision: 4 },
    { ...preview, modelRevision: 'b'.repeat(64) },
  ])('drops unverified prior field coverage', (previous) => {
    const merged = mergeRecordProjection(
      { ...root, relationPreviews: { stale: previous } },
      { ...root, relationPreviews: { fresh: preview } },
      proof,
    );
    expect(Object.keys(merged.relationPreviews ?? {})).toEqual(['fresh']);
  });

  it('rejects an older HTTP projection after a newer WSS commit', () => {
    const committed = { ...root, version: 4, values: { name: 'Committed' }, relationPreviews: {} };
    const stale = { ...root, relationPreviews: { payments: preview } };
    expect(mergeRecordProjection(committed, stale, proof)).toBe(committed);
  });

  it('rebases untouched coverage only with known membership proof', () => {
    const current = { ...root, relationPreviews: { payments: preview } };
    const committed = { ...root, version: 4, values: { name: 'Changed scalar' } };
    const rebased = mergeRecordProjection(current, committed, { ...proof, relations: {} });
    expect(rebased.relationPreviews?.payments?.atVersion).toBe(4);
    expect(rebased.relationPreviews?.payments?.items).toBe(preview.items);
    for (const relations of [undefined, { WorkItem: [root.id] }, { WorkItem: null }])
      expect(
        mergeRecordProjection(current, committed, { ...proof, relations }).relationPreviews,
      ).toEqual({});
    expect(
      mergeRecordProjection(current, root, { ...proof, relations: { WorkItem: [root.id] } })
        .relationPreviews,
    ).toEqual({});
  });

  it('drops inherited label, route and image decoration on newer or computed target data', () => {
    const current = {
      ...reference,
      referencePresentation: { open: 'user' as const, hasImage: true },
      values: { recordImage: { stale: 'image' }, name: 'Old label' },
    };
    for (const version of [current.version, current.version + 1]) {
      const merged = mergeRecordProjection(current, {
        ...root,
        objectKey: reference.objectKey,
        id: targetId,
        version,
        values: { name: 'New label' },
      });
      expect(merged).not.toHaveProperty('referenceLabel');
      expect(merged).not.toHaveProperty('referencePresentation');
      expect(merged).not.toHaveProperty('referenceReadable');
      expect(merged.values).not.toHaveProperty('recordImage');
    }
    expect(current.referenceLabel).toBe('Payment 1');
  });

  it('never promotes minimal embedded references to target detail or editing baselines', () => {
    const cache = new QueryClient();
    cache.setQueryData(key, { ...root, relationPreviews: { payments: preview } });
    expect(cachedRecord(cache, reference.objectKey, targetId)).toBeUndefined();
    expect(cachedRecord(cache, root.objectKey, root.id)?.values).toEqual(root.values);
    cache.clear();
  });

  it('invalidates an empty prefix by declared target dependency, without probing unavailable fields', () => {
    const current = {
      ...root,
      relationPreviews: {
        payments: { ...preview, items: [], total: 0, complete: true },
        denied: null,
      },
    };
    const scopes = { Payment: [targetId] };
    expect(conditionDependenciesAffected(key, current, scopes)).toBe(true);
    const cleared = clearRecordRelationPreviews(current, scopes, {});
    expect(cleared).toEqual({ ...root, relationPreviews: { denied: null } });
    expect(hydratedRecordSchema.safeParse(cleared).success).toBe(true);
    expect(conditionDependenciesAffected(key, cleared, scopes)).toBe(false);
  });

  it('clears only changed memberships and targets, preserves scalar proof, and handles gaps', () => {
    const current = {
      ...root,
      relationPreviews: {
        payments: preview,
        contacts: { ...preview, dependencies: ['Contact'] },
        denied: null,
      },
    };
    expect(clearRecordRelationPreviews(current, { WorkItem: [root.id] }, {})).toBe(current);
    expect(clearRecordRelationPreviews(current, { Payment: [targetId] }, {})).toEqual({
      ...root,
      relationPreviews: { contacts: current.relationPreviews.contacts, denied: null },
    });
    expect(
      clearRecordRelationPreviews(current, { WorkItem: [root.id] }, { WorkItem: [root.id] }),
    ).toEqual({ ...root, relationPreviews: {} });
    expect(clearRecordRelationPreviews(current)).toEqual({ ...root, relationPreviews: {} });
  });

  it('captures before clearing and coalesces a single canonical root refresh without loops', async () => {
    const cache = new QueryClient();
    const current = {
      ...root,
      relationPreviews: { payments: { ...preview, items: [], total: 0, complete: true } },
    };
    const refreshed = {
      ...root,
      relationPreviews: {
        payments: {
          ...preview,
          items: [{ ...reference, version: 4, referenceLabel: 'New payment label' }],
        },
      },
    };
    cache.setQueryData(key, current);
    const read = vi.fn().mockResolvedValue(refreshed);
    const observer = new QueryObserver(cache, {
      queryKey: key,
      queryFn: read,
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => {});
    expect(read).not.toHaveBeenCalled();
    const scopes = { Payment: [targetId] };
    const captured = captureRecordQueryDependencies(cache, scopes);
    expect(captured.size).toBe(1);
    cache.setQueryData(key, clearRecordRelationPreviews(current, scopes, {}));
    await Promise.all([
      invalidateRecords(cache, scopes, {}, captured),
      invalidateRecords(cache, scopes, {}, captured),
    ]);
    expect(read).toHaveBeenCalledOnce();
    expect(observer.getCurrentResult().data).toEqual(refreshed);
    await Promise.resolve();
    await Promise.resolve();
    expect(read).toHaveBeenCalledOnce();
    stop();
    cache.clear();
  });
});
