// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { FieldEditing, occupiedMessage, type FieldSnapshot } from '@core/fields/field-editing';
import { FieldHighlights, fieldAddressKey } from '@core/fields/field-highlight';
import { accentHighlight } from '@core/ui/accent-highlight';
import { cachedRecord, commitRecord } from '@core/records/record-cache';
import { recordSchema, type RecordEnvelope } from '@core/records/contracts';

const address = {
  objectKey: 'WorkItem',
  recordId: '10000000-0000-4000-8000-000000000001',
  fieldKey: 'name',
};
const actorId = '20000000-0000-4000-8000-000000000001';
let service: FieldEditing;
let cache: QueryClient;
afterEach(() => {
  service?.clear();
  cache?.clear();
  vi.useRealTimers();
});
function setup() {
  vi.useFakeTimers();
  cache = new QueryClient();
  const highlights = new FieldHighlights();
  service = new FieldEditing(cache, highlights);
  const sent: { type: string; requestId: string; token?: string }[] = [];
  service.attach((value) => {
    sent.push(JSON.parse(value));
    return true;
  });
  service.connected();
  return { highlights, sent };
}
function snapshot(
  version = 1,
  generation = 1,
  value: unknown = 'Before',
): FieldSnapshot & { record: RecordEnvelope } {
  return {
    ...address,
    generation,
    exclusive: null,
    revoked: [],
    value,
    editors: [],
    record: {
      objectKey: address.objectKey,
      id: address.recordId,
      version,
      values: { name: value, other: 'Preserved' },
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    },
  };
}
function receive(field: FieldSnapshot) {
  service.receive({ type: 'fields.changed', fields: [field] });
}
it('enters immediately, waits for background registration only at save and sends fencing headers', async () => {
  const { sent } = setup();
  const participant = service.begin(address);
  expect(participant.registered).toBe(false);
  let ready = false;
  const saving = service.prepare(snapshot().record, ['name']).then(() => {
    ready = true;
  });
  await Promise.resolve();
  expect(ready).toBe(false);
  const begin = sent.find((row) => row.type === 'field.begin')!;
  service.receive({ type: 'field.ack', requestId: begin.requestId });
  await saving;
  expect(service.headers()).toEqual({
    'X-Field-Editing': JSON.stringify({ [fieldAddressKey(address)]: participant.token }),
  });
});
it('presence and initial watch replies neither cancel reads nor overwrite query projections', () => {
  setup();
  const cancel = vi.spyOn(cache, 'cancelQueries');
  const key = ['records', address.objectKey, 'one', address.recordId];
  cache.setQueryData(key, snapshot().record);
  receive(snapshot());
  receive({
    ...snapshot(1, 2),
    editors: [{ token: crypto.randomUUID(), actorId, label: 'Editor', ordinal: 1 }],
  });
  expect(cancel).not.toHaveBeenCalled();
  expect(cache.getQueryData(key)).toEqual(snapshot().record);
});
it('projects a failed editing acknowledgement without displaying the server exception', async () => {
  const { sent } = setup();
  const participant = service.begin(address);
  service.receive({
    type: 'field.ack',
    requestId: sent[0]!.requestId,
    error: 'Raw WebSocket error',
  });
  await expect(participant.ready).rejects.toThrow('Raw WebSocket error');
  expect(participant.error).toBe('Повторите попытку или передайте диагностику администратору.');
  expect(participant.revoked).toBe(false);
});
it('installs value before ejection and refuses a late save even before the field UI handles the notice', async () => {
  const { sent } = setup();
  const participant = service.begin(address);
  service.receive({ type: 'field.ack', requestId: sent[0]!.requestId });
  await participant.ready;
  receive(snapshot());
  receive({ ...snapshot(2, 2, 'Committed'), revoked: [participant.token] });
  expect(cache.getQueryData(['records', address.objectKey, 'one', address.recordId])).toEqual(
    snapshot(2, 2, 'Committed').record,
  );
  expect(participant.revoked).toBe(true);
  await expect(service.prepare(snapshot().record, ['name'])).rejects.toThrow(occupiedMessage);
  expect(service.headers()).toEqual({});
});
it('shows the committed remote value, highlights it, and ignores delayed lower generations and versions', () => {
  const { highlights } = setup();
  const participant = service.begin(address);
  const other = { token: crypto.randomUUID(), actorId, label: 'Second', ordinal: 2 };
  receive({ ...snapshot(), editors: [other] });
  receive(snapshot(2, 2, 'New value'));
  expect(participant.remote).toMatchObject({ value: 'New value', label: 'Second' });
  expect(highlights.pulses.has(fieldAddressKey(address))).toBe(true);
  receive(snapshot(1, 3, 'Late HTTP-era value'));
  receive(snapshot(3, 1, 'Late presence generation'));
  expect(service.states.get(fieldAddressKey(address))?.value).toBe('New value');
  vi.advanceTimersByTime(2200);
  expect(highlights.pulses.has(fieldAddressKey(address))).toBe(false);
});
it('priority sends only a coordination command, without saving or releasing the first editor', async () => {
  const { sent } = setup();
  const participant = service.begin(address);
  service.receive({ type: 'field.ack', requestId: sent[0]!.requestId });
  await participant.ready;
  const priority = service.priority(participant);
  await Promise.resolve();
  const frame = sent.find((row) => row.type === 'field.priority')!;
  service.receive({ type: 'field.ack', requestId: frame.requestId });
  await priority;
  expect(sent.map((row) => row.type)).toEqual(['field.begin', 'field.priority']);
  expect(service.participants.get(fieldAddressKey(address))).toBe(participant);
});
it('preserves view decorations and never replaces a newer cached record or highlights an obsolete value', () => {
  const { highlights } = setup();
  receive(snapshot());
  const key = ['records', address.objectKey, 'one', address.recordId];
  cache.setQueryData(key, { ...snapshot(3, 3, 'Newest').record, presentationColor: '#00aa77' });
  receive(snapshot(2, 2, 'Delayed'));
  expect(highlights.pulses.size).toBe(0);
  expect(cache.getQueryData(key)).toMatchObject({ version: 3, values: { name: 'Newest' } });
  commitRecord(cache, snapshot(4, 4, 'Fresh').record);
  expect(cache.getQueryData(key)).toMatchObject({ version: 4, presentationColor: '#00aa77' });
  commitRecord(cache, snapshot(2, 2, 'Old HTTP response').record);
  expect(cache.getQueryData(key)).toMatchObject({ version: 4, values: { name: 'Fresh' } });
});
it('reconnect registers a fresh token and the old connection cannot supply a write header', async () => {
  const { sent } = setup();
  const participant = service.begin(address);
  service.receive({ type: 'field.ack', requestId: sent[0]!.requestId });
  await participant.ready;
  const oldToken = participant.token;
  service.disconnected();
  expect(service.headers()).toEqual({});
  service.connected();
  expect(participant.token).not.toBe(oldToken);
  service.receive({ type: 'field.ack', requestId: sent.at(-1)!.requestId });
  await participant.ready;
  expect(service.headers()['X-Field-Editing']).not.toContain(oldToken);
});
it('repeated accent highlights replace the existing animation and never use a flat background', () => {
  const element = document.createElement('div');
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ cancel }));
  Object.defineProperty(element, 'animate', { value: animate });
  accentHighlight(element);
  accentHighlight(element);
  expect(cancel).toHaveBeenCalledOnce();
  const [frames, options] = animate.mock.calls[0]! as unknown as [
    Keyframe[],
    KeyframeAnimationOptions,
  ];
  expect(frames.some((frame) => frame.boxShadow?.toString().includes('var(--brand)'))).toBe(true);
  expect(frames.every((frame) => frame.backgroundColor === undefined)).toBe(true);
  expect(options.duration).toBe(2200);
});
it('uses table rows as the baseline and highlights every changed field in one committed frame without an open card', () => {
  const { highlights } = setup();
  const pageKey = ['records', address.objectKey, 'table', { limit: 50 }];
  cache.setQueryData(pageKey, { items: [snapshot().record], total: 1 });
  expect(
    cache.getQueryData(['records', address.objectKey, 'one', address.recordId]),
  ).toBeUndefined();
  const updated = snapshot(2, 2, 'Changed');
  updated.record.values.other = 'Also changed';
  service.receive({
    type: 'records.changed',
    fields: [updated, { ...updated, fieldKey: 'other', value: 'Also changed' }],
  });
  expect(highlights.pulses.has(fieldAddressKey(address))).toBe(true);
  expect(highlights.pulses.has(fieldAddressKey({ ...address, fieldKey: 'other' }))).toBe(true);
  expect(cachedRecord(cache, address.objectKey, address.recordId)?.version).toBe(2);
  expect(cache.getQueryData(pageKey)).toMatchObject({
    items: [{ values: { name: 'Changed', other: 'Also changed' } }],
  });
});
it.each(['field.ack', 'resync', 'metadata.changed'])(
  'reconciles %s snapshots without treating initial data as an external edit',
  (type) => {
    const { highlights } = setup();
    cache.setQueryData(['records', address.objectKey, 'table'], { items: [snapshot().record] });
    service.receive({ type, fields: [snapshot(2, 2, 'Current')] });
    expect(highlights.pulses.size).toBe(0);
    expect(cachedRecord(cache, address.objectKey, address.recordId)?.values.name).toBe('Current');
  },
);
it('does not call an acknowledged own save a remote update, but still detects the next other save', async () => {
  const { sent } = setup();
  const participant = service.begin(address);
  service.receive({ type: 'field.ack', requestId: sent[0]!.requestId });
  await participant.ready;
  receive(snapshot());
  const own = snapshot(2, 2, 'Mine');
  service.committed(own.record, ['name']);
  service.saving(own.record, ['name'], false);
  receive(own);
  expect(participant.remote).toBeUndefined();
  const other = { token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 2 };
  receive({ ...own, generation: 3, editors: [other] });
  receive(snapshot(3, 4, 'Theirs'));
  expect(participant.remote).toMatchObject({ value: 'Theirs', label: 'Other editor' });
});
it('does not reuse the previous commit author for a later external save without presence', () => {
  setup();
  const participant = service.begin(address);
  receive(snapshot());
  const other = { token: crypto.randomUUID(), actorId, label: 'Previous editor', ordinal: 2 };
  receive({ ...snapshot(1, 2), editors: [other] });
  receive(snapshot(2, 3, 'First commit'));
  expect(participant.remote?.label).toBe('Previous editor');
  service.dismissRemote(participant);
  receive(snapshot(3, 4, 'External commit'));
  expect(participant.remote).toMatchObject({
    value: 'External commit',
    label: 'Другой пользователь',
  });
});
it('keeps committed data through presence-only events and still releases editors in a delayed old-value frame', () => {
  const { highlights } = setup();
  receive(snapshot(3, 1, 'Newest'));
  const editor = { token: crypto.randomUUID(), actorId, label: 'Editor', ordinal: 1 };
  service.receive({
    type: 'fields.changed',
    fields: [
      { ...address, generation: 2, editors: [editor], exclusive: editor.token, revoked: [] },
    ],
  });
  expect(service.states.get(fieldAddressKey(address))).toMatchObject({
    record: { version: 3 },
    value: 'Newest',
    editors: [editor],
  });
  receive(snapshot(2, 3, 'Obsolete'));
  expect(service.states.get(fieldAddressKey(address))).toMatchObject({
    record: { version: 3 },
    value: 'Newest',
    editors: [],
    exclusive: null,
  });
  expect(highlights.pulses.size).toBe(0);
});
it('rejects a committed snapshot missing its value and never invents a clearing operation', () => {
  setup();
  receive(snapshot());
  const { value: _value, ...incomplete } = snapshot(2, 2, 'Changed');
  service.receive({ type: 'records.changed', fields: [incomplete] });
  expect(service.states.get(fieldAddressKey(address))?.value).toBe('Before');
});
it('does not replace unrelated query arrays when committing another record', () => {
  setup();
  const unrelatedKey = ['records', 'Other', 'table'];
  cache.setQueryData(unrelatedKey, { items: [{ ...snapshot().record, objectKey: 'Other' }] });
  const before = cache.getQueryData(unrelatedKey);
  commitRecord(cache, snapshot(2, 2, 'Changed').record);
  expect(cache.getQueryData(unrelatedKey)).toBe(before);
});
it('applies a same-version virtual commit and cancels an obsolete detail read before replacing its projection', async () => {
  const { highlights } = setup();
  const key = ['records', address.objectKey, 'one', address.recordId];
  const initial = snapshot().record;
  cache.setQueryData(key, initial);
  let valueAtAbort: unknown;
  const read = cache.fetchQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      new Promise<RecordEnvelope>(() => {
        signal.addEventListener('abort', () => {
          valueAtAbort = cache.getQueryData<RecordEnvelope>(key)?.values.name;
        });
      }),
    staleTime: 0,
  });
  void read.catch(() => {});
  service.receive({ type: 'records.changed', fields: [snapshot(1, 1, 'Virtual recomputation')] });
  expect(valueAtAbort).toBe('Before');
  expect(cache.getQueryData<RecordEnvelope>(key)?.values.name).toBe('Virtual recomputation');
  expect(highlights.pulses.get(fieldAddressKey(address))).toBe(1);
  service.receive({ type: 'records.changed', fields: [snapshot(1, 1, 'Virtual recomputation')] });
  expect(highlights.pulses.get(fieldAddressKey(address))).toBe(1);
  receive(snapshot(1, 2, 'Presence must not replace the value'));
  expect(cache.getQueryData<RecordEnvelope>(key)?.values.name).toBe('Virtual recomputation');
  await Promise.resolve();
});
it.each([1, 2])(
  'keeps the committed detail successful and idle after cancelling a read for live version %i',
  async (version) => {
    setup();
    const key = ['records', address.objectKey, 'one', address.recordId];
    const initial = snapshot().record;
    cache.setQueryData(key, initial);
    let release!: (record: RecordEnvelope) => void;
    let signal!: AbortSignal;
    const read = cache.fetchQuery({
      queryKey: key,
      queryFn: (context) => {
        signal = context.signal;
        return new Promise<RecordEnvelope>((resolve) => {
          release = resolve;
        });
      },
      staleTime: 0,
    });
    const settled = read.catch(() => {});
    const committed = snapshot(version, 2, 'Committed live value');
    service.receive({ type: 'records.changed', fields: [committed] });
    expect(signal.aborted).toBe(true);
    expect(cache.getQueryData<RecordEnvelope>(key)?.values.name).toBe('Committed live value');
    await settled;
    expect(cache.getQueryState(key)).toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      error: null,
    });
    // A transport can finish despite abort; it must not overwrite the live commit.
    release(initial);
    await Promise.resolve();
    expect(cache.getQueryData(key)).toEqual(committed.record);
    expect(cache.getQueryState(key)?.error).toBeNull();
    const hydrated = { ...committed.record, values: { ...committed.record.values, other: 'Read' } };
    expect(await cache.fetchQuery({ queryKey: key, queryFn: async () => hydrated })).toEqual(
      hydrated,
    );
    expect(cache.getQueryState(key)?.fetchStatus).toBe('idle');
  },
);
it.each(['page', 'preview'])(
  'uses the existing complete relation Query %s baseline for the first foreign commit after a presence-only watch',
  async (source) => {
    const { highlights, sent } = setup();
    const related = { ...address, fieldKey: 'related' };
    const firstId = crypto.randomUUID();
    const newId = crypto.randomUUID();
    const row = { ...snapshot().record, values: {} };
    cache.setQueryData(['records', address.objectKey, 'page'], { items: [row], total: 1 });
    const descriptor = {
      sourceObject: address.objectKey,
      key: 'related',
      field: 'related',
      kind: 'many_to_one',
      direction: 'forward',
      relatedObjects: ['Target'],
      cardinality: 'one',
    };
    const anchor = { objectKey: address.objectKey, recordId: address.recordId };
    const page = { items: [{ ...row, objectKey: 'Target', id: firstId }], total: 1 };
    cache.setQueryData(
      source === 'page'
        ? ['records', 'relation', { descriptor, anchor }, 0]
        : ['records', 'relation-previews', descriptor, [anchor], 'Target'],
      source === 'page' ? page : { [anchor.recordId]: page },
    );
    const participant = service.begin(related);
    service.receive({ type: 'field.ack', requestId: sent[0]!.requestId });
    await participant.ready;
    const me = { token: participant.token, actorId, label: 'Me', ordinal: 1 };
    const other = { token: crypto.randomUUID(), actorId, label: 'Other editor', ordinal: 2 };
    service.receive({
      type: 'fields.changed',
      fields: [{ ...related, generation: 1, editors: [me, other], exclusive: null, revoked: [] }],
    });
    service.receive({
      type: 'records.changed',
      fields: [
        {
          ...related,
          generation: 2,
          editors: [me],
          exclusive: null,
          revoked: [],
          record: { ...row, version: 2 },
          value: newId,
        },
      ],
    });
    expect(highlights.pulses.get(fieldAddressKey(related))).toBe(1);
    expect(participant.remote).toMatchObject({ value: newId, label: 'Other editor' });
  },
);
it('does not glow unchanged virtual relation values on a sibling scalar commit, even when the source Query version is newer', () => {
  const { highlights } = setup();
  const related = { ...address, fieldKey: 'related' };
  const id = crypto.randomUUID();
  const descriptor = {
    sourceObject: address.objectKey,
    key: 'related',
    field: 'related',
    kind: 'many_to_one',
    direction: 'forward',
    relatedObjects: ['Target'],
    cardinality: 'one',
  };
  cache.setQueryData(['records', address.objectKey, 'page'], { items: [snapshot().record] });
  cache.setQueryData(
    [
      'records',
      'relation',
      { descriptor, anchor: { objectKey: address.objectKey, recordId: address.recordId } },
      0,
    ],
    { items: [{ ...snapshot().record, objectKey: 'Target', id }], total: 1 },
  );
  service.receive({
    type: 'fields.changed',
    fields: [{ ...related, generation: 1, editors: [], exclusive: null, revoked: [] }],
  });
  expect(highlights.pulses.size).toBe(0);
  const sibling = snapshot(2, 2, 'Changed scalar');
  service.receive({
    type: 'records.changed',
    fields: [sibling, { ...sibling, ...related, value: id }],
  });
  expect(highlights.pulses.get(fieldAddressKey(address))).toBe(1);
  expect(highlights.pulses.has(fieldAddressKey(related))).toBe(false);
  commitRecord(cache, snapshot(3, 3, 'Another scalar').record);
  const next = snapshot(3, 3, 'Another scalar');
  service.receive({ type: 'records.changed', fields: [{ ...next, ...related, value: id }] });
  expect(highlights.pulses.has(fieldAddressKey(related))).toBe(false);
});
it.each(['truncated', 'missing target'])(
  'does not invent a complete relation baseline from a %s preview',
  (source) => {
    const { highlights } = setup();
    const related = { ...address, fieldKey: 'related' };
    const descriptor = {
      sourceObject: address.objectKey,
      key: 'related',
      field: 'related',
      kind: 'many_to_many',
      direction: 'forward',
      relatedObjects: source === 'missing target' ? ['Target', 'Other'] : ['Target'],
      cardinality: 'many',
    };
    const row = { ...snapshot().record, values: {} };
    cache.setQueryData(['records', address.objectKey, 'page'], { items: [row] });
    cache.setQueryData(
      [
        'records',
        'relation-previews',
        descriptor,
        [{ objectKey: address.objectKey, recordId: address.recordId }],
        'Target',
      ],
      { [address.recordId]: { items: [], total: source === 'truncated' ? 10 : 0 } },
    );
    service.receive({
      type: 'records.changed',
      fields: [
        {
          ...snapshot(2, 2),
          ...related,
          record: { ...row, version: 2 },
          value: [crypto.randomUUID()],
        },
      ],
    });
    expect(highlights.pulses.has(fieldAddressKey(related))).toBe(false);
  },
);

