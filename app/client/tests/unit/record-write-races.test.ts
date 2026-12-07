// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { defineComponent, h, onBeforeUnmount, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { Time } from '@internationalized/date';
import { QueryClient, QueryObserver, VueQueryPlugin } from '@tanstack/vue-query';
import { useRecordActions } from '@core/records/use-record-actions';
import CalendarScheduleFields from '@core/presentation/calendar/CalendarScheduleFields.vue';
import { fieldEditingPort } from '@core/fields/field-editing';
import { recordsPort } from '@core/runtime/ports';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from './fixtures';
import { ApiError } from '@core/http/errors';

const notices = vi.hoisted(() => ({ error: vi.fn() }));

vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn() }) }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('UTC'), locale: ref('ru') }),
}));
const row = (id: string, version = 1): RecordEnvelope => ({
  objectKey: 'Test',
  id,
  version,
  values: { name: id },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
});

it.each([
  new ApiError(422, 'VALIDATION_FAILED', 'Invalid email'),
  new ApiError(0, 'NETWORK_ERROR', 'Connection interrupted'),
])(
  'returns a failed queued write to the inline field owner without publishing a notification: $code',
  async (failure) => {
    notices.error.mockClear();
    const cache = new QueryClient();
    const initial = row('inline');
    const key = ['records', initial.objectKey, 'one', initial.id];
    cache.setQueryData(key, initial);
    let actions!: ReturnType<typeof useRecordActions>;
    const wrapper = mount(
      defineComponent({
        setup() {
          actions = useRecordActions();
          return () => h('div');
        },
      }),
      {
        global: {
          plugins: [[VueQueryPlugin, { queryClient: cache }]],
          provide: {
            [recordsPort as symbol]: {
              update: async () => {
                throw failure;
              },
            },
          },
        },
      },
    );
    try {
      await expect(
        actions.updateQueued(
          () => initial,
          { name: 'Draft' },
          'model',
          () => true,
          undefined,
          { errorMode: 'throw' },
        ),
      ).rejects.toBe(failure);
      expect(notices.error).not.toHaveBeenCalled();
      expect(cache.getQueryData(key)).toEqual(initial);
      expect(actions.undoChanges.size).toBe(0);
    } finally {
      wrapper.unmount();
      cache.clear();
    }
  },
);

it('a failed save cannot erase another save or a newer live snapshot, and one record has one writer', async () => {
  const cache = new QueryClient();
  const a = row('a'),
    b = row('b');
  cache.setQueryData(['records', 'Test', 'page'], { items: [a, b], total: 2 });
  let reject!: (reason: Error) => void;
  let resolve!: (result: RecordEnvelope) => void;
  const update = vi.fn((_: string, id: string) =>
    id === 'a'
      ? new Promise<RecordEnvelope>((_, fail) => {
          reject = fail;
        })
      : new Promise<RecordEnvelope>((done) => {
          resolve = done;
        }),
  );
  const actions: ReturnType<typeof useRecordActions>[] = [];
  const child = defineComponent({
    setup() {
      actions.push(useRecordActions());
      return () => h('div');
    },
  });
  const wrapper = mount(
    defineComponent({ render: () => h('div', [h(child), h(child), h(child)]) }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: { update } },
      },
    },
  );
  const first = actions[0]!.update(a, { name: 'Draft A' }, 'model');
  const second = actions[1]!.update(b, { name: 'Draft B' }, 'model');
  expect(await actions[2]!.update(a, { name: 'Competing A' }, 'model')).toBeUndefined();
  expect(update).toHaveBeenCalledTimes(2);
  const live = { ...row('b', 3), values: { name: 'Newer B' } };
  cache.setQueryData(['records', 'Test', 'page'], { items: [a, live], total: 2 });
  resolve({ ...b, version: 2, values: { name: 'Draft B' } });
  await second;
  reject(new Error('Conflict'));
  expect(await first).toBeUndefined();
  expect(cache.getQueryData(['records', 'Test', 'page'])).toEqual({ items: [a, live], total: 2 });
  wrapper.unmount();
  cache.clear();
});

