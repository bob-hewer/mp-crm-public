// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import CalendarScheduleFields from '@core/presentation/calendar/CalendarScheduleFields.vue';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('UTC'), locale: ref('en') }),
}));
vi.mock('@core/records/use-record-actions', () => ({ useRecordActions: () => ({}) }));

it('changes the visible end and emits the same range when the duration is edited', async () => {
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
  const duration = editor.getComponent({ name: 'DurationEditor' });
  duration.vm.$emit('change', '7200');
  await flushPromises();
  const finish = editor.findAllComponents({ name: 'UInputTime' })[1];
  expect(finish?.props('modelValue').hour).toBe(11);
  expect(duration.props('input')).toBe('7200');
  expect(editor.emitted('change')).toEqual([
    [{ startAt: start, endAt: '2026-11-28T11:00:00Z', duration: 7200 }],
  ]);
  editor.unmount();
});