it.each([1, 10, 50])('validates and commits one envelope for %i watched fields', (count) => {
  const { highlights } = setup();
  const before = snapshot().record;
  before.values = Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, 'Before']));
  cache.setQueryData(['records', address.objectKey, 'one', address.recordId], before);
  const row = {
    ...before,
    version: 2,
    values: {
      ...Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, 'After'])),
      body: 'x'.repeat(65536),
    },
  };
  const { record: _record, ...presence } = snapshot();
  const fields = Array.from({ length: count }, (_, i) => ({
    ...presence,
    fieldKey: `f${i}`,
    value: 'After',
    recordIndex: 0,
  }));
  const parse = vi.spyOn(recordSchema, 'safeParse');
  const cancel = vi.spyOn(cache, 'cancelQueries');
  service.receive({ type: 'records.changed', fieldRecords: [row], fields });
  // One wire validation plus existing cache validation; no validation per field.
  expect(parse).toHaveBeenCalledTimes(3);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(highlights.pulses.size).toBe(count);
  expect(cache.getQueryData(['records', address.objectKey, 'one', address.recordId])).toEqual(row);
  parse.mockRestore();
});

it.each(['missing', 'wrong identity'])('rejects a %s record reference', (kind) => {
  setup();
  const { record, ...presence } = snapshot(2);
  const row = kind === 'missing' ? undefined : { ...record, objectKey: 'Other' };
  service.receive({
    type: 'records.changed',
    fieldRecords: row ? [row] : [],
    fields: [{ ...presence, recordIndex: 0 }],
  });
  expect(service.states.size).toBe(0);
  expect(
    cache.getQueryData(['records', address.objectKey, 'one', address.recordId]),
  ).toBeUndefined();
});
