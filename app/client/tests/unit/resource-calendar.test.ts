// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import FullCalendar from '@fullcalendar/vue3';
import classic from '@fullcalendar/vue3/themes/classic';
import { resourceCalendarPremium } from '@core/resources/resource-calendar-premium';
import ResourceCalendar from '@core/resources/ResourceCalendar.vue';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import CalendarToolbar from '@core/presentation/calendar/CalendarToolbar.vue';
vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({ data: ref({ key: 'Task', relations: [] }) }),
}));
vi.mock('@core/presentation/calendar/use-task-calendar-colors', () => ({
  useTaskCalendarColors: () => ref(new Map([['task', '#aabbcc']])),
}));

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ locale: ref('ru'), timeZone: ref('UTC'), t: (key: string) => key }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

it('uses the styled timed grid and shared day/week navigation for a resource', async () => {
  const queryClient = new QueryClient();
  const load = vi.fn().mockResolvedValue({ slots: [] });
  const save = vi.fn().mockResolvedValue({ allocations: [{ targetId: 'studio' }] });
  const taskReservations = vi.fn().mockResolvedValue({
    reservations: [
      { id: 'managed', title: 'Recording', canEdit: true, allocations: [{ targetId: 'studio' }] },
    ],
  });
  const wrapper = mount(ResourceCalendar, {
    props: {
      targetId: 'studio',
      catalog: {
        modelRevisions: {},
        sections: [],
        targets: [
          {
            id: 'studio',
            sectionId: 'rooms',
            name: 'Студия',
            objectKey: 'PlanningResource',
            kind: 'place',
            showInCalendar: true,
            capacity: 1,
            version: 1,
            timeZone: 'UTC',
            canReserve: false,
            canManage: false,
          },
        ],
      },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient }]],
      provide: { [resourcePlanningPort as symbol]: { calendar: load, save, taskReservations } },
      stubs: { USelect: true, UButton: true },
    },
  });
  try {
    await flushPromises();
    expect(wrapper.find('.crm-calendar-surface .calendar-hour-lane').exists()).toBe(true);
    const api = wrapper.getComponent(FullCalendar).vm.getApi();
    expect(api.getOption('allDaySlot')).toBe(false);
    const toolbar = wrapper.getComponent(CalendarToolbar);
    expect(toolbar.props('availableViews')).toEqual(['week', 'day']);
    expect(api.view.type).toBe('timeGridWeek');
    toolbar.vm.$emit('view', 'day');
    await flushPromises();
    expect(api.view.type).toBe('timeGridDay');
    const start = api.view.activeStart.getTime();
    toolbar.vm.$emit('navigate', 'next');
    await flushPromises();
    expect(api.view.activeStart.getTime()).toBeGreaterThan(start);
    expect(load.mock.lastCall?.[0]).toBe(api.view.activeStart.toISOString());
    await wrapper.setProps({
      task: { id: 'task', name: 'Recording', version: 3 },
      catalog: {
        ...wrapper.props('catalog'),
        targets: wrapper.props('catalog').targets.map((t) => ({ ...t, canReserve: true })),
      },
    });
    const select = wrapper.getComponent(FullCalendar).props('options')!.select as (
      range: unknown,
    ) => void;
    const studioPlacement = ['planning', 'task-placement', {}, ['studio', 'mic']];
    const otherPlacement = ['planning', 'task-placement', {}, ['other']];
    queryClient.setQueryData(studioPlacement, { free: [] });
    queryClient.setQueryData(otherPlacement, { free: [] });
    select({ start: new Date('2026-11-26T10:00:00Z'), end: new Date('2026-11-26T11:00:00Z') });
    await flushPromises();
    expect(save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        taskId: 'task',
        expectedVersions: { studio: 1, task: 3 },
        allocations: [
          {
            targetId: 'studio',
            quantity: 1,
            startAt: '2026-11-26T10:00:00.000Z',
            endAt: '2026-11-26T11:00:00.000Z',
          },
        ],
      }),
    );
    expect(wrapper.emitted('saved')).toHaveLength(1);
    expect(queryClient.getQueryState(studioPlacement)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherPlacement)?.isInvalidated).toBe(false);
    await wrapper.setProps({ boardResource: true });
    await flushPromises();
    expect(taskReservations).toHaveBeenCalledWith('task', expect.any(AbortSignal));
    expect(wrapper.getComponent(FullCalendar).props('options')!.selectable).toBe(false);
    select({ start: new Date('2027-01-10T10:00:00Z'), end: new Date('2027-01-10T11:00:00Z') });
    expect(save).toHaveBeenCalledTimes(1);
  } finally {
    wrapper.unmount();
    queryClient.clear();
  }
});
it('filters task-linked slots and queues booking gestures with independent rollback', async () => {
  const queryClient = new QueryClient();
  const startAt = '2026-11-26T10:00:00.000Z',
    endAt = '2026-11-26T11:00:00.000Z';
  const visible = (id: string, taskId?: string) => ({
    busy: false,
    id,
    bookingId: id,
    taskId,
    title: id,
    startAt,
    endAt,
    version: 1,
    targetId: 'room',
    quantity: 1,
    canEdit: true,
  });
  const rows = [visible('one', 'task'), visible('two')];
  const reservations = rows.map((r) => ({
    id: r.id,
    title: r.title,
    standalone: false,
    taskId: r.taskId,
    startAt,
    endAt,
    canEdit: true,
    allocations: [{ ...r }],
    expectedVersions: { [r.id]: 1 },
    modelRevisions: {},
  }));
  const commands: { id: string; version: number; fail: () => void; success: () => void }[] = [];
  const api = {
    calendar: vi.fn(async () => ({
      slots: [...rows, { busy: true, targetId: 'room', quantity: 1, startAt, endAt }],
    })),
    reservation: vi.fn(async (id: string) => reservations.find((r) => r.id === id)),
    save: vi.fn(
      (data: (typeof reservations)[number], id: string) =>
        new Promise((resolve, reject) =>
          commands.push({
            id,
            version: data.expectedVersions[id]!,
            fail: () => reject(new Error('Busy')),
            success: () => {
              const version = data.expectedVersions[id]! + 1;
              Object.assign(
                rows.find((r) => r.id === id)!,
                { startAt: data.startAt, endAt: data.endAt, version },
              );
              resolve({ ...data, id, canEdit: true, expectedVersions: { [id]: version } });
            },
          }),
        ),
    ),
  };
  const wrapper = mount(ResourceCalendar, {
    props: {
      catalog: {
        sections: [],
        modelRevisions: {},
        targets: [
          {
            id: 'room',
            sectionId: 'rooms',
            name: 'Room',
            kind: 'place',
            objectKey: 'PlanningResource',
            version: 1,
            showInCalendar: true,
            capacity: 1,
            timeZone: 'UTC',
            canReserve: false,
            canManage: false,
          },
        ],
      },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient }]],
      provide: { [resourcePlanningPort as symbol]: api },
      stubs: {
        UPopover: { template: '<div><slot/><slot name="content"/></div>' },
        USelect: { name: 'USelect', props: ['modelValue', 'items'], template: '<span/>' },
        UButton: true,
      },
    },
  });
  try {
    await flushPromises();
    const fc = wrapper.getComponent(FullCalendar);
    expect(fc.props('options')!.events).toContainEqual(
      expect.objectContaining({ id: 'one', color: '#aabbcc' }),
    );
    const events = () => fc.props('options')!.events as { id: string; start: string }[];
    const filter = wrapper
      .findAllComponents({ name: 'USelect' })
      .find((select) => select.attributes('aria-label') === 'Связь с задачей')!;
    filter.vm.$emit('update:modelValue', 'linked');
    await flushPromises();
    expect(events().map((e) => e.id)).toEqual(['one', 'busy-1']);
    filter.vm.$emit('update:modelValue', 'any');
    await flushPromises();
    const move = (id: string, hour: number) => {
      const revert = vi.fn();
      const date = (hours: number) => new Date(Date.UTC(2026, 10, 26, hours));
      const save = (fc.props('options')!.eventDrop as unknown as (arg: unknown) => Promise<void>)({
        event: { id, start: date(hour), end: date(hour + 1), extendedProps: { version: 1 } },
        revert,
      });
      return { revert, save };
    };
    const one = move('one', 12),
      two = move('two', 14),
      repeat = move('one', 16);
    await flushPromises();
    expect(commands.map((c) => c.id)).toEqual(['one', 'two']);
    expect(events().find((e) => e.id === 'one')!.start).toBe('2026-11-26T16:00:00.000Z');
    commands[1]!.fail();
    await two.save;
    expect(two.revert).toHaveBeenCalledOnce();
    expect(one.revert).not.toHaveBeenCalled();
    commands[0]!.success();
    await one.save;
    await flushPromises();
    expect(commands[2]).toMatchObject({ id: 'one', version: 2 });
    commands[2]!.fail();
    await repeat.save;
    await flushPromises();
    expect(repeat.revert).toHaveBeenCalledOnce();
    expect(events().find((e) => e.id === 'one')!.start).toBe('2026-11-26T12:00:00.000Z');
  } finally {
    wrapper.unmount();
    queryClient.clear();
  }
});

