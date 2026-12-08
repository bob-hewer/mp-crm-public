// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import FullCalendar from '@fullcalendar/vue3';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordCalendar from '@core/presentation/calendar/RecordCalendar.vue';
import { presentationsPort, recordsPort } from '@core/runtime/ports';
import { createMemoryHistory, createRouter } from 'vue-router';
import { field, object } from './fixtures';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    locale: ref('en-US'),
    timeZone: ref('UTC'),
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

it('renders canonical audit author card fields from the calendar projection', async () => {
  const authorId = crypto.randomUUID();
  const recordId = crypto.randomUUID();
  const metadata = object([
    field('name'),
    field('start', 'date'),
    field('end', 'date'),
    field('createdBy', 'short_text', {
      storage: 'envelope',
      config: { referenceTarget: 'User' },
      writable: false,
      uiEditable: false,
      api: { read: true, write: false },
    }),
  ]);
  const spec = {
    enabled: true as const,
    startField: 'start',
    endField: 'end',
    defaultView: 'month' as const,
  };
  metadata.ui.recordViews.calendar = spec;
  const authors = vi.fn().mockResolvedValue({
    createdBy: { id: authorId, label: 'Calendar Author', readable: false },
    updatedBy: null,
  });
  const calendar = vi.fn().mockResolvedValue({
    events: [
      {
        recordId,
        title: 'Event',
        start: new Date().toISOString().slice(0, 10),
        endExclusive: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
        allDay: true,
        recordVersion: 1,
        values: { createdBy: authorId },
      },
    ],
  });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div/>' } }],
  });
  const view = mount(RecordCalendar, {
    props: { metadata, spec, filters: [], active: true, cardFields: ['createdBy'] },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [presentationsPort as symbol]: { calendar },
        [recordsPort as symbol]: { authors },
      },
    },
  });
  try {
    const author = () => view.get<HTMLInputElement>('input[aria-label="Calendar Author"]');
    await vi.waitFor(() => expect(author().element.value).toBe('Calendar Author'));
    expect(author().element.disabled).toBe(true);
    expect(authors).toHaveBeenCalledWith('WorkItem', recordId, expect.any(AbortSignal));
    expect(view.text()).not.toContain(authorId);
    expect(view.findAll('input').map(({ element }) => element.value)).not.toContain(authorId);
  } finally {
    view.unmount();
    cache.clear();
  }
});

it('keeps a visited non-default calendar interval live while hidden and activates without another read', async () => {
  const metadata = object([field('name'), field('start', 'date'), field('end', 'date')]);
  const spec = {
    enabled: true as const,
    startField: 'start',
    endField: 'end',
    defaultView: 'month' as const,
  };
  metadata.ui.recordViews.calendar = spec;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureLiveQueries(cache);
  const load = vi.fn().mockResolvedValue({ events: [] });
  const view = mount(RecordCalendar, {
    props: { metadata, spec, filters: [], active: true },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [presentationsPort as symbol]: { calendar: load } },
    },
  });
  await flushPromises();
  expect(load).toHaveBeenCalledOnce();
  view.getComponent(FullCalendar).vm.getApi().next();
  await flushPromises();
  expect(load).toHaveBeenCalledTimes(2);
  const navigated = load.mock.calls[1]?.[1];
  await view.setProps({ active: false });
  await invalidateRecords(cache, { WorkItem: [crypto.randomUUID()] });
  await flushPromises();
  expect(load).toHaveBeenCalledTimes(3);
  expect(load.mock.calls[2]?.[1]).toEqual(navigated);
  await view.setProps({ active: true });
  await flushPromises();
  expect(load).toHaveBeenCalledTimes(3);
  view.unmount();
  cache.clear();
});
it('preserves the library event ordering default unless a related layout supplies a sort', async () => {
  const metadata = object([
    field('name', 'short_text'),
    field('birthday', 'date'),
    field('endDate', 'date'),
  ]);
  const spec = {
    enabled: true as const,
    startField: 'birthday',
    endField: 'endDate',
    defaultView: 'month' as const,
  };
  metadata.ui.recordViews.calendar = spec;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const start = new Date().toISOString().slice(0, 10);
  const load = vi.fn().mockResolvedValue({
    events: ['Alpha', 'Beta'].map((title, index) => ({
      recordId: `event-${index}`,
      title,
      start,
      endExclusive: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      allDay: true,
      recordVersion: 1,
      values: {},
    })),
  });
  const view = mount(RecordCalendar, {
    props: { metadata, spec, filters: [], active: true },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [presentationsPort as symbol]: { calendar: load } },
    },
  });
  const calendar = view.getComponent(FullCalendar);
  // An explicit undefined overrides FullCalendar's comparator list and crashes
  // when multiple events are compared. Omission preserves its default ordering.
  expect(calendar.props('options')).not.toHaveProperty('eventOrder');
  await vi.waitFor(() => expect(view.text()).toContain('Beta'));
  const events = calendar.props('options')?.events;
  await view.setProps({ allDayHeight: 88 });
  expect(calendar.props('options')?.events).toBe(events);
  window.dispatchEvent(new Event('resize'));
  await flushPromises();
  expect(calendar.props('options')?.events).toBe(events);
  expect(
    calendar.vm
      .getApi()
      .getEvents()
      .map((event) => event.title)
      .sort(),
  ).toEqual(['Alpha', 'Beta']);
  await view.setProps({ sort: { field: 'name', direction: 'desc' } });
  expect(calendar.props('options')?.eventOrder).toBe('layoutSort');
  expect(calendar.props('options')?.eventOrderStrict).toBe(true);
  await view.setProps({ sort: { field: 'name', direction: 'asc' } });
  expect(calendar.props('options')?.eventOrder).toBe('layoutSort');
  await view.setProps({ sort: undefined });
  expect(calendar.props('options')).not.toHaveProperty('eventOrder');
  view.unmount();
  cache.clear();
});

