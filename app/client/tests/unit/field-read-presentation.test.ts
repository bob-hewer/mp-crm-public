// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import FieldValue from '@core/fields/FieldValue.vue';
import EnumValue from '@core/fields/views/EnumValue.vue';
import MultiEnumValue from '@core/fields/views/MultiEnumValue.vue';
import NumberEditor from '@core/fields/views/NumberEditor.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import CopyValueButton from '@core/ui/CopyValueButton.vue';
import { fieldsPort } from '@core/runtime/ports';
import { field, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    enumLabel: (_object: string | undefined, _field: string, _key: string, label: string) => label,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue'],
    template:
      '<div><input :value="modelValue" v-bind="$attrs" /><slot /><slot name="trailing" /></div>',
    inheritAttrs: false,
  },
}));
vi.mock('@nuxt/ui/components/Textarea.vue', () => ({
  default: {
    props: ['modelValue'],
    template: '<div><textarea :value="modelValue" v-bind="$attrs" /><slot name="trailing" /></div>',
    inheritAttrs: false,
  },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: { template: '<div><slot /></div>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({
  default: { template: '<button role="checkbox" />' },
}));
vi.mock('@nuxt/ui/components/Switch.vue', () => ({
  default: { template: '<button role="switch" />' },
}));
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
const read = defineComponent({
  props: { value: null, input: String, control: Boolean, readOnly: Boolean },
  template: '<div data-document><h2>Heading</h2><p>Second line</p></div>',
});
function render(type: string, value: unknown, config = {}) {
  const descriptor = field('value', type, { config });
  const wrapper = mount(FieldValue, {
    props: { field: descriptor, value, objectKey: 'WorkItem', control: true },
    global: {
      provide: {
        [fieldsPort as symbol]: {
          resolve: () => ({
            ...runtime.resolve(descriptor),
            edit: read,
            read: type === 'enum' ? EnumValue : type === 'multi_enum' ? MultiEnumValue : read,
          }),
        },
      },
      stubs: { CopyValueButton: true },
    },
  });
  cleanups.push(() => wrapper.unmount());
  return wrapper;
}
it('keeps multiline text readable and copies all lines from the read control', () => {
  const value = 'First line\nSecond line';
  const wrapper = render('long_text', value);
  expect(wrapper.find('input').exists()).toBe(false);
  expect(wrapper.get('textarea').element.value).toBe(value);
  expect(wrapper.get('textarea').attributes('readonly')).toBeDefined();
  expect(wrapper.getComponent(CopyValueButton).props('value')).toBe(value);
});
it.each(['rich_text', 'attachments'])(
  'keeps %s in document flow instead of an input overlay',
  (type) => {
    const value = type === 'rich_text' ? { type: 'doc', content: [] } : ['attachment-id'];
    const wrapper = render(type, value);
    expect(wrapper.find('input').exists()).toBe(false);
    expect(wrapper.getComponent(read).props()).toMatchObject(
      type === 'rich_text'
        ? { input: JSON.stringify(value), readOnly: true }
        : { value, control: true },
    );
    expect(wrapper.get('[data-document] h2').text()).toBe('Heading');
    expect(wrapper.get('[data-document] p').text()).toBe('Second line');
  },
);
it.each(['integer', 'decimal', 'currency'])(
  'keeps the %s font shared with the editable control',
  (type) => {
    const wrapper = render(type, type === 'integer' ? 12 : '12.50');
    const editor = mount(NumberEditor, { props: { field: field('value', type), input: '12' } });
    cleanups.push(() => editor.unmount());
    expect(wrapper.get('input').classes()).not.toContain('font-mono');
    expect(editor.get('input').classes()).not.toContain('font-mono');
  },
);
it.each(['checkbox', 'switch'])(
  'keeps the %s presentation while preventing edits',
  async (displayMode) => {
    const wrapper = render('boolean', true, { displayMode });
    const control = wrapper.get(`[role="${displayMode}"]`);
    expect(wrapper.find('.boolean-control--readonly').exists()).toBe(true);
    expect(control.attributes('disabled')).toBeDefined();
    await control.trigger('click');
    expect(wrapper.emitted('change')).toBeUndefined();
  },
);
it.each(['enum', 'multi_enum'])(
  'uses the same library presentation for editable and readable %s values',
  (type) => {
    const options = [{ key: 'a', label: 'First', color: '#ff9900' }];
    const wrapper = render(type, type === 'enum' ? 'a' : ['a'], { options });
    const menu = mount(OptionPillMenu, {
      props: { options, values: ['a'], label: 'Value', multiple: type === 'multi_enum' },
      attrs: { size: 'sm' },
    });
    cleanups.push(() => menu.unmount());
    if (type === 'multi_enum') {
      expect(wrapper.get('[data-slot=itemText]').text()).toBe(
        menu.get('[data-slot=itemText]').text(),
      );
      expect(wrapper.get('[data-slot=item]').classes()).toEqual(
        menu.get('[data-slot=item]').classes(),
      );
      expect(wrapper.get('[data-slot=itemDelete]').attributes('disabled')).toBeDefined();
    } else
      expect(wrapper.getComponent(OptionPill).props()).toEqual(
        menu.getComponent(OptionPill).props(),
      );
    expect(wrapper.find('button[aria-haspopup]').exists()).toBe(false);
  },
);