it('clears a single relation without leaving the committed detail cancelled or restoring a late old response', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const initial = {
    ...row(crypto.randomUUID()),
    values: { name: 'Order', responsible: crypto.randomUUID() },
  };
  const committed = { ...initial, version: 2, values: { ...initial.values, responsible: null } };
  const key = ['records', initial.objectKey, 'one', initial.id];
  cache.setQueryData(key, initial);
  let release!: (record: RecordEnvelope) => void;
  let signal!: AbortSignal;
  const pendingRead = cache.fetchQuery({
    queryKey: key,
    queryFn: (context) => {
      signal = context.signal;
      return new Promise<RecordEnvelope>((resolve) => {
        release = resolve;
      });
    },
    staleTime: 0,
  });
  const readSettled = pendingRead.catch(() => undefined);
  const observedErrors: unknown[] = [];
  const observer = new QueryObserver(cache, {
    queryKey: key,
    queryFn: async () => committed,
    staleTime: Infinity,
  });
  const stop = observer.subscribe((result) => {
    if (result.error) observedErrors.push(result.error);
  });
  const update = vi.fn(async () => committed);
  let actions!: ReturnType<typeof useRecordActions>;
  const wrapper = mount(
    defineComponent({
      setup() {
        actions = useRecordActions();
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: { update } },
      },
    },
  );
  try {
    expect(await actions.update(initial, { responsible: null }, 'model', false)).toEqual(committed);
    await readSettled;
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]).toEqual([
      initial.objectKey,
      initial.id,
      initial.version,
      'model',
      { responsible: null },
      'UTC',
      'ru',
    ]);
    expect(signal.aborted).toBe(true);
    expect(observedErrors).toEqual([]);
    expect(cache.getQueryData(key)).toEqual(committed);
    expect(cache.getQueryState(key)).toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      error: null,
    });
    release(initial);
    await Promise.resolve();
    expect(cache.getQueryData(key)).toEqual(committed);
    const fresh = await cache.fetchQuery({ queryKey: key, queryFn: async () => committed });
    expect(fresh.values.responsible).toBeNull();
  } finally {
    stop();
    wrapper.unmount();
    cache.clear();
  }
});

it('specialized commands share queued versions and ten-second undo without using the generic mutation endpoint', async () => {
  vi.useFakeTimers();
  const cache = new QueryClient();
  let current = { ...row('user'), objectKey: 'User', values: { name: 'Before', other: 'old' } };
  const generic = vi.fn();
  const write = vi.fn(async (record: RecordEnvelope, values: Record<string, unknown>) => ({
    ...record,
    version: record.version + 1,
    values: { ...record.values, ...values },
  }));
  let actions!: ReturnType<typeof useRecordActions>;
  const wrapper = mount(
    defineComponent({
      setup() {
        actions = useRecordActions({
          objectKey: 'User',
          update: write,
          committed: (record) => {
            current = record as typeof current;
          },
        });
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: { update: generic } },
      },
    },
  );
  await Promise.all([
    actions.updateQueued(
      () => current,
      { name: 'After' },
      'model',
      (record) => record.values.name === 'Before',
    ),
    actions.updateQueued(
      () => current,
      { other: 'new' },
      'model',
      (record) => record.values.other === 'old',
    ),
  ]);
  expect(write.mock.calls.map(([record]) => record.version)).toEqual([1, 2]);
  expect(generic).not.toHaveBeenCalled();
  expect(actions.undoChanges.has('User:user')).toBe(true);
  await actions.undo(current);
  expect(current.values).toEqual({ name: 'After', other: 'old' });
  expect(write.mock.calls[2]![0].version).toBe(3);
  await actions.update(current, { name: 'Again' }, 'model');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(actions.undoChanges.has('User:user')).toBe(false);
  wrapper.unmount();
  cache.clear();
  vi.useRealTimers();
});

it('undo uses a loaded relation baseline and refuses stale relations omitted from read envelopes', async () => {
  const cache = new QueryClient();
  let current = row('relation');
  const update = vi.fn(async () => ({ ...current, version: current.version + 1 }));
  let actions!: ReturnType<typeof useRecordActions>;
  const wrapper = mount(
    defineComponent({
      setup() {
        actions = useRecordActions();
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: { update } },
      },
    },
  );
  current = (await actions.updateQueued(
    () => current,
    { links: ['new'] },
    'model',
    () => true,
    { links: ['old'] },
  ))!;
  expect(actions.undoChanges.has('Test:relation')).toBe(true);
  await actions.undo(current);
  expect(update.mock.calls[1]).toEqual([
    'Test',
    'relation',
    2,
    'model',
    { links: ['old'] },
    'UTC',
    'ru',
  ]);
  current = { ...current, version: 3 };
  await actions.updateQueued(
    () => current,
    { links: ['new'] },
    'model',
    () => true,
    { links: ['old'] },
  );
  cache.setQueryData(['records', 'Test', 'one', 'relation'], { ...current, version: 5 });
  const calls = update.mock.calls.length;
  await actions.undo(current);
  expect(update).toHaveBeenCalledTimes(calls);
  wrapper.unmount();
  cache.clear();
});

