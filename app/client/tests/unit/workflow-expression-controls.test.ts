// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import WorkflowValue from '@platform/automations/views/WorkflowValue.vue';
import { workflowValidationAttemptKey } from '@platform/automations/application/workflow-validation';
import type {
  ReferenceOption,
  ValueType,
} from '@platform/automations/application/reference-options';

vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));

const sources: ReferenceOption[] = [
  { value: 'trigger.name', label: 'Триггер → Название', type: { kind: 'short_text' } },
  { value: 'trigger.price', label: 'Триггер → Стоимость', type: { kind: 'decimal' } },
  {
    value: 'steps.read-user.id',
    label: 'Пользователь → Запись',
    type: { kind: 'record_id', objects: ['User'] },
  },
  {
    value: 'steps.read-company.id',
    label: 'Компания → Запись',
    type: { kind: 'record_id', objects: ['Company'] },
  },
];
const views: VueWrapper[] = [];
afterEach(async () => {
  views.splice(0).forEach((view) => view.unmount());
  await flushPromises();
});

const rendered = () => new DOMWrapper(document.body);

function editor(initial: unknown, expected?: ValueType) {
  const value = ref(initial);
  const invalid = ref(false);
  const attempted = ref(false);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  void router.push('/');
  const view = mount(
    defineComponent({
      setup: () => () =>
        h(WorkflowValue, {
          modelValue: value.value,
          label: 'Значение',
          sources,
          expected,
          'onUpdate:modelValue': (next: unknown) => {
            value.value = next;
          },
          onInvalid: (next: boolean) => {
            invalid.value = next;
          },
        }),
    }),
    {
      attachTo: document.body,
      global: {
        plugins: [router],
        provide: { [workflowValidationAttemptKey as symbol]: attempted },
      },
    },
  );
  views.push(view);
  return { view, value, invalid, attempted };
}

it('opens a saved reference in the single fx field without rewriting it or showing a second selector', async () => {
  const saved = { $ref: 'steps.read-user.id' };
  const { view, value } = editor(saved, { kind: 'record_id', objects: ['User'] });
  await flushPromises();
  expect(value.value).toEqual(saved);
  expect(view.findComponent(WorkflowValue).emitted('update:modelValue')).toBeUndefined();
  expect(view.findAll('[role="combobox"]')).toHaveLength(0);
  expect(view.get('[role="list"]').text()).toContain('Пользователь → Запись');
  await view.get('textarea').trigger('focus');
  expect(view.get('textarea').element.value).toBe('{{ ref("steps.read-user.id") }}');
  expect(view.get('textarea').attributes('rows')).toBe('1');
  expect(
    view.get('.field-segments').find('button[aria-label="Значение: выражение"]').exists(),
  ).toBe(true);
});

it('edits a literal directly without the obsolete value type menu', async () => {
  const { view } = editor('Текст');
  expect(view.findAll('[role="combobox"]')).toHaveLength(0);
  expect(view.get<HTMLTextAreaElement>('textarea[aria-label="Значение"]').element.value).toBe(
    'Текст',
  );
});

it('keeps a saved null untouched and allows typing directly into its empty field', async () => {
  const { view, value } = editor(null);
  expect(view.findComponent(WorkflowValue).emitted('update:modelValue')).toBeUndefined();
  expect(view.get<HTMLTextAreaElement>('textarea[aria-label="Значение"]').element.value).toBe('');
  await view.get('textarea[aria-label="Значение"]').setValue('text');
  expect(value.value).toBe('text');
  await view.get('textarea[aria-label="Значение"]').setValue('');
  expect(value.value).toBe('');
});

it('keeps brace text literal until fx is enabled and preserves both drafts when toggled', async () => {
  const { view, value } = editor('Привет, {{ trigger.name }}!');
  expect(value.value).toBe('Привет, {{ trigger.name }}!');
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toEqual({ $template: 'Привет, {{ trigger.name }}!' });
  await view.get('textarea').setValue('{{ trigger.price + 100 }}');
  expect(value.value).toEqual({ $expr: 'trigger.price + 100' });
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toBe('Привет, {{ trigger.name }}!');
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toEqual({ $expr: 'trigger.price + 100' });
});

