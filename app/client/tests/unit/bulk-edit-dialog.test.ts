// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import BulkEditDialog from '@core/records/views/BulkEditDialog.vue';
import type { RelationDescriptor } from '@core/metadata/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    field: (_: string, key: string) => key,
    t: (key: string) => key,
    locale: { value: 'ru' },
    timeZone: { value: 'UTC' },
  }),
}));
const user = {
  objectKey: 'User',
  recordId: 'aa5b7f35-0dcf-4871-9058-c269c0e9545d',
};
function dialog(mode: 'edit' | 'owner', overrides: Partial<RelationDescriptor> = {}) {
  const metadata = object([
    field('title'),
    field('notes'),
    field('owner', overrides.cardinality === 'many' ? 'relation_many' : 'relation'),
  ]);
  metadata.relations.push({
    sourceObject: 'WorkItem',
    key: 'assignedTo',
    field: 'owner',
    kind: 'many_to_one',
    direction: 'forward',
    relatedObjects: ['User'],
    cardinality: 'one',
    ...overrides,
  });
  return mount(BulkEditDialog, {
    props: {
      metadata,
      visibleFields: ['title', 'notes'],
      mode,
      ownerField: 'owner',
      busy: false,
    },
    global: {
      provide: { [fieldsPort as symbol]: runtime },
      stubs: {
        UModal: {
          template: '<div><slot name="body"/><slot name="footer"/></div>',
        },
        UButton: {
          props: ['disabled'],
          template: '<button :disabled="disabled"><slot/></button>',
        },
        UCheckbox: {
          name: 'UCheckbox',
          props: ['modelValue'],
          template: '<input type=checkbox />',
        },
        USelect: true,
        USelectMenu: true,
        FieldEditor: true,
        RelationInput: true,
      },
    },
  });
}
it('carries a selected owner into full editing and restores the default rows on reset', async () => {
  const wrapper = dialog('owner');
  const buttons = () => wrapper.findAll('button');
  expect(buttons().at(-1)?.element.disabled).toBe(true);
  wrapper.getComponent({ name: 'RelationInput' }).vm.$emit('update:modelValue', user);
  await nextTick();
  await buttons()
    .find((b) => b.text() === 'Редактировать все поля')!
    .trigger('click');
  expect(wrapper.getComponent({ name: 'RelationInput' }).props('modelValue')).toBe(user.recordId);
  await buttons()
    .find((b) => b.text() === 'Обновить')!
    .trigger('click');
  expect(wrapper.emitted('submit')).toEqual([[{ owner: user.recordId }, false]]);
  await buttons()
    .find((b) => b.text() === 'Вернуть поля по умолчанию')!
    .trigger('click');
  expect(wrapper.findComponent({ name: 'RelationInput' }).exists()).toBe(false);
  expect(wrapper.findAllComponents({ name: 'USelect' })).toHaveLength(2);
  expect(buttons().at(-1)?.element.disabled).toBe(true);
  wrapper.unmount();
});
it('keeps visible values until a row is changed or explicitly cleared', async () => {
  const wrapper = dialog('edit');
  const [title, notes] = wrapper.findAllComponents({ name: 'USelect' });
  expect(wrapper.findComponent({ name: 'FieldEditor' }).exists()).toBe(false);
  title!.vm.$emit('update:modelValue', 'change');
  await nextTick();
  const editor = wrapper.getComponent({ name: 'FieldEditor' });
  expect(editor.props('disabled')).toBe(false);
  editor!.vm.$emit('change', { state: 'value', input: 'new title' });
  notes!.vm.$emit('update:modelValue', 'clear');
  await nextTick();
  const submit = wrapper.findAll('button').find((b) => b.text() === 'Обновить')!;
  await submit.trigger('click');
  expect(wrapper.emitted('submit')).toEqual([[{ title: 'new title', notes: null }, false]]);
  wrapper.getComponent({ name: 'UCheckbox' }).vm.$emit('update:modelValue', true);
  title!.vm.$emit('update:modelValue', 'keep');
  await nextTick();
  expect(wrapper.findComponent({ name: 'FieldEditor' }).exists()).toBe(false);
  await submit.trigger('click');
  expect(wrapper.emitted('submit')?.at(-1)).toEqual([{ notes: null }, true]);
  wrapper.unmount();
});
it.each([
  ['one_to_one', 'forward', 'one', user, user.recordId],
  ['polymorphic_to_one', 'forward', 'one', user, user],
] as const)(
  'submits the picker selection for %s %s',
  async (kind, direction, cardinality, selection, expected) => {
    const wrapper = dialog('owner', { kind, direction, cardinality });
    wrapper.getComponent({ name: 'RelationInput' }).vm.$emit('update:modelValue', selection);
    await nextTick();
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Обновить')!
      .trigger('click');
    expect(wrapper.emitted('submit')).toEqual([[{ owner: expected }, false]]);
    wrapper.unmount();
  },
);
