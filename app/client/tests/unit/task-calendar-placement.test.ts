// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import FullCalendar from '@fullcalendar/vue3';
import { nextTick, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import TasksCalendar from '../../src/platform/tasks/TasksCalendar.vue';
import TaskCalendarBacklog from '../../src/platform/tasks/TaskCalendarBacklog.vue';
import { presentationsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (s: string) => s,
    entity: (s: string) => s,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({ values: ref({}) }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/records/use-task-lists', () => ({
  useTaskLists: () => ({ lists: { items: ref([]) } }),
}));
vi.mock('@core/presentation/calendar/use-task-calendar-colors', () => ({
  useTaskCalendarColors: () => ref(new Map()),
}));

it('filters the current grid while placing a task, holds through a resize and restores on release', async () => {
  const metadata = object([
    field('name'),
    field('boardId'),
    field('startAt', 'datetime'),
    field('endAt', 'datetime'),
  ]);
  metadata.ui.recordViews.calendar = {
    enabled: true,
    startField: 'startAt',
    endField: 'endAt',
    defaultView: 'week',
  };
  const events = ['first', 'second'].map((boardId, i) => ({
    title: boardId,
    values: { boardId },
    recordId: String(i),
    recordVersion: 1,
    allDay: false,
    start: '2026-11-25T12:00:00Z',
    endExclusive: '2026-11-25T13:00:00Z',
  }));
  const cache = new QueryClient();
  const read = vi.fn().mockResolvedValue({ events });
  const view = mount(TasksCalendar, {
    props: { metadata, active: true, search: '', searchInput: '', filters: [], scopeFilters: [] },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [presentationsPort as symbol]: { calendar: read } },
      stubs: { TaskCalendarBacklog: true, RecordViewToolbar: true, UModal: true },
    },
  });
  try {
    await flushPromises();
    const backlog = view.getComponent(TaskCalendarBacklog);
    const calendar = view.getComponent(FullCalendar);
    const api = calendar.vm.getApi();
    const titles = () =>
      api
        .getEvents()
        .map((e) => e.title)
        .sort();
    expect(titles()).toEqual(['first', 'second']);
    const reads = read.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    backlog.vm.$emit('focus', {
      recordId: '0',
      visible: (event: (typeof events)[number]) => event.values.boardId === 'first',
      free: [{ startAt: '2026-11-25T12:00:00Z', endAt: '2026-11-25T14:00:00Z' }],
      busy: [{ startAt: '2026-11-25T14:00:00Z', endAt: '2026-11-25T15:00:00Z' }],
    });
    await nextTick();
    expect(titles()).toEqual(['first', 'Занято']);
    const event = api.getEvents().find((e) => e.title === 'first')!;
    const span = (endStr: string) => ({
      start: new Date(event.startStr),
      end: new Date(endStr),
      startStr: event.startStr,
      endStr,
      allDay: false,
    });
    const allow = calendar.props('options')!.eventAllow!;
    expect(allow(span('2026-11-25T14:00:00Z'), event)).toBe(true);
    expect(allow(span('2026-11-25T14:05:00Z'), event)).toBe(false);
    expect(allow(span('2026-11-25T14:05:00Z'), null)).toBe(false);
    const gesture = {
      event,
      jsEvent: new MouseEvent('mouseup'),
      view: api.view,
      el: document.createElement('div'),
    };
    backlog.vm.$emit('finish', '0', true);
    await nextTick();
    expect(titles()).toEqual(['first', 'second']);
    calendar.props('options')!.eventResizeStart!(gesture);
    await nextTick();
    vi.advanceTimersByTime(3000);
    expect(titles()).toEqual(['first', 'Занято']);
    calendar.props('options')!.eventResizeStop!(gesture);
    await nextTick();
    expect(titles()).toEqual(['first', 'second']);
    expect(read).toHaveBeenCalledTimes(reads);
    const affected = ['planning', 'task-placement', {}, ['studio']];
    const independent = ['planning', 'slots', {}, ['instrument']];
    cache.setQueryData(affected, {});
    cache.setQueryData(independent, {});
    cache.setQueryData(['task-boards', 'list'], {
      boards: [{ id: 'first', autoResourceIds: ['studio'] }],
    });
    backlog.vm.$emit('rescheduled', { id: '0', values: { boardId: 'second' } });
    expect(cache.getQueryState(affected)?.isInvalidated).toBe(false);
    backlog.vm.$emit('rescheduled', { id: '0', values: { boardId: 'first' } });
    expect(cache.getQueryState(affected)?.isInvalidated).toBe(true);
    expect(cache.getQueryState(independent)?.isInvalidated).toBe(false);
  } finally {
    vi.useRealTimers();
    view.unmount();
    cache.clear();
  }
});
