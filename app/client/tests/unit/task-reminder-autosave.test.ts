// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import TaskReminderControl from '@core/records/views/TaskReminderControl.vue';
import { recordsPort } from '@core/runtime/ports';
import type { TaskReminderState, ReminderRule } from '@core/records/task-reminders';
import { object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('UTC') }),
}));

it('persists relative reminders on add, preset change and removal across reopening', async () => {
  let stored: TaskReminderState = { rules: [], hasDeadline: false, revision: null };
  const api = {
    taskReminders: async () => stored,
    saveTaskReminders: vi.fn(
      async (_id: string, revision: string | null, rules: ReminderRule[]) => {
        expect(revision).toBe(stored.revision);
        stored = { ...stored, revision: crypto.randomUUID(), rules: structuredClone(rules) };
        return stored;
      },
    ),
  };
  function open() {
    return shallowMount(TaskReminderControl, {
      props: {
        metadata: object(),
        record: {
          objectKey: 'Task',
          id: 'task',
          version: 1,
          createdBy: null,
          updatedBy: null,
          createdAt: '',
          updatedAt: '',
          deletedAt: null,
          values: { startAt: '2026-11-25T09:00:00Z' },
        },
      },
      global: {
        provide: { [recordsPort]: api },
        stubs: {
          UButton: { template: '<button />' },
          USelect: { name: 'USelect', props: ['modelValue'], template: '<select />' },
        },
      },
    });
  }
  const view = open();
  await flushPromises();
  await view.get('[aria-label="taskReminderAdd"]').trigger('click');
  await flushPromises();
  expect(stored.rules).toEqual([{ kind: 'before_start', minutes: 15 }]);
  view.getComponent({ name: 'USelect' }).vm.$emit('update:modelValue', '60');
  await flushPromises();
  expect(stored.rules).toEqual([{ kind: 'before_start', minutes: 60 }]);
  view.unmount();
  const reopened = open();
  await flushPromises();
  expect(reopened.getComponent({ name: 'USelect' }).props('modelValue')).toBe('60');
  await reopened.get('[aria-label="taskReminderRemove"]').trigger('click');
  await flushPromises();
  expect(stored.rules).toEqual([]);
  reopened.unmount();
});