it('starts a decimal expression from the exact stored digits without converting them to a JavaScript number', async () => {
  const { view, value, invalid } = editor('12345678901234567890.10', { kind: 'decimal' });
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toEqual({ $expr: '12345678901234567890.10' });
  expect(invalid.value).toBe(false);
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toBe('12345678901234567890.10');
});

it('inserts a searched source at the saved caret and uses ref for hyphenated step IDs', async () => {
  const { view, value } = editor({ $template: 'Кому:  конец' });
  const area = view.get('textarea');
  area.element.focus();
  area.element.setSelectionRange(6, 6);
  await area.trigger('select');
  await view.get('button[aria-label="Значение: вставить поле"]').trigger('click');
  await flushPromises();
  await rendered().get('input[aria-label="Поиск поля или результата"]').setValue('Пользователь');
  await rendered().get('button[data-source="steps.read-user.id"]').trigger('click');
  expect(value.value).toEqual({ $template: 'Кому: {{ ref("steps.read-user.id") }} конец' });
  expect(document.activeElement).toBe(area.element);
});

it('completes a field with the keyboard without replacing the surrounding template', async () => {
  const { view, value, invalid } = editor({ $template: 'Имя: {{ trigger.na }}.' });
  const area = view.get('textarea');
  area.element.focus();
  area.element.setSelectionRange(18, 18);
  await area.trigger('keydown', { code: 'Space', key: ' ', ctrlKey: true });
  await flushPromises();
  expect(rendered().get('[role="listbox"]').text()).toContain('Название');
  await area.trigger('keydown', { key: 'Enter' });
  expect(value.value).toEqual({ $template: 'Имя: {{ trigger.name }}.' });
  expect(invalid.value).toBe(false);
});

it('counts invalid expressions immediately but displays errors only after Save or Publish is attempted', async () => {
  const { view, value, invalid, attempted } = editor(
    { $expr: 'ref("steps.read-company.id")' },
    { kind: 'record_id', objects: ['User'] },
  );
  expect(invalid.value).toBe(true);
  expect(view.find('[role="alert"]').exists()).toBe(false);
  await view.get('textarea').trigger('blur');
  expect(view.find('[role="alert"]').exists()).toBe(false);
  attempted.value = true;
  await flushPromises();
  expect(view.get('[role="alert"]').text()).toContain('Тип результата');
  await view.get('textarea').setValue('{{ ref("steps.read-user.id") }}');
  expect(invalid.value).toBe(false);
  await view.get('textarea').setValue('{{ trigger.price + }}');
  expect(invalid.value).toBe(true);
  expect(value.value).toEqual({ $expr: 'trigger.price +' });
  expect(view.get('textarea').element.value).toBe('{{ trigger.price + }}');
});

it('limits both the source picker and keyboard suggestions to compatible User results', async () => {
  const { view, value } = editor(null, { kind: 'record_id', objects: ['User'] });
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  await view.get('button[aria-label="Значение: вставить поле"]').trigger('click');
  await flushPromises();
  expect(rendered().find('button[data-source="steps.read-company.id"]').exists()).toBe(false);
  expect(rendered().find('button[data-source="trigger.price"]').exists()).toBe(false);
  await rendered()
    .findAll('button')
    .find((button) => button.text() === 'Пользователь')!
    .trigger('click');
  await rendered().get('button[data-source="steps.read-user.id"]').trigger('click');
  await flushPromises();
  expect(value.value).toEqual({ $expr: 'ref("steps.read-user.id")' });
  const area = view.get('textarea');
  await area.setValue('{{  }}');
  area.element.setSelectionRange(3, 3);
  await area.trigger('keydown', { code: 'Space', key: ' ', ctrlKey: true });
  await flushPromises();
  expect(rendered().get('[role="listbox"]').text()).toContain('Пользователь → Запись');
  expect(rendered().get('[role="listbox"]').text()).not.toContain('Компания → Запись');
  expect(rendered().get('[role="listbox"]').text()).not.toContain('Стоимость');
});
