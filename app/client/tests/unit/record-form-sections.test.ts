// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia } from 'pinia';
import { defineComponent, h, ref } from 'vue';
import RecordForm from '@core/forms/RecordForm.vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import type { LayoutDocument } from '@core/layouts/contracts';
import { field, object, runtime } from './fixtures';

vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));

const input = defineComponent({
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
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => wrappers.splice(0).forEach((wrapper) => wrapper.unmount()));

it.each(['createdBy', 'updatedBy'])(
  'keeps ordinary %s fields in the default creation layout',
  async (key) => {
    const wrapper = mount(RecordForm, {
      props: { descriptor: object([field('name'), field(key)]) },
      global: {
        plugins: [createPinia()],
        provide: {
          [fieldsPort as symbol]: {
            resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
              ...runtime.resolve(descriptor),
              edit: input,
            }),
          },
          [recordsPort as symbol]: {},
        },
      },
    });
    wrappers.push(wrapper);
    await flushPromises();
    expect(wrapper.find(`[data-field-key="${key}"] input`).exists()).toBe(true);
  },
);

it.each(['createdBy', 'updatedBy'])(
  'uses ordinary %s defaults and original values in the record form',
  async (key) => {
    const metadata = object([
      field('name'),
      field(key, 'short_text', { valueSchema: { type: 'string', default: 'Imported author' } }),
    ]);
    const wrapper = mount(RecordForm, {
      props: {
        descriptor: metadata,
        layout: {
          formatVersion: 3,
          entity: metadata.key,
          kind: 'detail',
          blocks: [
            {
              key: 'main',
              rows: [{ key: 'row', columns: [{ key: 'fields', fields: ['name', key] }] }],
            },
          ],
        },
      },
      global: {
        plugins: [createPinia()],
        provide: {
          [fieldsPort as symbol]: {
            resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
              ...runtime.resolve(descriptor),
              edit: input,
            }),
          },
          [recordsPort as symbol]: {},
        },
      },
    });
    wrappers.push(wrapper);
    await flushPromises();
    const author = wrapper.get<HTMLInputElement>(`[data-field-key="${key}"] input`);
    expect(author.element.value).toBe('Imported author');
    await wrapper.setProps({ original: { name: 'Existing', [key]: 'Legacy author' } });
    expect(author.element.value).toBe('Legacy author');
    await author.setValue('Changed author');
    await wrapper.get('form').trigger('submit');
    await vi.waitFor(() =>
      expect(wrapper.emitted('save')?.at(-1)).toEqual([{ [key]: 'Changed author' }]),
    );
  },
);

it.each(['full', 'compact', 'mobile'] as const)(
  'reveals invalid creation fields without closing another drafted section in %s mode',
  async (presentation) => {
    const metadata = object([
      field('name'),
      field('notes'),
      field('detail', 'short_text', { required: true }),
    ]);
    const layout: LayoutDocument = {
      formatVersion: 4,
      entity: metadata.key,
      kind: 'detail',
      main: { id: 'main', kind: 'group', x: 0, y: 0, width: 12, height: 2, children: [] },
      startTab: 'detail-section',
      tabs: [
        {
          id: 'notes-section',
          title: 'Notes',
          widgets: [
            { id: 'notes-field', kind: 'field', field: 'notes', x: 0, y: 0, width: 6, height: 1 },
          ],
        },
        {
          id: 'detail-section',
          title: 'Details',
          widgets: [
            { id: 'detail-field', kind: 'field', field: 'detail', x: 0, y: 0, width: 6, height: 1 },
          ],
        },
      ],
    };
    const wrapper = mount(RecordForm, {
      attachTo: document.body,
      props: { descriptor: metadata, layout, presentation },
      global: {
        plugins: [createPinia()],
        provide: {
          [fieldsPort as symbol]: {
            resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
              ...runtime.resolve(descriptor),
              edit: input,
            }),
          },
          [recordsPort as symbol]: {},
        },
        stubs: { WidgetSurface: { template: '<div><slot :expanded="false" /></div>' } },
      },
    });
    wrappers.push(wrapper);
    const editor = (key: string) =>
      wrapper.findAllComponents(FieldEditor).find((item) => item.props('field').key === key)!;
    await flushPromises();
    expect(wrapper.find('[role="tab"]').exists()).toBe(false);
    expect(wrapper.get('[data-card-section="detail-section"]').attributes('aria-expanded')).toBe(
      'false',
    );
    await editor('name').get('input').setValue('Unfinished title');
    await wrapper.get('[data-card-section="notes-section"]').trigger('click');
    await editor('notes').get('input').setValue('Unfinished notes');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.emitted('save')).toBeUndefined();
    expect(editor('detail').isVisible()).toBe(true);
    expect(document.activeElement).toBe(editor('detail').get('input').element);
    expect(editor('notes').isVisible()).toBe(true);
    expect(editor('notes').get('input').element.value).toBe('Unfinished notes');
    await wrapper.get('[data-card-section="detail-section"]').trigger('click');
    expect(editor('detail').isVisible()).toBe(false);
    await wrapper.setProps({ busy: true });
    expect(editor('detail').isVisible()).toBe(false);
    await wrapper.setProps({ busy: false });
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(editor('detail').isVisible()).toBe(true);
    await editor('detail').get('input').setValue('Completed detail');
    await wrapper.get('form').trigger('submit');
    await vi.waitFor(() =>
      expect(wrapper.emitted('save')).toEqual([
        [{ name: 'Unfinished title', notes: 'Unfinished notes', detail: 'Completed detail' }],
      ]),
    );
  },
);
