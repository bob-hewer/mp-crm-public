// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import TaskReminderControl from '@core/records/views/TaskReminderControl.vue';
import { recordsPort } from '@core/runtime/ports';
import type { TaskReminderState, ReminderRule, ReminderDraft } from '@core/records/task-reminders';
import { field, object } from './fixtures';
import DateEditor from '@core/fields/views/DateEditor.vue';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('UTC') }),
}));

it('persists relative reminders on add, preset change and removal across reopening', async () => {
  const absolute: ReminderRule = { kind: 'at_time', runAt: '2026-11-25T10:00:00Z' };
  let stored: TaskReminderState = { rules: [absolute], hasDeadline: false, revision: null };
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
        metadata: object([field('startAt', 'datetime')]),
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
          FieldErrorTooltip: { inheritAttrs: false, template: '<slot :invalid="false" />' },
          USelect: { name: 'USelect', props: ['modelValue'], template: '<select />' },
        },
      },
    });
  }
  const view = open();
  await flushPromises();
  const date = view.getComponent(DateEditor);
  date.vm.$emit('incomplete', true);
  await view.get('[aria-label="taskReminderAdd"]').trigger('click');
  await flushPromises();
  expect(api.saveTaskReminders).not.toHaveBeenCalled();
  date.vm.$emit('incomplete', false);
  await flushPromises();
  expect(stored.rules).toEqual([absolute, { kind: 'before_start', minutes: 15 }]);
  view.findAllComponents({ name: 'USelect' })[1]!.vm.$emit('update:modelValue', '60');
  await flushPromises();
  expect(stored.rules).toEqual([absolute, { kind: 'before_start', minutes: 60 }]);
  view.unmount();
  const reopened = open();
  await flushPromises();
  expect(reopened.findAllComponents({ name: 'USelect' })[1]!.props('modelValue')).toBe('60');
  await reopened.findAll('[aria-label="taskReminderRemove"]')[1]!.trigger('click');
  await flushPromises();
  expect(stored.rules).toEqual([absolute]);
  reopened.unmount();
});

it.each([false, true])(
  'discards partial reminder segments when closing the editor (empty row: %s)',
  async (hasEmpty) => {
    const runAt = '2026-03-20T14:30:00Z';
    const at = '2026-03-20T14:30:00';
    const row: ReminderDraft = {
      id: 1,
      kind: 'at_time',
      preset: 'at_time',
      at,
      minutes: '15',
      unit: 1,
      original: { at, runAt },
    };
    const rules = vi.fn();
    const editor = shallowMount(TaskReminderControl, {
      props: {
        onRules: rules,
        metadata: object([field('startAt', 'datetime')]),
        draft: hasEmpty ? [row, { ...row, id: 2, at: '', original: undefined }] : [row],
      },
      global: {
        provide: { [recordsPort]: {} },
        stubs: {
          FieldErrorTooltip: { inheritAttrs: false, template: '<slot :invalid="false" />' },
        },
      },
    });
    editor.findAllComponents(DateEditor)[0]!.vm.$emit('incomplete', true);
    await flushPromises();
    expect(rules).toHaveBeenLastCalledWith(undefined);
    editor.unmount();
    expect(rules).toHaveBeenLastCalledWith(hasEmpty ? undefined : [{ kind: 'at_time', runAt }]);
  },
);
