// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { Time } from '@internationalized/date';
import { expect, it, vi } from 'vitest';
import CalendarScheduleFields from '@core/presentation/calendar/CalendarScheduleFields.vue';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('UTC'), locale: ref('en') }),
}));
vi.mock('@core/records/use-record-actions', () => ({ useRecordActions: () => ({}) }));

it('keeps schedule changes pending until an incomplete date is restored', async () => {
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
  const start = '2026-11-28T09:00:00Z';
  const editor = mount(CalendarScheduleFields, {
    props: {
      metadata,
      spec,
      initialValues: { startAt: start, endAt: '2026-11-28T10:00:00Z', duration: 3600 },
      disabled: false,
    },
    global: {
      stubs: {
        DateEditor: true,
        DurationEditor: { name: 'DurationEditor', template: '<div />', props: ['input'] },
        UInputTime: { name: 'UInputTime', template: '<div />', props: ['modelValue'] },
        UPopover: true,
      },
    },
  });
  const date = editor.getComponent({ name: 'DateEditor' });
  const finish = editor.findAllComponents({ name: 'UInputTime' })[1]!;
  date.vm.$emit('incomplete', true);
  finish.vm.$emit('update:modelValue', new Time(11));
  await flushPromises();
  expect(editor.emitted('invalid')).toEqual([[true]]);
  expect(editor.emitted('change')).toBeUndefined();
  date.vm.$emit('incomplete', false);
  await flushPromises();
  expect(editor.emitted('invalid')).toEqual([[true], [false]]);
  expect(editor.emitted('change')).toEqual([
    [{ startAt: start, endAt: '2026-11-28T11:00:00Z', duration: 7200 }],
  ]);
  const duration = editor.getComponent({ name: 'DurationEditor' });
  duration.vm.$emit('change', '10800');
  await flushPromises();
  expect(finish.props('modelValue').hour).toBe(12);
  expect(duration.props('input')).toBe('10800');
  expect(editor.emitted('change')).toEqual([
    [{ startAt: start, endAt: '2026-11-28T11:00:00Z', duration: 7200 }],
    [{ startAt: start, endAt: '2026-11-28T12:00:00Z', duration: 10800 }],
  ]);
  editor.unmount();
});

it('keeps the previous schedule while the range is incomplete and supports an explicit open end', async () => {
  const metadata = object([field('startAt', 'date'), field('endAt', 'date')]);
  const spec = {
    enabled: true,
    defaultView: 'week',
    startField: 'startAt',
    endField: 'endAt',
  } as const;
  const editor = mount(CalendarScheduleFields, {
    props: {
      metadata,
      spec,
      initialValues: { startAt: '2026-03-20', endAt: '2026-03-22' },
      disabled: false,
    },
    global: { stubs: { DateEditor: true, UPopover: true } },
  });
  try {
    const range = editor.getComponent({ name: 'DateEditor' });
    expect(range.props('rangeEnd')).toBe('2026-03-22');
    range.vm.$emit('incomplete', true);
    await flushPromises();
    expect(range.props('input')).toBe('2026-03-20');
    expect(range.props('rangeEnd')).toBe('2026-03-22');
    expect(editor.emitted('change')).toBeUndefined();
    range.vm.$emit('range', '2026-03-21', '2026-03-22');
    await flushPromises();
    expect(editor.emitted('change')).toEqual([[{ startAt: '2026-03-21', endAt: '2026-03-22' }]]);
    range.vm.$emit('range', '2026-03-21', '');
    await flushPromises();
    expect(editor.emitted('change')?.at(-1)).toEqual([{ startAt: '2026-03-21', endAt: null }]);
  } finally {
    editor.unmount();
  }
});