it('undo inverts explicit relation deltas and leaves unseen links untouched', async () => {
  const cache = new QueryClient();
  const original = '00000000-0000-4000-8000-000000000001';
  const selected = '00000000-0000-4000-8000-000000000002';
  const metadata = { ...object([field('links', 'relation_many')]), key: 'Test' };
  metadata.relations = [
    {
      sourceObject: 'Test',
      key: 'links',
      field: 'links',
      kind: 'many_to_many',
      direction: 'forward',
      cardinality: 'many',
      relatedObjects: ['Target'],
    },
  ];
  cache.setQueryData(['metadata', 'object', 'Test'], metadata);
  let current = row('relation');
  const update = vi.fn(async () => ({ ...current, version: current.version + 1 }));
  let actions!: ReturnType<typeof useRecordActions>;
  const wrapper = mount(
    defineComponent({
      setup() {
        actions = useRecordActions();
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: { update } },
      },
    },
  );
  current = (await actions.updateQueued(
    () => current,
    { links: { add: [selected], remove: [original] } },
    'model',
    () => true,
    { links: [original] },
  ))!;
  expect(actions.undoChanges.get('Test:relation')?.after.links).toEqual([selected]);
  await actions.undo(current);
  expect(update.mock.calls[1]).toEqual([
    'Test',
    'relation',
    2,
    'model',
    { links: { add: [original], remove: [selected] } },
    'UTC',
    'ru',
  ]);
  wrapper.unmount();
  cache.clear();
});

function scheduleWriteRace() {
  const cache = new QueryClient();
  const metadata = object([field(), field('startAt', 'datetime'), field('endAt', 'datetime')]);
  const spec = {
    enabled: true,
    defaultView: 'week',
    startField: 'startAt',
    endField: 'endAt',
  } as const;
  const initial: RecordEnvelope = {
    ...row('scheduled'),
    objectKey: metadata.key,
    values: { name: 'Before', startAt: '2026-03-20T09:00:00Z', endAt: '2026-03-20T10:00:00Z' },
  };
  let release!: (saved: RecordEnvelope) => void;
  const first = new Promise<RecordEnvelope>((resolve) => (release = resolve));
  const update = vi
    .fn(async (_object, _id, _version, _revision, values: Record<string, unknown>) => ({
      ...initial,
      version: 3,
      values: { ...initial.values, ...values },
    }))
    .mockImplementationOnce(() => first);
  let actions!: ReturnType<typeof useRecordActions>;
  const wrapper = mount(
    defineComponent({
      setup() {
        actions = useRecordActions();
        return () =>
          h(CalendarScheduleFields, { metadata, spec, record: initial, disabled: false });
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [recordsPort as symbol]: { update },
          [fieldEditingPort as symbol]: {
            prepare: async () => true,
            saving: vi.fn(),
            committed: vi.fn(),
          },
        },
        stubs: {
          DateEditor: defineComponent({
            name: 'DateEditor',
            emits: ['incomplete'],
            setup(_, { emit }) {
              onBeforeUnmount(() => emit('incomplete', false));
              return () => h('div');
            },
          }),
          UInputTime: true,
          UPopover: true,
        },
      },
    },
  );
  return {
    cache,
    wrapper,
    update,
    release,
    initial,
    actions,
    endTime: wrapper.findAllComponents({ name: 'UInputTime' })[1]!,
    startDate: wrapper.getComponent({ name: 'DateEditor' }),
  };
}

it('waits for a complete date before sending a coordinated queued schedule write', async () => {
  const { cache, wrapper, update, release, initial, actions, startDate, endTime } =
    scheduleWriteRace();
  try {
    const saving = actions.update(initial, { name: 'First write' }, 'model');
    await flushPromises();
    expect(update).toHaveBeenCalledTimes(1);
    endTime.vm.$emit('update:modelValue', new Time(11));
    await flushPromises();
    startDate.vm.$emit('incomplete', true);
    await flushPromises();
    release({ ...initial, version: 2, values: { ...initial.values, name: 'First write' } });
    await saving;
    await flushPromises();
    expect(update).toHaveBeenCalledTimes(1);

    startDate.vm.$emit('incomplete', false);
    await flushPromises();
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1]![2]).toBe(2);
    expect(update.mock.calls[1]![4]).toEqual({
      startAt: '2026-03-20T09:00:00Z',
      endAt: '2026-03-20T11:00:00Z',
    });
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});

it.each([true, false])(
  'closes the schedule while a request is in flight (date incomplete: %s)',
  async (incomplete) => {
    const { cache, wrapper, update, release, initial, startDate, endTime } = scheduleWriteRace();
    try {
      endTime.vm.$emit('update:modelValue', new Time(11));
      await flushPromises();
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0]![4]).toEqual({
        startAt: '2026-03-20T09:00:00Z',
        endAt: '2026-03-20T11:00:00Z',
      });
      if (incomplete) startDate.vm.$emit('incomplete', true);
      endTime.vm.$emit('update:modelValue', new Time(12));
      await flushPromises();
      wrapper.unmount();
      release({
        ...initial,
        version: 2,
        values: { ...initial.values, endAt: '2026-03-20T11:00:00Z' },
      });
      await flushPromises();
      expect(update).toHaveBeenCalledTimes(incomplete ? 1 : 2);
      if (!incomplete) {
        expect(update.mock.calls[1]![4]).toEqual({
          startAt: '2026-03-20T09:00:00Z',
          endAt: '2026-03-20T12:00:00Z',
        });
      }
    } finally {
      cache.clear();
    }
  },
);
