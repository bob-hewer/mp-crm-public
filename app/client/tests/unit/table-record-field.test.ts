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
it('keeps the same ghost control mounted before focus and after Enter or blur saves', async () => {
  const { update, row } = setup();
  const input = view.get('input');
  const element = input.element;
  expect(input.attributes('data-variant')).toBe('ghost');
  await input.trigger('focusin');
  await input.setValue('Enter value');
  await input.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(row.value.values.value).toBe('Enter value');
  expect(view.get('input').element).toBe(element);
  await input.setValue('Blur value');
  await input.trigger('focusout');
  await flushPromises();
  expect(row.value.values.value).toBe('Blur value');
  expect(update).toHaveBeenCalledTimes(2);
  await input.trigger('focusout');
  await flushPromises();
  expect(update).toHaveBeenCalledTimes(2);
  expect(view.get('input').element).toBe(element);
  expect(view.find('[aria-label="edit"]').exists()).toBe(false);
});
it('renders computed values as permanent readonly none controls', () => {
  const { update } = setup(true);
  expect(view.get('input').attributes('data-variant')).toBe('none');
  expect(view.get('input').attributes('readonly')).toBeDefined();
  expect(view.get('input').element.value).toBe('Before');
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
