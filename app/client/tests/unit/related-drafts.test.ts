import { expect, it, vi } from 'vitest';
import { field, object } from './fixtures';
import {
  useRelatedDrafts,
  type StagedRecord,
  type DraftRecordSnapshot,
} from '@core/forms/related-drafts';
import { ApiError } from '@core/http/errors';
import { relatedCreatePreset } from '@core/relations/relation-values';
import type { RelationDescriptor } from '@core/metadata/contracts';

const children: RelationDescriptor = {
  sourceObject: 'Item',
  key: 'payment',
  direction: 'reverse',
  cardinality: 'many',
  relatedObjects: ['Item'],
  field: 'items',
  kind: 'many_to_one',
};
const payment: RelationDescriptor = {
  ...children,
  direction: 'forward',
  cardinality: 'one',
  relatedObjects: ['Payment'],
  field: 'parent',
};
function fixture() {
  const parent: DraftRecordSnapshot = {
    recordId: crypto.randomUUID(),
    objectKey: 'Payment',
    label: 'Parent',
    values: { order: 'order-id', total: '5.00' },
    metadata: {
      ...object([field('order'), field('items', 'relation_many')]),
      key: 'Payment',
      relations: [children],
    },
  };
  const item: StagedRecord = {
    snapshot: {
      recordId: crypto.randomUUID(),
      objectKey: 'Item',
      label: 'Item 1',
      metadata: {
        ...object([field('parent', 'relation'), field('quantity', 'integer')]),
        key: 'Item',
        relations: [payment],
      },
      values: { quantity: 1, total: '5.00' },
    },
    input: {
      recordId: '',
      objectKey: 'Item',
      fieldKey: 'items',
      modelRevision: 'v1',
      values: { quantity: 1, parent: parent.recordId },
    },
    discard: vi.fn(),
  };
  item.input.recordId = item.snapshot.recordId;
  const root = useRelatedDrafts(
    () => parent,
    () => ({ order: 'order-id' }),
    () => undefined,
  );
  return { parent, item, root };
}

it('keeps projected values and identity available in the child, while submission includes only writable inputs', async () => {
  const { parent, item, root } = fixture();
  const values = relatedCreatePreset(
    parent.metadata,
    parent.values,
    item.snapshot.metadata,
    children,
    parent,
  );
  expect(values).toEqual({ parent: parent.recordId });
  const result = root.context.open('items', 'parent', 'Item', values);
  const target = root.active.value!;
  const child = useRelatedDrafts(
    () => item.snapshot,
    () => item.input.values,
    () => target,
  );
  expect(child.context.resolve(parent)).toEqual(parent);
  expect(child.context.parent()).toEqual({
    recordId: parent.recordId,
    objectKey: 'Payment',
    fieldKey: 'items',
    modelRevision: parent.metadata.modelRevision,
    values: { order: 'order-id' },
  });
  root.accept(item);
  await expect(result).resolves.toEqual(item.snapshot);
  expect(root.context.children()).toEqual([item.input]);
  expect(child.context.children()).toEqual([item.input]);
  expect(root.context.resolve(item.snapshot)?.values).toEqual({ quantity: 1, total: '5.00' });
  expect(root.context.children()[0]!.values).not.toHaveProperty('total');
  root.clear(false);
  expect(item.discard).not.toHaveBeenCalled();
});

it('reopens the rejected child with its input and identity, retaining its reservation until it is discarded', async () => {
  const { item, root } = fixture();
  const pending = root.context.open('items', 'parent', 'Item', {});
  root.accept(item);
  await pending;
  const failure = new ApiError(422, 'VALIDATION_FAILED', 'Amount exceeds the balance', undefined, {
    relatedDraft: { fieldKey: 'items', objectKey: 'Item', recordId: item.input.recordId },
  });
  expect(root.rejected(failure)).toBe(true);
  expect(root.active.value).toMatchObject({
    inverse: 'parent',
    existing: item,
    error: failure,
    values: item.input.values,
  });
  root.close();
  expect(item.discard).not.toHaveBeenCalled();
  root.context.edit(item.snapshot);
  const replacement = {
    ...item,
    input: { ...item.input, values: { ...item.input.values, quantity: 2 } },
    discard: vi.fn(),
  };
  root.accept(replacement);
  expect(root.context.children()).toEqual([replacement.input]);
  root.context.prune('items', []);
  root.clear();
  expect(item.discard).toHaveBeenCalledExactlyOnceWith();
});

it('cancelling an open child leaves siblings in the parent and cancelling the parent releases them', async () => {
  const { root, item } = fixture();
  const first = root.context.open('items', 'parent', 'Item', {});
  root.accept(item);
  await first;
  const second = root.context.open('items', 'parent', 'Item', {});
  root.close();
  await expect(second).resolves.toBeUndefined();
  expect(root.context.children()).toEqual([item.input]);
  root.clear();
  expect(root.context.children()).toEqual([]);
  expect(item.discard).toHaveBeenCalledOnce();
});
