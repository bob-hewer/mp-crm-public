// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import ArrayEditor from '@core/fields/views/ArrayEditor.vue';
import { fieldsPort } from '@core/runtime/ports';
import { field, fieldEditorEnvironment } from './fixtures';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('ru'), timeZone: ref('UTC') }),
}));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
const { plugins } = fieldEditorEnvironment();
const runtime = createFieldRuntime();
const NativeEditor = defineComponent({
  props: ['input'],
  emits: ['change'],
  setup(props, { emit }) {
    return () =>
      h('input', {
        value: props.input,
        onInput: (event: Event) => emit('change', (event.target as HTMLInputElement).value),
      });
  },
});
describe('typed native collections', () => {
  it('keeps exact decimal strings while reusing the scalar editor and collection actions', async () => {
    const native = {
      resolve: (descriptor: ReturnType<typeof field>) => ({
        ...runtime.resolve(descriptor),
        edit: NativeEditor,
      }),
    };
    const wrapper = mount(ArrayEditor, {
      props: {
        field: field('amount', 'string_array'),
        elementField: field('amount', 'decimal'),
        input: '[]',
      },
      global: { plugins, provide: { [fieldsPort as symbol]: native } },
    });
    await wrapper.get('input').setValue('123456789012345.6789');
    await wrapper.get('button[aria-label="add"]').trigger('click');
    expect(wrapper.emitted('change')).toEqual([['["123456789012345.6789"]']]);
    wrapper.unmount();
  });
  it('places fx last in the first native collection row', async () => {
    const wrapper = mount(ArrayEditor, {
      props: { field: field('links', 'multi_url'), input: '[]' },
      slots: { fx: '<button type="button" aria-label="fx">fx</button>' },
      global: { plugins, provide: { [fieldsPort as symbol]: runtime } },
    });
    await expect.poll(() => wrapper.find('input').attributes('type')).toBe('url');
    expect(
      wrapper
        .get('.collection-editor__row')
        .findAll('button')
        .map((button) => button.attributes('aria-label')),
    ).toEqual(['add', 'fx']);
    wrapper.unmount();
  });
  it.each([
    ['integer', 0],
    ['boolean', false],
    ['decimal', '123456789012345.6789'],
  ] as const)(
    'does not discard a populated %s value while filtering empty inputs',
    async (type, value) => {
      const native = {
        resolve: (descriptor: ReturnType<typeof field>) => ({
          ...runtime.resolve(descriptor),
          edit: NativeEditor,
        }),
      };
      const wrapper = mount(ArrayEditor, {
        props: {
          field: field('values', 'string_array'),
          elementField: field('values', type),
          input: JSON.stringify([value]),
        },
        global: { plugins, provide: { [fieldsPort as symbol]: native } },
      });
      await wrapper.findAll('input')[1]!.setValue('');
      const pending = wrapper.emitted('pending')!.at(-1)![0] as { input: string; invalid: boolean };
      expect(pending.invalid).toBe(false);
      expect(JSON.parse(pending.input)).toEqual([value]);
      wrapper.unmount();
    },
  );
});
