import { describe, expect, it } from 'vitest';
import {
  explicitRelationHydrationSchema,
  hydratedPageSchema,
  hydratedRecordSchema,
  recordSchema,
  relationHydrationSchema,
  relationPreviewSchema,
} from '@core/records/contracts';

const record = {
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
const reference = {
  ...record,
  objectKey: 'Payment',
  referenceLabel: 'Payment 1',
  referenceReadable: true,
  referencePresentation: { open: 'record', hasImage: false },
  values: {},
};
const preview = {
  items: [reference],
  total: 1,
  complete: true,
  atVersion: 3,
  policyRevision: 5,
  modelRevision: 'a'.repeat(64),
  dependencies: ['Payment'],
};

describe('optional relation hydration contract', () => {
  it('keeps old root and page responses valid without adding fabricated coverage', () => {
    expect(hydratedRecordSchema.parse(record)).toEqual(recordSchema.parse(record));
    const page = hydratedPageSchema.parse({ items: [record], total: 1, policyRevision: 5 });
    expect(page.items[0]).not.toHaveProperty('relationPreviews');
  });

  it('distinguishes unavailable, empty, unrequested and legacy relation coverage', () => {
    const hydrated = hydratedRecordSchema.parse({
      ...record,
      relationPreviews: {
        denied: null,
        payments: { ...preview, items: [], total: 0, complete: true },
      },
    });
    expect(hydrated.relationPreviews?.denied).toBeNull();
    expect(hydrated.relationPreviews?.payments?.dependencies).toEqual(['Payment']);
    expect(hydrated.relationPreviews?.unrequested).toBeUndefined();
    expect(hydratedRecordSchema.parse(record).relationPreviews).toBeUndefined();
  });

  it('retains bounded partial prefixes without claiming a complete membership baseline', () => {
    const result = relationPreviewSchema.parse({ ...preview, total: 20, complete: false });
    expect(result.items).toHaveLength(1);
    expect(result.complete).toBe(false);
    expect(result.atVersion).toBe(record.version);
  });

  it.each([
    { total: 0, complete: false },
    { total: 1, complete: false },
    { total: 2, complete: true },
  ])('rejects inconsistent coverage $total/$complete', (coverage) => {
    expect(relationPreviewSchema.safeParse({ ...preview, ...coverage }).success).toBe(false);
  });

  it('requires published reference presentation rather than target metadata or full values', () => {
    const result = relationPreviewSchema.parse(preview);
    expect(result.items[0]?.referencePresentation).toEqual({ open: 'record', hasImage: false });
    expect(result.items[0]?.values).toEqual({});
    expect(
      relationPreviewSchema.safeParse({
        ...preview,
        items: [{ ...reference, values: { name: 'Target title' } }],
      }).success,
    ).toBe(false);
    const { referencePresentation: _presentation, ...undecorated } = reference;
    expect(relationPreviewSchema.safeParse({ ...preview, items: [undecorated] }).success).toBe(
      false,
    );
  });

  it('preserves canonical images, null images and unavailable administrative routes', () => {
    const image = {
      original: record.id,
      crop: { x: 0, y: 0, size: 1 },
      variants: Object.fromEntries([64, 128, 256, 1024].map((size) => [size, record.id])),
    };
    for (const recordImage of [null, image]) {
      const result = relationPreviewSchema.parse({
        ...preview,
        items: [
          {
            ...reference,
            referenceReadable: false,
            referencePresentation: { open: null, hasImage: true },
            values: { recordImage },
          },
        ],
      });
      expect(result.items[0]?.referencePresentation.open).toBeNull();
      expect(result.items[0]?.values.recordImage).toEqual(recordImage);
    }
  });

  it('rejects recursively hydrated references and overlong individual prefixes', () => {
    expect(
      relationPreviewSchema.safeParse({
        ...preview,
        items: [{ ...reference, relationPreviews: {} }],
      }).success,
    ).toBe(false);
    expect(
      relationPreviewSchema.safeParse({
        ...preview,
        items: Array.from({ length: 51 }, () => reference),
        total: 51,
      }).success,
    ).toBe(false);
  });

  it('bounds coverage to 50 fields and 5000 embedded rows without omitted-field admission', () => {
    const pair = { ...preview, items: [reference, reference], total: 2 };
    const relationPreviews = Object.fromEntries(
      Array.from({ length: 50 }, (_, index) => [`relation${index}`, pair]),
    );
    const root = { ...record, relationPreviews };
    expect(hydratedRecordSchema.safeParse(root).success).toBe(true);
    expect(
      hydratedRecordSchema.safeParse({
        ...root,
        relationPreviews: { ...relationPreviews, extra: null },
      }).success,
    ).toBe(false);
    const page = {
      items: Array.from({ length: 50 }, () => root),
      total: 50,
      policyRevision: 5,
    };
    expect(hydratedPageSchema.safeParse(page).success).toBe(true);
    expect(hydratedPageSchema.safeParse({ ...page, items: [...page.items, root] }).success).toBe(
      false,
    );
  });

  it('allows table layout defaults but requires explicit card fields', () => {
    expect(relationHydrationSchema.parse({ limit: 2 })).toEqual({ limit: 2 });
    expect(explicitRelationHydrationSchema.safeParse({ limit: 50 }).success).toBe(false);
    expect(explicitRelationHydrationSchema.parse({ fields: [], limit: 50 })).toEqual({
      fields: [],
      limit: 50,
    });
  });

  it.each([
    { fields: ['payments', 'payments'], limit: 2 },
    { fields: Array.from({ length: 51 }, (_, index) => `relation${index}`), limit: 2 },
    { fields: ['Invalid'], limit: 2 },
    { fields: ['payments'], limit: 0 },
    { fields: ['payments'], limit: 51 },
  ])('rejects unsupported request bounds $fields/$limit', (request) => {
    expect(relationHydrationSchema.safeParse(request).success).toBe(false);
  });
});
