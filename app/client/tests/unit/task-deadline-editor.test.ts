// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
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

it('edits the local date and clock in one deadline field and clears an optional deadline', () => {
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
      },
    },
  });
  const deadline = wrapper.getComponent({ name: 'DateEditor' });
  expect(deadline.props('input')).toBe('2026-11-27T01:45:00');
  deadline.vm.$emit('change', '2026-11-30T01:45:00');
  deadline.vm.$emit('change', '2026-11-27T10:15:00');
  deadline.vm.$emit('change', '');
  expect(wrapper.emitted('change')).toEqual([
    ['2026-11-29T22:45:00Z'],
    ['2026-11-27T07:15:00Z'],
    [null],
  ]);
});

it('keeps a date-only deadline as a civil date and accepts an empty workflow literal', async () => {
  const wrapper = mount(TaskDeadlineEditor, {
    props: { field: field('due', 'date'), label: 'Due', value: '2026-03-08', disabled: false },
    global: { stubs: { DateEditor: true } },
  });
  const deadline = wrapper.getComponent({ name: 'DateEditor' });
  expect(deadline.props('input')).toBe('2026-03-08');
  deadline.vm.$emit('change', '2026-03-09');
  expect(wrapper.emitted('change')).toEqual([['2026-03-09']]);
  await wrapper.setProps({ value: '' });
  expect(deadline.props('input')).toBe('');
  wrapper.unmount();
});
