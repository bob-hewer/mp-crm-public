// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import { parseDateTime, parseTime } from '@internationalized/date';
import UInputDate from '@nuxt/ui/components/InputDate.vue';
import UInputTime from '@nuxt/ui/components/InputTime.vue';
import UDropdownMenu, { type DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import CalendarScheduleFields from '@core/presentation/calendar/CalendarScheduleFields.vue';
import TaskRepeatControl from '@core/records/views/TaskRepeatControl.vue';
import TaskReminderControl from '@core/records/views/TaskReminderControl.vue';
import TaskDeadlineEditor from '@core/records/views/TaskDeadlineEditor.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { recordsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

const effects = vi.hoisted(() => ({ notify: vi.fn(), updateQueued: vi.fn(), zone: 'UTC' }));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: effects.notify }),
}));
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ updateQueued: effects.updateQueued }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    timeZone: {
      get value() {
        return effects.zone;
      },
    },
    locale: { value: 'en' },
  }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  await flushPromises();
  effects.notify.mockClear();
  effects.updateQueued.mockReset();
  effects.zone = 'UTC';
});
const record: RecordEnvelope = {
  objectKey: 'Task',
  id: '00000000-0000-4000-8000-000000000001',
  version: 1,
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  values: {
    startAt: '2026-11-28T09:00:00Z',
    endAt: '2026-11-28T10:00:00Z',
    dueAt: '2026-11-28T11:00:00Z',
    duration: 3600,
  },
};
async function setup(api: object = {}) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  cleanups.push(() => {
    cache.clear();
    router.options.history.destroy();
  });
  return {
    plugins: [
      router,
      [VueQueryPlugin, { queryClient: cache }] as [
        typeof VueQueryPlugin,
        { queryClient: QueryClient },
      ],
    ],
    provide: { [recordsPort as symbol]: api },
  };
}
async function retry(selector: string) {
  await flushPromises();
  const button = document.querySelector<HTMLElement>(selector);
  expect(button).not.toBeNull();
  await new DOMWrapper(button!).trigger('click');
  await flushPromises();
}

it('keeps invalid and rejected calendar ranges on the controls and retries the retained range', async () => {
  const metadata = object([
    field('startAt', 'datetime'),
    field('endAt', 'datetime'),
    field('duration', 'duration'),
  ]);
  const spec = {
    enabled: true,
    defaultView: 'week',
    startField: 'startAt',
    endField: 'endAt',
    durationField: 'duration',
  } as const;
  metadata.ui.schedule = spec;
  const view = mount(CalendarScheduleFields, {
    attachTo: document.body,
    props: { metadata, spec, record, disabled: false },
    global: await setup(),
  });
  cleanups.push(() => view.unmount());
  const finish = view
    .findAllComponents(UInputTime)
    .find(
      (component) => component.get('[data-slot=base]').attributes('aria-label') === 'endTimeField',
    )!;
  finish.vm.$emit('update:modelValue', parseTime('08:00'));
  await flushPromises();
  expect(finish.get('[data-slot="base"]').attributes('aria-invalid')).toBe('true');
  expect(view.get('[data-field-error]').classes()).toContain('sr-only');
  expect(finish.get('[data-segment="hour"]').attributes('aria-valuenow')).toBe('8');
  expect(effects.updateQueued).not.toHaveBeenCalled();

  effects.updateQueued.mockRejectedValueOnce(new Error('Range rejected'));
  finish.vm.$emit('update:modelValue', parseTime('11:00'));
  await flushPromises();
  expect(view.get('[data-field-error]').text()).toBe(
    'Повторите попытку или передайте диагностику администратору.',
  );
  expect(finish.get('[data-segment="hour"]').attributes('aria-valuenow')).toBe('11');
  expect(effects.notify).not.toHaveBeenCalled();
  effects.updateQueued.mockResolvedValueOnce({ ...record, version: 2 });
  (finish.get('[role="spinbutton"]').element as HTMLElement).focus();
  await retry('[data-retry-schedule]');
  expect(effects.updateQueued).toHaveBeenCalledTimes(2);
  expect(effects.updateQueued.mock.calls[1]?.[1]).toEqual({
    startAt: '2026-11-28T09:00:00Z',
    endAt: '2026-11-28T11:00:00Z',
    duration: 7200,
  });
  expect(view.find('[data-field-error]').exists()).toBe(false);
});

