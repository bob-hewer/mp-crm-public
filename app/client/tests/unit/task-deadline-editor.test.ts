// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { parseTime } from '@internationalized/date';
import { expect, it, vi } from 'vitest';
import TaskDeadlineEditor from '@core/records/views/TaskDeadlineEditor.vue';
import { field } from './fixtures';

vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    timeZone: { value: 'Europe/Moscow' },
    locale: { value: 'ru' },
  }),
}));

it('edits the local deadline date and clock independently and clears an optional deadline', () => {
  const wrapper = mount(TaskDeadlineEditor, {
    props: {
      field: field('dueAt', 'datetime'),
      label: 'Крайний срок',
      value: '2026-11-26T22:45:00Z',
      disabled: false,
    },
    global: {
      stubs: {
        UPopover: true,
        DateEditor: { name: 'DateEditor', props: ['input'], template: '<span/>' },
        UInputTime: { name: 'UInputTime', props: ['modelValue'], template: '<span/>' },
      },
    },
  });
  const day = wrapper.getComponent({ name: 'DateEditor' });
  const clock = wrapper.getComponent({ name: 'UInputTime' });
  expect(day.props('input')).toBe('2026-11-27');
  expect(clock.props('modelValue').hour).toBe(1);
  day.vm.$emit('change', '2026-11-30T00:00:00');
  clock.vm.$emit('update:modelValue', parseTime('10:15'));
  day.vm.$emit('change', '');
  expect(wrapper.emitted('change')).toEqual([
    ['2026-11-29T22:45:00Z'],
    ['2026-11-27T07:15:00Z'],
    [null],
  ]);
});
