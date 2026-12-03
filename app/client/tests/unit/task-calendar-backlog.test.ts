// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import TaskCalendarBacklog from '../../src/platform/tasks/TaskCalendarBacklog.vue';
import { metadataPort, recordsPort, presentationsPort } from '@core/runtime/ports';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import { calendarWriteQueue } from '@core/presentation/calendar/calendar-write-queue';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ timeZone: ref('Europe/Berlin') }) }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

it.each([
  {
    date: '2026-03-29T14:00:00+02:00',
    boardId: 'studio',
    allDay: false,
    end: '2026-03-29T13:15:00Z',
  },
  {
    date: '2026-03-29T14:00:00+02:00',
    boardId: 'studio',
    allDay: false,
    end: '2026-03-29T13:15:00Z',
    booked: true,
  },
  { date: '2026-03-29T14:00:00+02:00', boardId: null, allDay: false, end: '2026-03-29T12:30:00Z' },
  { date: '2026-03-29', boardId: 'studio', allDay: true, end: '2026-03-29T22:00:00Z' },
])(
  'schedules a filtered backlog task until $end',
  async ({ date, boardId, allDay, end, booked }) => {
    const metadata = object([field('startAt', 'datetime')]);
    const record = {
      id: crypto.randomUUID(),
      objectKey: metadata.key,
      version: 2,
      values: { boardId, name: 'Recording' },
    };
    const query = vi.fn().mockResolvedValue({ items: [record], total: 1 });
    const reschedule = vi.fn().mockResolvedValue({ ...record, version: 3 });
    const api = {
      page: query,
      taskListLocations: vi
        .fn()
        .mockResolvedValue({ [record.id]: { kind: 'list', listId: 'list' } }),
      taskBoards: vi.fn().mockResolvedValue({
        boards: [
          {
            id: 'studio',
            calendarDurationMinutes: 75,
            autoResourceIds: booked ? ['a', 'b'] : [],
          },
        ],
      }),
    };
    const range = {
      start: '2026-03-26T00:00:00Z',
      endExclusive: '2026-04-01T00:00:00Z',
      timeZone: 'Europe/Berlin',
    };
    const planning = {
      calendar: vi.fn().mockResolvedValue({
        slots: [
          {
            busy: true,
            targetId: 'b',
            startAt: '2026-03-29T10:00:00Z',
            endAt: '2026-03-29T12:00:00Z',
          },
        ],
      }),
      availability: vi.fn().mockResolvedValue({
        rescheduling: { scheduled: [{ startAt: range.start, endAt: '2026-03-29T10:00:00Z' }] },
        intervals: [{ startAt: '2026-03-29T12:00:00Z', endAt: range.endExclusive }],
      }),
    };
    const cache = new QueryClient();
    const view = mount(TaskCalendarBacklog, {
      props: {
        range,
        boardTasks: booked ? [{ id: 'scheduled', board: 'studio' }] : [],
        enqueueWrite: calendarWriteQueue<number>(),
        source: {
          metadata,
          spec: { enabled: true, startField: 'startAt', defaultView: 'week' },
          search: 'studio',
          filters: [{ field: 'completed', op: 'eq', value: false }],
        },
      },
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [resourcePlanningPort as symbol]: planning,
          [recordsPort as symbol]: api,
          [presentationsPort as symbol]: { reschedule },
          [metadataPort as symbol]: {},
        },
        stubs: { AppIcon: true, UButton: true, ErrorState: true },
      },
    });
    try {
      await flushPromises();
      expect(query.mock.calls[0]?.[1]).toMatchObject({
        search: 'studio',
        filters: [
          { field: 'completed', op: 'eq', value: false },
          { field: 'startAt', op: 'is_null' },
        ],
      });
      await view.get('button').trigger('click');
      await flushPromises();
      const row = view.get<HTMLButtonElement>('[data-calendar-task]');
      expect(row.attributes('data-minutes')).toBe(boardId ? '75' : '30');
      if (booked) {
        expect(view.vm.gridPlacement('scheduled')?.free).toEqual([
          { startAt: range.start, endAt: '2026-03-29T10:00:00Z' },
        ]);
        expect(planning.availability).toHaveBeenCalledWith(
          range.start,
          range.endExclusive,
          1,
          [
            { targetId: 'a', quantity: 1 },
            { targetId: 'b', quantity: 1 },
          ],
          expect.anything(),
          true,
        );
        await view.vm.schedule(row.element, '2026-03-29T11:55:00Z', false);
        expect(reschedule).not.toHaveBeenCalled();
      }
      await view.vm.schedule(row.element, date, allDay);
      expect(reschedule).toHaveBeenCalledWith(
        metadata.key,
        record.id,
        2,
        metadata.modelRevision,
        allDay ? '2026-03-28T23:00:00Z' : '2026-03-29T12:00:00Z',
        end,
        allDay,
        'Europe/Berlin',
      );
      expect(api.taskBoards).toHaveBeenCalledTimes(boardId ? 1 : 0);
      expect(view.emitted('preview')?.[0]).toEqual([
        record.id,
        expect.objectContaining({ endExclusive: end, allDay }),
      ]);
      expect(view.emitted('preview')?.at(-1)).toEqual([record.id, undefined]);
    } finally {
      view.unmount();
      cache.clear();
    }
  },
);
it('groups and indents a task tree, then rolls back a rejected calendar return', async () => {
  const metadata = object([field('startAt', 'datetime'), field('scheduledEndAt', 'datetime')]);
  const list = crypto.randomUUID();
  const parent = crypto.randomUUID();
  const child = crypto.randomUUID();
  const grandchild = crypto.randomUUID();
  const scheduled = crypto.randomUUID();
  const rows = [
    { id: grandchild, version: 1, values: { name: 'Grandchild', parent: child } },
    {
      id: child,
      version: 1,
      values: { name: 'Child' },
      relationPreviews: { parent: { items: [{ id: parent }] } },
    },
    { id: parent, version: 1, values: { name: 'Parent' } },
  ];
  let reject!: (error: Error) => void;
  const api = {
    page: vi.fn().mockResolvedValue({ items: rows, total: rows.length }),
    taskListLocations: vi.fn(async (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, { kind: 'list', listId: list }])),
    ),
    update: vi.fn(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    ),
  };
  const cache = new QueryClient();
  const view = mount(TaskCalendarBacklog, {
    props: {
      enqueueWrite: calendarWriteQueue<number>(),
      source: {
        metadata,
        spec: {
          enabled: true,
          startField: 'startAt',
          endField: 'scheduledEndAt',
          defaultView: 'week',
        },
        filters: [],
      },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [resourcePlanningPort as symbol]: {},
        [recordsPort as symbol]: api,
        [metadataPort as symbol]: {},
        [presentationsPort as symbol]: {},
      },
      stubs: { AppIcon: true, UButton: true, ErrorState: true },
    },
  });
  try {
    await view.get('button').trigger('click');
    await flushPromises();
    const entries = view.findAll('[data-calendar-task]');
    expect(entries.map((node) => node.text())).toEqual(['Parent', 'Child', 'Grandchild']);
    expect(entries.map((node) => node.element.parentElement!.style.marginInlineStart)).toEqual([
      '0px',
      '14px',
      '28px',
    ]);
    const toggle = () => view.get('button[aria-label$="подзадачи: Parent"]');
    await toggle().trigger('click');
    expect(view.findAll('[data-calendar-task]').map((node) => node.text())).toEqual(['Parent']);
    expect(view.emitted('open')).toBeUndefined();
    expect(view.get('section > button').text()).toContain('3');
    await toggle().trigger('click');
    expect(view.findAll('[data-calendar-task]')).toHaveLength(3);
    await view.get('button[aria-label="Свернуть подзадачи: Child"]').trigger('click');
    await toggle().trigger('click');
    await toggle().trigger('click');
    expect(view.findAll('[data-calendar-task]').map((node) => node.text())).toEqual([
      'Parent',
      'Child',
    ]);
    expect(
      view.get('button[aria-label="Развернуть подзадачи: Child"]').attributes('aria-expanded'),
    ).toBe('false');
    const group = view.get('section > button');
    await group.trigger('click');
    expect(view.findAll('[data-calendar-task]')).toHaveLength(0);
    await group.trigger('click');
    vi.spyOn(view.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 240, 600));
    const event = {
      recordId: scheduled,
      recordVersion: 3,
      title: 'Session',
      start: '2026-11-26T13:00:00Z',
      allDay: false,
      color: '#123456',
    };
    const request = view.vm.acceptReturn(event, metadata.key + ':startAt', 30, 80);
    await flushPromises();
    const optimisticRow = view.get('[data-calendar-task="' + scheduled + '"]');
    expect(optimisticRow.text()).toBe('Session');
    expect(optimisticRow.attributes('data-color')).toBe('#123456');
    expect(view.emitted('preview')?.[0]).toEqual([scheduled, null]);
    expect(api.update).toHaveBeenCalledWith(
      metadata.key,
      scheduled,
      3,
      metadata.modelRevision,
      { startAt: null, scheduledEndAt: null },
      'Europe/Berlin',
    );
    await view.vm.acceptReturn(event, metadata.key + ':startAt', 30, 80);
    expect(api.update).toHaveBeenCalledTimes(1);
    reject(new Error('Booking is fixed'));
    await request;
    await flushPromises();
    expect(view.find('[data-calendar-task="' + scheduled + '"]').exists()).toBe(false);
    expect(view.emitted('preview')?.at(-1)).toEqual([scheduled, undefined]);
  } finally {
    view.unmount();
    cache.clear();
  }
});
