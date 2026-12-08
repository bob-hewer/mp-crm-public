// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';

const options = [
  { key: 'a', label: 'First' },
  { key: 'b', label: 'Second' },
];
function render(multiple = false, required = false, disabled = false, deferred = false) {
  return mount(OptionPillMenu, {
    props: {
      options,
      values: ['a'],
      label: 'Status',
      multiple,
      required,
      disabled,
      deferred,
      open: !deferred,
    },
    global: {
      stubs: {
        UDropdownMenu: {
          props: ['items', 'open'],
          template:
            '<div><slot/><button v-for="item in items.flat()" :key="item.label" :class="item.class" @click="item.onSelect($event)">{{ item.label }}</button></div>',
        },
        OptionPill: { props: ['label'], template: '<span>{{ label }}</span>' },
      },
    },
  });
}
it('shows selection with a background and emits the option without input chrome', async () => {
  const wrapper = render();
  expect(wrapper.find('input,select,[role="combobox"]').exists()).toBe(false);
  expect(wrapper.get('.table-enum-selected').text()).toBe('First');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Second')!
    .trigger('click');
  expect(wrapper.emitted('change')).toEqual([[['b']]]);
  expect(wrapper.emitted('update:open')).toEqual([[false]]);
  wrapper.unmount();
});
it.each(['pointerdown', 'click', 'keydown'])(
  'creates the deferred menu on the first %s without changing its trigger',
  async (event) => {
    const wrapper = render(false, false, false, true);
    expect(wrapper.findAll('button')).toHaveLength(1);
    const trigger = wrapper.get('.pill-menu-trigger');
    const appearance = [trigger.text(), trigger.attributes('class')];
    await trigger.trigger(event, event === 'keydown' ? { key: 'ArrowDown' } : { button: 0 });
    expect(wrapper.emitted('activate')).toHaveLength(1);
    expect(wrapper.emitted('update:open')).toEqual([[true]]);
    expect([
      wrapper.get('.pill-menu-trigger').text(),
      wrapper.get('.pill-menu-trigger').attributes('class'),
    ]).toEqual(appearance);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Second')!
      .trigger('click');
    expect(wrapper.emitted('change')).toEqual([[['b']]]);
    wrapper.unmount();
  },
);
it('keeps multiple choices open, and does not clear the last required option', async () => {
  const wrapper = render(true, true);
  await flushPromises();
  const remove = wrapper.get<HTMLButtonElement>('[data-slot=itemDelete]');
  expect(remove.element.disabled).toBe(true);
  await remove.trigger('click');
  expect(wrapper.emitted('change')).toBeUndefined();
  const input = wrapper.get('input[role=combobox]');
  await input.setValue('Second');
  await input.trigger('keydown', { key: 'Enter' });
  expect(wrapper.emitted('change')).toEqual([[['a', 'b']]]);
  expect(wrapper.emitted('update:open')).toBeUndefined();
  wrapper.unmount();
});
it('does not emit a mutation from a disabled control', async () => {
  const wrapper = render(false, false, true);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Second')!
    .trigger('click');
  expect(wrapper.emitted('change')).toBeUndefined();
  wrapper.unmount();
});
