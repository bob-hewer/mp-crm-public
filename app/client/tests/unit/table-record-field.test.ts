// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import TableRecordField from '@core/records/views/TableRecordField.vue';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import TextValue from '@core/fields/views/TextValue.vue';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { field, object, runtime } from './fixtures';

vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn() }) }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
const editor = defineComponent({
  props: ['input', 'variant'],
  emits: ['change'],
  setup:
    (props, { emit }) =>
    () =>
      h('input', {
        value: props.input,
        'data-variant': props.variant,
        onInput: (event: Event) => emit('change', (event.target as HTMLInputElement).value),
      }),
});
let view: VueWrapper;
let cache: QueryClient;
afterEach(() => {
  view?.unmount();
  cache?.clear();
});
function setup(computed = false) {
  const descriptor = field('value', 'short_text', { computed });
  const metadata = object([descriptor]);
  const row = ref<RecordEnvelope>({
    objectKey: metadata.key,
    id: 'row',
    version: 1,
    values: { value: 'Before' },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  });
  const update = vi.fn(
    async (_: string, _id: string, version: number, _revision: string, values: RecordValues) => {
      row.value = {
        ...row.value,
        version: version + 1,
        values: { ...row.value.values, ...values },
      };
      return row.value;
    },
  );
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  view = mount(
    defineComponent({
      setup: () => () => h(TableRecordField, { field: descriptor, metadata, record: row.value }),
    }),
    {
      attachTo: document.body,
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [fieldsPort as symbol]: {
            resolve: (f: typeof descriptor) => ({
              ...runtime.resolve(f),
              read: TextValue,
              edit: editor,
            }),
          },
          [recordsPort as symbol]: { update },
        },
        stubs: {
          UModal: true,
          CopyValueButton: true,
          UInput: {
            props: ['modelValue', 'variant', 'readonly'],
            template: '<input :value="modelValue" :data-variant="variant" :readonly="readonly" />',
          },
        },
      },
    },
  );
  return { update, row };
}
it('mounts an editor on entry and returns to the saved preview after Enter or blur', async () => {
  const { update, row } = setup();
  const trigger = '.table-value-preview__edit';
  expect(view.find('input').exists()).toBe(false);
  expect(view.getComponent(TextValue).text()).toBe('Before');
  await view.get(trigger).trigger('click');
  await flushPromises();
  const input = view.get('input');
  expect(document.activeElement).toBe(input.element);
  await input.setValue('Enter value');
  await input.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(row.value.values.value).toBe('Enter value');
  expect(view.find('input').exists()).toBe(false);
  expect(view.getComponent(TextValue).text()).toBe('Enter value');

  (view.get(trigger).element as HTMLButtonElement).focus();
  await flushPromises();
  const reopened = view.get('input');
  expect(document.activeElement).toBe(reopened.element);
  expect(reopened.element.value).toBe('Enter value');
  await reopened.setValue('Blur value');
  reopened.element.blur();
  await flushPromises();
  expect(row.value.values.value).toBe('Blur value');
  expect(view.find('input').exists()).toBe(false);
  expect(view.getComponent(TextValue).text()).toBe('Blur value');
  expect(update).toHaveBeenCalledTimes(2);
});
it('shows a computed value without an edit trigger or input', () => {
  const { update } = setup(true);
  expect(view.find('input, .table-value-preview__edit').exists()).toBe(false);
  expect(view.getComponent(TextValue).text()).toBe('Before');
  expect(update).not.toHaveBeenCalled();
});
it('keeps compact previews as plain values when controls are explicitly disabled', () => {
  const descriptor = field('value', 'short_text', { computed: true });
  view = mount(PreviewFieldValue, {
    props: { field: descriptor, value: 'Before', objectKey: 'WorkItem', control: false },
    global: {
      provide: {
        [fieldsPort as symbol]: {
          resolve: () => ({ ...runtime.resolve(descriptor), read: TextValue }),
        },
      },
      stubs: { UInput: { template: '<input />' }, CopyValueButton: true },
    },
  });
  expect(view.find('input').exists()).toBe(false);
  expect(view.getComponent(TextValue).text()).toBe('Before');
});
