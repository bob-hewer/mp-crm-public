import { expect, it, vi } from 'vitest';
import { CreatedRelationLink } from '@core/relations/created-relation-link';
import type { RelationsApi } from '@core/relations/relations-api';
import { ApiError } from '@core/http/errors';
import type { RelationDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from './fixtures';

const descriptor: RelationDescriptor = {
  sourceObject: 'Parent',
  key: 'children',
  field: 'children',
  kind: 'many_to_many',
  direction: 'forward',
  cardinality: 'many',
  relatedObjects: ['Child'],
};
const parent: RecordEnvelope = {
  objectKey: 'Parent',
  id: 'parent',
  version: 7,
  values: {},
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
};
const child: RecordEnvelope = { ...parent, objectKey: 'Child', id: 'created' };
function fixture(relation = descriptor) {
  const metadata = {
    ...object([field('children', relation.cardinality === 'one' ? 'relation' : 'relation_many')]),
    key: 'Parent',
    relations: [relation],
  };
  const records = { get: vi.fn(async () => parent) };
  const descriptions = { object: vi.fn(async () => metadata) };
  const relations = {
    query: vi.fn(async () => ({ items: [] as RecordEnvelope[], total: 0, policyRevision: 1 })),
    change: vi.fn<RelationsApi['change']>(async () => ({
      objectKey: 'Parent',
      recordId: parent.id,
      version: 8,
      modelRevision: metadata.modelRevision,
      changed: true,
    })),
  };
  const linked = vi.fn(async () => {});
  const controller = new CreatedRelationLink(records, descriptions, relations, linked);
  const create = vi.fn(async () => child);
  const begin = () =>
    controller.create(
      { descriptor: relation, anchor: { objectKey: parent.objectKey, recordId: parent.id } },
      metadata.modelRevision,
      create,
    );
  return { controller, records, descriptions, metadata, relations, linked, create, begin };
}

it('uses the freshly read parent version after independent child creation', async () => {
  const test = fixture();
  await test.begin();
  expect(test.create).toHaveBeenCalledOnce();
  expect(test.relations.change).toHaveBeenCalledWith(
    expect.anything(),
    7,
    test.metadata.modelRevision,
    'link',
    { objectKey: 'Child', recordId: 'created' },
  );
  expect(test.controller.pending.value).toBeUndefined();
  expect(test.linked).toHaveBeenCalledOnce();
});

it.each([409, 0])(
  'keeps created identity after link failure %s and retries only linking',
  async (status) => {
    const test = fixture();
    test.relations.change.mockRejectedValueOnce(new ApiError(status, 'CONFLICT', 'Failed'));
    await test.begin();
    expect(test.controller.pending.value?.child.recordId).toBe('created');
    await test.begin();
    expect(test.create).toHaveBeenCalledOnce();
    test.records.get.mockResolvedValue({ ...parent, version: 9 });
    await test.controller.retry();
    expect(test.create).toHaveBeenCalledOnce();
    expect(test.relations.change.mock.calls[1]).toEqual([
      expect.anything(),
      9,
      test.metadata.modelRevision,
      'link',
      { objectKey: 'Child', recordId: 'created' },
    ]);
    expect(test.controller.pending.value).toBeUndefined();
  },
);

it('recognizes a link whose success response was lost without repeating the command', async () => {
  const test = fixture();
  test.relations.change.mockRejectedValueOnce(new ApiError(0, 'NETWORK_ERROR', 'Unknown'));
  await test.begin();
  test.relations.query.mockResolvedValue({ items: [child], total: 1, policyRevision: 1 });
  await test.controller.retry();
  expect(test.relations.change).toHaveBeenCalledOnce();
  expect(test.create).toHaveBeenCalledOnce();
  expect(test.controller.pending.value).toBeUndefined();
});

it('requires an explicit singular replacement and confirms the exact current relation', async () => {
  const test = fixture({ ...descriptor, kind: 'many_to_one', cardinality: 'one' });
  test.relations.query.mockResolvedValue({
    items: [{ ...child, id: 'old' }],
    total: 1,
    policyRevision: 1,
  });
  await test.begin();
  expect(test.relations.change).not.toHaveBeenCalled();
  expect(test.controller.replacement.value?.recordId).toBe('old');
  test.relations.query.mockResolvedValue({
    items: [{ ...child, id: 'newer' }],
    total: 1,
    policyRevision: 1,
  });
  await test.controller.retry(true);
  expect(test.relations.change).not.toHaveBeenCalled();
  expect(test.controller.replacement.value?.recordId).toBe('newer');
  await test.controller.retry(true);
  expect(test.relations.change.mock.calls[0]?.[3]).toBe('set');
});

it('does not replace unreadable membership or silently accept model and ACL changes', async () => {
  const test = fixture({ ...descriptor, kind: 'many_to_one', cardinality: 'one' });
  test.relations.query.mockResolvedValue({ items: [], total: 1, policyRevision: 2 });
  await test.begin();
  expect(test.controller.replacement.value).toBeUndefined();
  await test.controller.retry(true);
  expect(test.relations.change).not.toHaveBeenCalled();
  test.descriptions.object.mockResolvedValue({ ...test.metadata, modelRevision: 'changed' });
  await test.controller.retry();
  expect(test.relations.change).not.toHaveBeenCalled();
  test.descriptions.object.mockResolvedValue({
    ...test.metadata,
    actions: { read: true, update: false },
  });
  await test.controller.retry();
  expect(test.relations.change).not.toHaveBeenCalled();
  expect(test.controller.pending.value?.child.recordId).toBe('created');
});

it('checks other polymorphic targets before offering replacement', async () => {
  const test = fixture({
    ...descriptor,
    kind: 'polymorphic_to_one',
    cardinality: 'one',
    relatedObjects: ['Child', 'Other'],
  });
  test.relations.query
    .mockResolvedValueOnce({ items: [], total: 0, policyRevision: 1 })
    .mockResolvedValueOnce({
      items: [{ ...child, objectKey: 'Other', id: 'existing' }],
      total: 1,
      policyRevision: 1,
    });
  await test.begin();
  expect(test.relations.query).toHaveBeenCalledTimes(2);
  expect(test.controller.replacement.value).toEqual({ objectKey: 'Other', recordId: 'existing' });
  expect(test.relations.change).not.toHaveBeenCalled();
});

it('does not link or reveal a late creation after actor change or disposal', async () => {
  const test = fixture();
  let complete!: (record: RecordEnvelope) => void;
  test.create.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const pending = test.begin();
  test.controller.cancel();
  complete(child);
  await pending;
  expect(test.controller.pending.value).toBeUndefined();
  expect(test.relations.change).not.toHaveBeenCalled();
  expect(test.linked).not.toHaveBeenCalled();
});

it('fences a late parent read and serializes repeated retry clicks', async () => {
  const test = fixture();
  test.relations.change.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'Changed'));
  await test.begin();
  let finish!: (record: RecordEnvelope) => void;
  test.records.get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const retry = test.controller.retry();
  await test.controller.retry();
  test.controller.cancel();
  finish(parent);
  await retry;
  expect(test.relations.change).toHaveBeenCalledOnce();
  expect(test.controller.pending.value).toBeUndefined();
});
