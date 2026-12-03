// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import { fieldsPort } from '@core/runtime/ports';
import { field, runtime } from './fixtures';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/FieldGroup.vue', () => ({
  default: { template: '<div><slot /></div>' },
}));
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
it.each(['date', 'duration', 'short_text'])(
  'focuses %s from the empty field area without changing its value',
  async (type) => {
    const editor = defineComponent({
      setup: () => () =>
        h('div', [
          h('span', { 'data-padding': '' }),
          type === 'short_text'
            ? h('input', { value: 'saved' })
            : h('span', { role: 'spinbutton', tabindex: 0 }, '12'),
        ]),
    });
    const wrapper = mount(FieldEditor, {
      attachTo: document.body,
      props: {
        field: field('value', type),
        label: 'Value',
        entry: { state: 'value', input: 'saved' },
        compactActions: true,
      },
      global: {
        provide: {
          [fieldsPort as symbol]: {
            resolve: () => ({ ...runtime.resolve(field()), edit: editor }),
          },
        },
      },
    });
    cleanups.push(() => wrapper.unmount());
    await wrapper.get('[data-padding]').trigger('click');
    expect(document.activeElement).toBe(wrapper.get('input, [role="spinbutton"]').element);
    expect(wrapper.emitted('change')).toBeUndefined();
  },
);
it('activates a nested menu exactly once and leaves disabled controls untouched', async () => {
  const activate = vi.fn();
  const editor = defineComponent({
    setup: () => () =>
      h(
        FieldSegments,
        {},
        {
          default: () => [
            h('span', { 'data-padding': '' }),
            h('button', { 'aria-haspopup': 'menu', onClick: activate }, 'Select'),
          ],
        },
      ),
  });
  const wrapper = mount(FieldEditor, {
    props: {
      field: field(),
      label: 'Value',
      entry: { state: 'value', input: '' },
      compactActions: true,
    },
    global: {
      provide: {
        [fieldsPort as symbol]: { resolve: () => ({ ...runtime.resolve(field()), edit: editor }) },
      },
    },
  });
  cleanups.push(() => wrapper.unmount());
  await wrapper.get('[data-padding]').trigger('click');
  expect(activate).toHaveBeenCalledTimes(1);
  await wrapper.get('button').trigger('click');
  expect(activate).toHaveBeenCalledTimes(2);
  wrapper.get('button').element.setAttribute('disabled', '');
  await wrapper.get('[data-padding]').trigger('click');
  expect(activate).toHaveBeenCalledTimes(2);
});
it('activates only the value surface, leaving the heading and outer container inactive', async () => {
  const editor = defineComponent({
    props: ['id'],
    setup: (props) => () => h('input', { id: props.id }),
  });
  const wrapper = mount(FieldEditor, {
    attachTo: document.body,
    props: {
      field: field(),
      label: 'Value',
      entry: { state: 'value', input: '' },
      compactActions: true,
    },
    global: {
      provide: {
        [fieldsPort as symbol]: { resolve: () => ({ ...runtime.resolve(field()), edit: editor }) },
      },
    },
  });
  cleanups.push(() => wrapper.unmount());
  const input = wrapper.get('input').element;
  await wrapper.trigger('click');
  expect(document.activeElement).not.toBe(input);
  wrapper.get('label').element.click();
  expect(document.activeElement).not.toBe(input);
  await wrapper.get('.record-control').trigger('click');
  expect(document.activeElement).toBe(input);
});
