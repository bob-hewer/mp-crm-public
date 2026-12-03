import { QueryClient } from '@tanstack/vue-query';
import { expect, it, vi } from 'vitest';
import {
  capturePayloadReuse,
  snapshotKnownRecords,
  payloadRequest,
  restorePayload,
} from '@core/presentation/payload-reuse';

const proof = { policyRevision: 1, modelRevision: 'model', payloadRevision: 'identity' };
it('stops snapshot serialization at the byte budget instead of walking every cached page', () => {
  const cache = new QueryClient();
  const items = Array.from({ length: 1000 }, (_, index) => ({
    id: `large-${index}`,
    objectKey: 'Task',
    version: 1,
    values: { description: 'x'.repeat(8192) },
  }));
  cache.setQueryData(['records', 'Task', 'page'], { ...proof, items });
  const stringify = vi.spyOn(JSON, 'stringify');
  try {
    const snapshot = snapshotKnownRecords(cache, 'Task')!;
    expect(snapshot.request.items.length).toBeLessThan(256);
    const valueSerializations = stringify.mock.calls.filter(
      ([value]) => value && typeof value === 'object' && 'description' in value,
    );
    expect(valueSerializations).toHaveLength(snapshot.request.items.length + 1);
  } finally {
    stringify.mockRestore();
    cache.clear();
  }
});
function setup() {
  const cache = new QueryClient();
  const items = Array.from({ length: 50 }, (_, index) => ({
    id: `row${index}`,
    objectKey: 'Task',
    version: 1,
    values: { name: `Name ${index}`, extra: 'cached' },
  }));
  cache.setQueryData(['records', 'Task', 'page'], { ...proof, items, total: 120 });
  return { cache, items };
}
it('advertises only actual page coverage and restores exact request-time values/current decoration', () => {
  const { cache, items } = setup();
  const snapshot = snapshotKnownRecords(cache, 'Task')!;
  expect(snapshot.request.items).toHaveLength(50);
  items[0]!.values.name = 'Later local mutation';
  const result = snapshot.restore({
    ...proof,
    events: [
      {
        recordId: 'row0',
        recordVersion: 1,
        start: 'current-start',
        color: '#123456',
        reuseValues: true,
        reusedFields: ['name'],
      },
      { recordId: 'row119', recordVersion: 1, values: { name: 'Outside page' } },
    ],
  });
  expect(result).toEqual({
    ...proof,
    events: [
      {
        recordId: 'row0',
        recordVersion: 1,
        start: 'current-start',
        color: '#123456',
        values: { name: 'Name 0' },
      },
      { recordId: 'row119', recordVersion: 1, values: { name: 'Outside page' } },
    ],
  });
  expect(capturePayloadReuse(cache, 'Task')?.request.items).toHaveLength(50);
  cache.clear();
});
it.each(['version', 'identity', 'projection', 'policy', 'model'])(
  'rejects an unproven thin %s response',
  (change) => {
    const { cache } = setup();
    const snapshot = snapshotKnownRecords(cache, 'Task')!;
    const item = {
      id: change === 'identity' ? 'absent' : 'row0',
      version: change === 'version' ? 2 : 1,
      reuseValues: true,
      reusedFields: [change === 'projection' ? 'missing' : 'name'],
    };
    expect(() =>
      snapshot.restore({
        ...proof,
        ...(change === 'policy' ? { policyRevision: 2 } : {}),
        ...(change === 'model' ? { modelRevision: 'other' } : {}),
        items: [item],
      }),
    ).toThrow('Invalid reused record payload');
    cache.clear();
  },
);
it('does not advertise detail without policy/model proof or reference previews', () => {
  const cache = new QueryClient();
  cache.setQueryData(['records', 'Task', 'one'], {
    id: 'one',
    objectKey: 'Task',
    version: 1,
    values: { name: 'Unproven' },
  });
  expect(snapshotKnownRecords(cache, 'Task')).toBeUndefined();
  cache.setQueryData(['records', 'Task', 'page'], {
    ...proof,
    items: [
      {
        id: 'one',
        objectKey: 'Task',
        version: 1,
        values: { name: 'Reference' },
        referenceReadable: true,
      },
    ],
  });
  expect(snapshotKnownRecords(cache, 'Task')).toBeUndefined();
  cache.clear();
});

it('bounds UTF-8 request and cloned values, skips oversized candidates without hiding coverage', () => {
  const cache = new QueryClient();
  cache.setQueryData(['records', 'Task', 'page'], {
    ...proof,
    items: Array.from({ length: 1000 }, (_, index) => ({
      id: `row${index}`,
      objectKey: 'Task',
      version: 1,
      values: { ['поле'.repeat(30)]: index, name: 'name' },
    })),
  });
  const snapshot = snapshotKnownRecords(cache, 'Task')!;
  expect(new TextEncoder().encode(JSON.stringify(snapshot.request)).length).toBeLessThanOrEqual(
    32 * 1024,
  );
  expect(snapshot.request.items.length).toBeLessThan(1000);
  cache.setQueryData(['records', 'Task', 'page'], {
    ...proof,
    items: [
      { id: 'huge', objectKey: 'Task', version: 1, values: { name: 'a'.repeat(2 * 1024 * 1024) } },
      { id: 'small', objectKey: 'Task', version: 1, values: { name: 'Small' } },
    ],
  });
  expect(snapshotKnownRecords(cache, 'Task')!.request.items.map((row) => row.id)).toEqual([
    'small',
  ]);
  cache.clear();
});

it('omits reuse when filters consume the body budget, and rejects unsolicited thin events', () => {
  const { cache } = setup();
  const snapshot = snapshotKnownRecords(cache, 'Task')!;
  const body = { search: 'x'.repeat(63 * 1024) };
  expect(payloadRequest(body, snapshot)).toBe(body);
  expect(() =>
    restorePayload({
      ...proof,
      events: [{ recordId: 'row0', recordVersion: 1, reuseValues: true, reusedFields: ['name'] }],
    }),
  ).toThrow('Unrequested');
  cache.clear();
});