it('publishes a rescheduled record into the open card before refresh completes', async () => {
  const metadata = object([field('name'), field('start', 'datetime'), field('end', 'datetime')]);
  const spec = {
    enabled: true as const,
    startField: 'start',
    endField: 'end',
    defaultView: 'month' as const,
  };
  metadata.ui.recordViews.calendar = spec;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const before = {
    objectKey: metadata.key,
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'Event', start: '2026-10-05T07:00:00Z', end: '2026-10-05T08:00:00Z' },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  const saved = {
    ...before,
    version: 2,
    values: { ...before.values, start: '2026-10-05T09:00:00Z', end: '2026-10-05T10:00:00Z' },
  };
  const key = ['records', metadata.key, 'one', before.id];
  cache.setQueryData(key, before);
  const reschedule = vi.fn().mockResolvedValue(saved);
  const view = mount(RecordCalendar, {
    props: { metadata, spec, filters: [], active: true },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [presentationsPort as symbol]: {
          calendar: vi.fn().mockResolvedValue({ events: [] }),
          reschedule,
        },
      },
    },
  });
  const change = view.getComponent(FullCalendar).props('options')!.eventDrop!;
  const revert = vi.fn();
  await (change as unknown as (info: unknown) => Promise<void>)({
    event: {
      id: before.id,
      startStr: saved.values.start,
      endStr: saved.values.end,
      allDay: false,
      extendedProps: { recordVersion: 1 },
      setDates: vi.fn(),
      setExtendedProp: vi.fn(),
    },
    revert,
  });
  expect(reschedule).toHaveBeenCalledOnce();
  expect(revert).not.toHaveBeenCalled();
  expect(cache.getQueryData(key)).toEqual(saved);
  view.unmount();
  cache.clear();
});
it('allows concurrent calendar drags and serializes repeated moves using the latest record version', async () => {
  const metadata = object([field('name'), field('start', 'datetime'), field('end', 'datetime')]);
  const spec = {
    enabled: true as const,
    startField: 'start',
    endField: 'end',
    defaultView: 'week' as const,
  };
  metadata.ui.recordViews.calendar = spec;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const makeRecord = (id: string, version: number) => ({
    objectKey: metadata.key,
    id,
    version,
    values: { name: id },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  });
  const commands: { id: string; version: number; success: () => void; fail: () => void }[] = [];
  const reschedule = vi.fn(
    (_object: string, id: string, version: number) =>
      new Promise((resolve, reject) =>
        commands.push({
          id,
          version,
          success: () => resolve(makeRecord(id, version + 1)),
          fail: () => reject(new Error('Version conflict')),
        }),
      ),
  );
  const view = mount(RecordCalendar, {
    props: { metadata, spec, filters: [] },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [presentationsPort as symbol]: {
          calendar: vi.fn().mockResolvedValue({ events: [] }),
          reschedule,
        },
      },
    },
  });
  const change = view.getComponent(FullCalendar).props('options')!.eventDrop as unknown as (
    info: unknown,
  ) => Promise<void>;
  const move = (id: string, day: string) => {
    const revert = vi.fn();
    const saving = change({
      event: {
        id,
        startStr: day + 'T10:00:00Z',
        endStr: day + 'T11:00:00Z',
        allDay: false,
        extendedProps: { recordVersion: 1 },
      },
      revert,
    });
    return { saving, revert };
  };
  const a = crypto.randomUUID(),
    b = crypto.randomUUID();
  const first = move(a, '2026-11-02'),
    second = move(b, '2026-11-03'),
    third = move(a, '2026-11-04');
  await flushPromises();
  expect(commands.map((c) => c.id)).toEqual([a, b]);
  commands[1]!.fail();
  await second.saving;
  expect(second.revert).toHaveBeenCalledOnce();
  expect(first.revert).not.toHaveBeenCalled();
  commands[0]!.success();
  await first.saving;
  await flushPromises();
  expect(commands[2]).toMatchObject({ id: a, version: 2 });
  const fourth = move(a, '2026-11-05');
  commands[2]!.fail();
  await third.saving;
  await flushPromises();
  expect(third.revert).not.toHaveBeenCalled();
  expect(commands[3]).toMatchObject({ id: a, version: 2 });
  commands[3]!.success();
  await fourth.saving;
  expect(fourth.revert).not.toHaveBeenCalled();
  view.unmount();
  cache.clear();
});