it('keeps an invalid repeat interval and retries a rejected custom rule without a notification', async () => {
  const api = {
    taskRepeat: async () => ({ rule: null, token: null, canConfigure: true }),
    configureTaskRepeat: vi
      .fn()
      .mockRejectedValueOnce(new Error('Repeat rejected'))
      .mockResolvedValueOnce({ rule: null, token: 'saved', canConfigure: true }),
  };
  const view = mount(TaskRepeatControl, {
    attachTo: document.body,
    props: { record, modelRevision: 'revision', disabled: false },
    global: await setup(api),
  });
  cleanups.push(() => view.unmount());
  await flushPromises();
  const { items: menu } = view.getComponent(UDropdownMenu).props() as {
    items: DropdownMenuItem[];
  };
  await menu.find((item) => item.label === 'scheduleRepeatCustom')!.onSelect?.(new Event('select'));
  await flushPromises();
  const input = view.get<HTMLInputElement>('input[inputmode="numeric"]');
  input.element.focus();
  await input.setValue('0');
  await flushPromises();
  expect(input.attributes('aria-invalid')).toBe('true');
  expect(input.element.value).toBe('0');
  expect(view.get('[data-field-error]').classes()).toContain('sr-only');
  expect(api.configureTaskRepeat).not.toHaveBeenCalled();
  await input.setValue('2');
  await flushPromises();
  expect(input.element.value).toBe('2');
  expect(view.get('[data-field-error]').text()).toBe(
    'Повторите попытку или передайте диагностику администратору.',
  );
  expect(effects.notify).not.toHaveBeenCalled();
  input.element.focus();
  await retry('[data-retry-task-repeat]');
  expect(api.configureTaskRepeat).toHaveBeenCalledTimes(2);
  expect(api.configureTaskRepeat.mock.calls[1]?.[1].rule.interval).toBe(2);
  expect(view.find('[data-field-error]').exists()).toBe(false);
});

it('keeps invalid reminder minutes and retries a rejected correction without a notification', async () => {
  const api = {
    taskReminders: async () => ({
      rules: [{ kind: 'before_start', minutes: 5 }],
      revision: null,
      hasDeadline: false,
    }),
    saveTaskReminders: vi
      .fn()
      .mockRejectedValueOnce(new Error('Reminder rejected'))
      .mockResolvedValueOnce({
        rules: [{ kind: 'before_start', minutes: 10 }],
        revision: 'saved',
        hasDeadline: false,
      }),
  };
  const view = mount(TaskReminderControl, {
    attachTo: document.body,
    props: { record, metadata: object([field('dueAt', 'datetime')]) },
    global: await setup(api),
  });
  cleanups.push(() => view.unmount());
  await flushPromises();
  const input = view.get<HTMLInputElement>('input[inputmode="numeric"]');
  input.element.focus();
  await input.setValue('-1');
  await flushPromises();
  expect(input.attributes('aria-invalid')).toBe('true');
  expect(input.element.value).toBe('-1');
  expect(view.get('[data-field-error]').classes()).toContain('sr-only');
  expect(api.saveTaskReminders).not.toHaveBeenCalled();
  await input.setValue('10');
  await flushPromises();
  expect(input.element.value).toBe('10');
  expect(view.get('[data-field-error]').text()).toBe(
    'Повторите попытку или передайте диагностику администратору.',
  );
  expect(effects.notify).not.toHaveBeenCalled();
  input.element.focus();
  await retry('[data-retry-task-reminders]');
  expect(api.saveTaskReminders).toHaveBeenCalledTimes(2);
  expect(api.saveTaskReminders.mock.calls[1]?.[2]).toEqual([{ kind: 'before_start', minutes: 10 }]);
  expect(view.find('[data-field-error]').exists()).toBe(false);
});

it('marks a reminder time in a DST gap without dropping the local draft', async () => {
  effects.zone = 'America/New_York';
  const view = mount(TaskReminderControl, {
    attachTo: document.body,
    props: {
      metadata: object([field('dueAt', 'datetime')]),
      draft: [
        {
          id: 1,
          kind: 'at_time',
          minutes: '15',
          unit: 1,
          preset: 'at_time',
          at: '2026-03-08T02:30',
        },
      ],
    },
    global: await setup(),
  });
  cleanups.push(() => view.unmount());
  await flushPromises();
  const date = view.getComponent(DateEditor);
  expect(date.props('invalid')).toBe(true);
  expect(date.props('input')).toBe('2026-03-08T02:30');
  expect(view.get('[data-field-error]').text()).toBe('invalidDate');
  expect(effects.notify).not.toHaveBeenCalled();
});

it('retains a deadline clock in a DST gap until it is corrected and uses a field tooltip', async () => {
  effects.zone = 'America/New_York';
  const view = mount(TaskDeadlineEditor, {
    attachTo: document.body,
    props: {
      field: field('dueAt', 'datetime'),
      label: 'Deadline',
      value: '2026-03-08T06:30:00Z',
      disabled: false,
    },
    global: await setup(),
  });
  cleanups.push(() => view.unmount());
  const clock = view.getComponent(UInputDate);
  clock.vm.$emit('update:modelValue', parseDateTime('2026-03-08T02:30'));
  await flushPromises();
  expect(clock.get('[data-slot="base"]').attributes('aria-invalid')).toBe('true');
  expect(clock.get('[data-segment="hour"]').attributes('aria-valuenow')).toBe('2');
  expect(view.emitted('change')).toBeUndefined();
  expect(view.get('[data-field-error]').text()).toBe('invalidDate');
  expect(view.get('[data-field-error]').classes()).toContain('sr-only');
  expect(effects.notify).not.toHaveBeenCalled();
  clock.vm.$emit('update:modelValue', parseDateTime('2026-03-08T03:30'));
  await flushPromises();
  expect(view.emitted('change')).toEqual([['2026-03-08T07:30:00Z']]);
  expect(clock.get('[data-slot="base"]').attributes('aria-invalid')).not.toBe('true');
  expect(view.find('[data-field-error]').exists()).toBe(false);
});
