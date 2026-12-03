// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import FullCalendar from '@fullcalendar/vue3';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordCalendar from '@core/presentation/calendar/RecordCalendar.vue';
import { globalCalendarPreferencesSchema } from '@core/presentation/calendar/global-calendar-preferences';
import { presentationsPort } from '@core/runtime/ports';
import type { CalendarSpec } from '@core/metadata/contracts';
import type { CalendarSource } from '@core/presentation/calendar/calendar-source';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    locale: ref('en-US'),
    timeZone: ref('UTC'),
    t: (key: string) => key,
    entity: (key: string) => key,
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

it('merges authorized interval feeds with distinct object identities, colors, filters and field mappings', async () => {
  const spec: CalendarSpec = {
    enabled: true,
    defaultView: 'month',
    startField: 'start',
    endField: 'end',
  };
  const first = object([field('name'), field('start', 'datetime'), field('end', 'datetime')]);
  first.key = 'First';
  first.ui.color = '#0066cc';
  first.actions['update'] = true;
  const second = structuredClone(first);
  second.key = 'Second';
  second.ui.color = '#008800';
  second.actions['update'] = false;
  const sources: CalendarSource[] = [
    { metadata: first, spec, filters: [{ field: 'name', op: 'eq', value: 'One' }] },
    { metadata: second, spec, mapping: spec, filters: [] },
  ];
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const id = crypto.randomUUID();
  const start = new Date().toISOString().slice(0, 10);
  const load = vi.fn().mockImplementation((key: string) =>
    Promise.resolve({
      events: [
        {
          recordId: id,
          recordVersion: 1,
          title: key,
          start: `${start}T09:00:00Z`,
          endExclusive: `${start}T10:00:00Z`,
          allDay: false,
        },
      ],
    }),
  );
  const view = mount(RecordCalendar, {
    props: { metadata: first, spec, filters: [], sources, colorByObject: true },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [presentationsPort as symbol]: { calendar: load } },
    },
  });
  await flushPromises();
  expect(load).toHaveBeenCalledTimes(2);
  expect(load.mock.calls.find((call) => call[0] === 'First')?.[2]).toEqual(sources[0]?.filters);
  expect(load.mock.calls.find((call) => call[0] === 'Second')?.[6]).toEqual(spec);
  const events = view.getComponent(FullCalendar).props('options')?.events;
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: `First:start:${id}`, color: '#0066cc', editable: true }),
      expect.objectContaining({ id: `Second:start:${id}`, color: '#008800', editable: false }),
    ]),
  );
  const click = view.getComponent(FullCalendar).props('options')?.eventClick;
  if (typeof click !== 'function') throw new Error('Calendar event click is missing');
  const calendarApi = view.getComponent(FullCalendar).vm.getApi();
  const event = calendarApi.getEventById(`Second:start:${id}`);
  if (!event) throw new Error('Second calendar event is missing');
  click({
    event,
    el: document.createElement('div'),
    jsEvent: new MouseEvent('click'),
    view: calendarApi.view,
  });
  expect(view.emitted('openObject')).toEqual([['Second', id]]);
  view.unmount();
  cache.clear();
});

it('keeps private calendar settings bounded and supports disabled object calendars', () => {
  const result = globalCalendarPreferencesSchema.parse({
    objects: [
      {
        objectKey: 'Task',
        mapping: {
          enabled: true,
          startField: 'startsAt',
          durationField: 'duration',
          defaultView: 'week',
        },
      },
    ],
  });
  expect(result.colorByObject).toBe(true);
  expect(result.objects[0]?.mapping?.enabled).toBe(true);
  expect(
    globalCalendarPreferencesSchema.safeParse({
      objects: [{ objectKey: 'Task', mapping: { enabled: false } }],
    }).success,
  ).toBe(false);
});

it('enables global calendar creation and active sizing by default while honoring explicit opt-outs', async () => {
  const spec: CalendarSpec = {
    enabled: true,
    defaultView: 'month',
    startField: 'start',
    endField: 'end',
  };
  const metadata = object([field('name'), field('start', 'date'), field('end', 'date')]);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = mount(RecordCalendar, {
    props: { metadata, spec, filters: [], sources: [{ metadata, spec, filters: [] }] },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [presentationsPort as symbol]: { calendar: vi.fn().mockResolvedValue({ events: [] }) },
      },
    },
  });
  await flushPromises();
  expect(view.props('active')).toBe(true);
  expect(view.props('allowCreate')).toBe(true);
  const calendar = view.getComponent(FullCalendar);
  expect(calendar.props('options')?.selectable).toBe(true);
  const info = {
    date: new Date('2026-10-15T00:00:00Z'),
    dateStr: '2026-10-15',
    allDay: true,
    dayEl: document.createElement('td'),
    jsEvent: new MouseEvent('click'),
    view: calendar.vm.getApi().view,
  };
  const click = calendar.props('options')?.dateClick;
  if (typeof click !== 'function') throw new Error('Calendar day click is missing');
  click(info);
  expect(view.emitted('createSelection')).toEqual([['2026-10-15', undefined, true]]);
  await view.setProps({ allowCreate: false, active: false });
  expect(view.props('active')).toBe(false);
  expect(calendar.props('options')?.selectable).toBe(false);
  const disabledClick = calendar.props('options')?.dateClick;
  if (typeof disabledClick !== 'function') throw new Error('Calendar day click is missing');
  disabledClick(info);
  expect(view.emitted('createSelection')).toHaveLength(1);
  view.unmount();
  cache.clear();
});
