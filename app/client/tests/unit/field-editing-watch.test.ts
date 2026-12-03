// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { FieldEditing } from '@core/fields/field-editing';
import { FieldHighlights, type FieldAddress } from '@core/fields/field-highlight';
let cache: QueryClient;
let editing: FieldEditing;
afterEach(() => {
  editing?.clear();
  cache?.clear();
  vi.useRealTimers();
});
function setup() {
  vi.useFakeTimers();
  cache = new QueryClient();
  editing = new FieldEditing(cache, new FieldHighlights());
  const frames: { raw: string; type: string; addresses: FieldAddress[] }[] = [];
  editing.attach((raw) => {
    const parsed = JSON.parse(raw);
    frames.push({ raw, type: parsed.type, addresses: parsed.addresses });
    editing.receive({ type: 'field.ack', requestId: parsed.requestId });
    return true;
  });
  editing.connected();
  return frames;
}
const address = (index: number): FieldAddress => ({
  objectKey: 'WorkItem',
  recordId: '10000000-0000-4000-8000-000000000001',
  fieldKey: `field${index}`,
});
it('batches real watch/unwatch commands in chunks of at most 50 addresses', async () => {
  const frames = setup();
  const releases = Array.from({ length: 125 }, (_, index) => editing.watch(address(index)));
  expect(frames).toHaveLength(0);
  await Promise.resolve();
  expect(frames.map((frame) => frame.addresses.length)).toEqual([50, 50, 25]);
  expect(frames.flatMap((frame) => frame.addresses)).toEqual(
    Array.from({ length: 125 }, (_, index) => address(index)),
  );
  for (const frame of frames) {
    expect(frame.type).toBe('field.watch');
    expect(frame.raw.length).toBeLessThanOrEqual(8192);
    expect(JSON.parse(frame.raw).address).toBeUndefined();
  }
  releases.forEach((release) => release());
  await Promise.resolve();
  expect(frames.slice(3).map((frame) => frame.addresses.length)).toEqual([50, 50, 25]);
  expect(frames.slice(3).every((frame) => frame.type === 'field.unwatch')).toBe(true);
});
it('chunks long field addresses by the actual serialized frame budget, not only address count', async () => {
  const frames = setup();
  const addresses = Array.from({ length: 80 }, (_, index) => ({
    ...address(index),
    objectKey: 'Объект'.repeat(35),
    fieldKey: `поле_${index}_` + 'a'.repeat(350),
  }));
  addresses.forEach((value) => editing.watch(value));
  await Promise.resolve();
  expect(frames.length).toBeGreaterThan(2);
  expect(frames.flatMap((frame) => frame.addresses)).toEqual(addresses);
  for (const frame of frames) {
    expect(frame.raw.length).toBeLessThanOrEqual(8192);
    expect(frame.addresses.length).toBeLessThanOrEqual(50);
  }
});
it('retains reference counts and cancels mount/unmount churn before sending', async () => {
  const frames = setup();
  const release1 = editing.watch(address(1));
  const release2 = editing.watch(address(1));
  const fleeting = editing.watch(address(2));
  fleeting();
  await Promise.resolve();
  expect(frames).toHaveLength(1);
  expect(frames[0]!.addresses).toEqual([address(1)]);
  release1();
  await Promise.resolve();
  expect(frames).toHaveLength(1);
  release2();
  await Promise.resolve();
  expect(frames).toHaveLength(2);
  expect(frames[1]).toMatchObject({ type: 'field.unwatch', addresses: [address(1)] });
});
it('discards unsent commands on disconnect and resubscribes only active references after reconnect', async () => {
  const frames = setup();
  const gone = editing.watch(address(1));
  editing.watch(address(2));
  editing.disconnected();
  gone();
  await Promise.resolve();
  expect(frames).toHaveLength(0);
  editing.connected();
  await Promise.resolve();
  expect(frames).toHaveLength(1);
  expect(frames[0]!.addresses).toEqual([address(2)]);
});