it('loads licensed Premium resource views and preserves event assignments', async () => {
  const wrapper = mount(FullCalendar, {
    props: {
      options: {
        ...resourceCalendarPremium,
        plugins: [classic, ...resourceCalendarPremium.plugins],
        initialView: 'resourceTimeGridDay',
        initialDate: '2026-12-05',
        headerToolbar: false,
        resources: [
          { id: 'studio', title: 'Studio' },
          { id: 'room', title: 'Room' },
        ],
        events: [
          {
            id: 'recording',
            title: 'Recording',
            start: '2026-12-05T10:00:00',
            end: '2026-12-05T11:00:00',
            resourceId: 'studio',
          },
        ],
      },
    },
  });
  try {
    await flushPromises();

    const api = wrapper.vm.getApi();
    expect(api.view.type).toBe('resourceTimeGridDay');
    expect(
      api
        .getResources()
        .map((resource) => resource.id)
        .sort(),
    ).toEqual(['room', 'studio']);
    expect(
      api
        .getEventById('recording')
        ?.getResources()
        .map((r) => r.id),
    ).toEqual(['studio']);

    api.changeView('resourceTimelineWeek');
    await flushPromises();

    expect(api.view.type).toBe('resourceTimelineWeek');
    expect(
      api
        .getEventById('recording')
        ?.getResources()
        .map((r) => r.id),
    ).toEqual(['studio']);
  } finally {
    wrapper.unmount();
  }
});
