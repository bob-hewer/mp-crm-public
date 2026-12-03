// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount, shallowMount, type VueWrapper } from '@vue/test-utils';
import USelect from '@nuxt/ui/components/Select.vue';
import WorkflowHttpFields from '../../src/platform/automations/views/WorkflowHttpFields.vue';
import WorkflowKeyValueRows from '../../src/platform/automations/views/WorkflowKeyValueRows.vue';
import WorkflowValue from '../../src/platform/automations/views/WorkflowValue.vue';
import {
  httpFieldEntries,
  httpEntriesError,
} from '../../src/platform/automations/application/http-fields';
import type { HttpFieldEntry } from '../../src/platform/automations/application/http-fields';

const mounted: VueWrapper[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function editor(initial: Record<string, unknown>) {
  const config = ref(initial);
  const view = shallowMount(WorkflowHttpFields, {
    props: {
      config: config.value,
      sources: [],
      onChange: (value) => {
        config.value = value;
        void view.setProps({ config: value });
      },
    },
  });
  mounted.push(view);
  const mode = async (value: string) => {
    view
      .findAllComponents(USelect)
      .find((select) => select.attributes('aria-label') === 'Способ задания тела')!
      .vm.$emit('update:modelValue', value);
    await flushPromises();
  };
  return { config, view, mode };
}

it('keeps independent JSON and row drafts, including dynamic keys, through mode switches', async () => {
  const entries = [
    { key: { $expr: 'trigger.name' }, value: false },
    { key: 'zero', value: 0 },
    { key: 'empty', value: null },
  ];
  const { config, view, mode } = editor({ url: 'https://example.test', bodyEntries: entries });
  await mode('json');
  view
    .findAllComponents(WorkflowValue)
    .find((value) => value.props('label') === 'Тело JSON')!
    .vm.$emit('update:modelValue', { manual: false });
  await flushPromises();
  await mode('rows');
  expect(config.value['bodyEntries']).toEqual(entries);
  expect(config.value).not.toHaveProperty('body');
  await mode('json');
  expect(config.value['body']).toEqual({ manual: false });
  expect(config.value).not.toHaveProperty('bodyEntries');
});

it('retains edited rows rather than regenerating them from an older JSON draft', async () => {
  const { config, view, mode } = editor({ body: { count: 1 }, headers: { 'X-App': 'keep' } });
  await mode('rows');
  const rows = view
    .findAllComponents(WorkflowKeyValueRows)
    .find((value) => !value.props('headers'))!;
  const edited = [
    { key: 'count', value: 2 },
    { key: 'flag', value: false },
  ];
  rows.vm.$emit('update:modelValue', edited);
  await flushPromises();
  await mode('json');
  await mode('rows');
  expect(config.value['bodyEntries']).toEqual(edited);
  expect(config.value['headers']).toEqual({ 'X-App': 'keep' });
});

it.each([false, 0, 'literal {{ untouched }}'])(
  'preserves %j JSON bodies while the no-body mode omits them',
  async (body) => {
    const { config, mode } = editor({ body });
    await mode('none');
    expect(config.value).not.toHaveProperty('body');
    expect(config.value).not.toHaveProperty('bodyEntries');
    await mode('json');
    expect(config.value['body']).toBe(body);
  },
);

it('deleting one row never clears another row’s invalid expression', async () => {
  const entries = ref<HttpFieldEntry[]>([
    { key: 'first', value: 'valid' },
    { key: 'second', value: { $ref: 'steps.missing.id' } },
  ]);
  const invalid = ref(false);
  const view = mount(
    defineComponent({
      setup: () => () =>
        h(WorkflowKeyValueRows, {
          modelValue: entries.value,
          sources: [],
          label: 'Body',
          'onUpdate:modelValue': (value) => {
            entries.value = value;
          },
          onInvalid: (value) => {
            invalid.value = value;
          },
        }),
    }),
    {
      global: {
        stubs: {
          UButton: { template: '<button><slot /></button>' },
          USelect: true,
          UInput: true,
          UTextarea: true,
          WorkflowExpression: true,
          ErrorState: true,
        },
      },
    },
  );
  mounted.push(view);
  await flushPromises();
  expect(invalid.value).toBe(true);
  await view.get('[aria-label="Удалить поле 1"]').trigger('click');
  await flushPromises();
  expect(entries.value).toEqual([{ key: 'second', value: { $ref: 'steps.missing.id' } }]);
  expect(invalid.value).toBe(true);
});

it('keeps explicit false, zero, null and expression keys in the row contract', () => {
  const rows = [
    { key: { $template: 'X-{{ trigger.name }}' }, value: false },
    { key: 'zero', value: 0 },
    { key: 'empty', value: null },
  ];
  expect(httpFieldEntries(rows)).toEqual(rows);
  expect(httpFieldEntries(undefined)).toEqual([]);
  expect(httpFieldEntries(null)).toBeUndefined();
  expect(
    httpEntriesError(
      [
        { key: 'X-A', value: '' },
        { key: 'x-a', value: '' },
      ],
      true,
    ),
  ).toContain('уже используется');
  expect(
    httpEntriesError(
      [
        { key: 'X-A', value: '' },
        { key: 'x-a', value: '' },
      ],
      false,
    ),
  ).toBeUndefined();
});

it('renders each HTTP pair as two direct fields with placeholders and a remove button', async () => {
  const view = mount(WorkflowKeyValueRows, {
    props: {
      modelValue: [{ key: 'X-Trace', value: '' }],
      sources: [],
      headers: true,
      label: 'Поля заголовков',
    },
    global: { stubs: { UButton: { template: '<button><slot /></button>' } } },
  });
  mounted.push(view);
  expect(view.findAll('[role="combobox"]')).toHaveLength(0);
  expect(view.get<HTMLTextAreaElement>('textarea[placeholder="Ключ"]').element.value).toBe(
    'X-Trace',
  );
  expect(view.get<HTMLTextAreaElement>('textarea[placeholder="Значение"]').element.value).toBe('');
  expect(view.find('.http-field-row > .workflow-value > span').exists()).toBe(false);
  await view.get('textarea[placeholder="Значение"]').setValue('trace');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([[{ key: 'X-Trace', value: 'trace' }]]);
  await view.get('textarea[placeholder="Ключ"]').setValue('');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([[{ key: '', value: '' }]]);
  expect(view.find('button[aria-label="Удалить поле 1"]').exists()).toBe(true);
});
