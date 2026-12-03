// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import TableEnumField from '@core/records/views/TableEnumField.vue';
import { field, object } from './fixtures';
import type { RecordEnvelope } from '@core/records/contracts';

const update = vi.hoisted(() => vi.fn());
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ busy: ref(false), update }),
}));
vi.mock('@core/i18n/use-labels', async () => {
  const { systemOptionLabel } = await import('@core/i18n/option-labels');
  return {
    useLabels: () => ({
      t: (key: string) => key,
      field: (_object: string, key: string) => key,
      enumLabel: (object: string, field: string, key: string, label: string) =>
        systemOptionLabel(object, field, key, label, (labelKey) =>
          labelKey === 'taskPriorityLow' ? 'Localized low' : labelKey,
        ),
    }),
  };
});
const status = field('status', 'enum', {
  config: {
    options: [
      { key: 'a', label: 'First', color: '#ff0000' },
      { key: 'b', label: 'Second', color: '#00ff00' },
    ],
  },
});
const record: RecordEnvelope = {
  objectKey: 'WorkItem',
  id: 'row',
  version: 7,
  values: { status: 'a' },
  createdBy: null,
  updatedBy: null,
  createdAt: '',
  updatedAt: '',
  deletedAt: null,
};
const dropdown = {
  props: ['items', 'open'],
  emits: ['update:open'],
  template: `<div><slot /><button v-for="item in items.flat()" :key="item.label" @click="item.onSelect($event)">{{ item.label }}</button></div>`,
};
function render(readOnly = false, required = false, source = status, row = record) {
  const descriptor = { ...source, uiEditable: !readOnly, required };
  return mount(TableEnumField, {
    props: {
      field: descriptor,
      metadata: { ...object([descriptor]), key: row.objectKey },
      record: row,
    },
    global: {
      stubs: {
        UDropdownMenu: dropdown,
        UButton: { template: '<button><slot /></button>' },
        OptionPill: { props: ['label'], template: '<span class="pill">{{ label }}</span>' },
      },
    },
  });
}
beforeEach(() => update.mockReset());
it('uses localized option wording in an editable table cell and its menu', () => {
  const priority = field('priority', 'enum', {
    config: {
      options: [
        { key: 'low', label: 'Low' },
        { key: 'high', label: 'Authored high' },
      ],
    },
  });
  const wrapper = render(false, false, priority, {
    ...record,
    objectKey: 'Task',
    values: { priority: 'low' },
  });
  expect(wrapper.get('.pill').text()).toBe('Localized low');
  expect(wrapper.findAll('button').some((item) => item.text() === 'Localized low')).toBe(true);
  expect(wrapper.findAll('button').some((item) => item.text() === 'Authored high')).toBe(true);
  wrapper.unmount();
});
it('renders pills without input or select chrome and saves the option with the original record version', async () => {
  update.mockResolvedValue({ ...record, version: 8 });
  const wrapper = render();
  expect(wrapper.find('input, select, [role="combobox"]').exists()).toBe(false);
  expect(wrapper.get('.pill').text()).toBe('First');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Second')!
    .trigger('click');
  await flushPromises();
  expect(update).toHaveBeenCalledWith(record, { status: 'b' }, 'model-revision');
  wrapper.unmount();
});
it('does not replace the visible value when a save fails', async () => {
  update.mockResolvedValue(undefined);
  const wrapper = render();
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Second')!
    .trigger('click');
  await flushPromises();
  expect(wrapper.get('.pill').text()).toBe('First');
  wrapper.unmount();
});
it('keeps read-only enums noninteractive and required enums non-clearable', () => {
  const readonly = render(true);
  expect(readonly.find('button').exists()).toBe(false);
  readonly.unmount();
  const required = render(false, true);
  expect(required.text()).not.toContain('Очистить');
  required.unmount();
});
