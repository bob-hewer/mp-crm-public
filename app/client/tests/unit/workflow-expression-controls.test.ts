// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { EditorView } from '@codemirror/view';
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
function ignoreSynchronousSelectionChange(event: Event) {
  // Happy DOM delivers selection changes synchronously during CodeMirror's update.
  event.stopImmediatePropagation();
}
beforeEach(() => {
  document.addEventListener('selectionchange', ignoreSynchronousSelectionChange, true);
});
afterEach(async () => {
  views.splice(0).forEach((view) => view.unmount());
  document.removeEventListener('selectionchange', ignoreSynchronousSelectionChange, true);
  await flushPromises();
});

const rendered = () => new DOMWrapper(document.body);
const expressionSurface = (view: VueWrapper) => view.get<HTMLElement>('.cm-content');
const state = (view: VueWrapper) =>
  EditorView.findFromDOM(view.get<HTMLElement>('.cm-editor').element)!;
async function editExpression(view: VueWrapper, value: string) {
  const editor = state(view);
  editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  await flushPromises();
}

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
  expect(view.get('.expression-inline-tag').text()).toContain('Пользователь → Запись');
  expect(state(view).state.doc.toString()).toBe('{{ ref("steps.read-user.id") }}');
  expect(
    view.get('.field-segments').find('button[aria-label="Значение: выражение"]').exists(),
  ).toBe(true);
});

it('removes just the selected tag and returns focus to the expression', async () => {
  const { view, value } = editor({
    $template: 'Заказ {{ trigger.name }} на {{ trigger.price }}.',
  });
  await view.get('button[aria-label="Удалить тег Триггер → Название"]').trigger('click');
  expect(value.value).toEqual({ $template: 'Заказ  на {{ trigger.price }}.' });
  expect(view.findAll('.expression-inline-tag')).toHaveLength(1);
  expect(rendered().find('[role="dialog"]').exists()).toBe(false);
  expect(document.activeElement).toBe(expressionSurface(view).element);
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
  await editExpression(view, '{{ trigger.price + 100 }}');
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
  const area = expressionSurface(view);
  area.element.focus();
  state(view).dispatch({ selection: { anchor: 6 } });
  await view.get('button[aria-label="Значение: вставить поле"]').trigger('click');
  await flushPromises();
  await rendered().get('input[aria-label="Поиск поля или результата"]').setValue('Пользователь');
  await rendered().get('button[data-source="steps.read-user.id"]').trigger('click');
  expect(value.value).toEqual({ $template: 'Кому: {{ ref("steps.read-user.id") }} конец' });
  expect(document.activeElement).toBe(area.element);
});

it('completes a field with the keyboard without replacing the surrounding template', async () => {
  const { view, value, invalid } = editor({ $template: 'Имя: {{ trigger.na }}.' });
  const area = expressionSurface(view);
  area.element.focus();
  state(view).dispatch({ selection: { anchor: 18 } });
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
  await expressionSurface(view).trigger('blur');
  expect(view.find('[role="alert"]').exists()).toBe(false);
  attempted.value = true;
  await flushPromises();
  expect(view.get('[role="alert"]').text()).toContain('Тип результата');
  await editExpression(view, '{{ ref("steps.read-user.id") }}');
  expect(invalid.value).toBe(false);
  await editExpression(view, '{{ trigger.price + }}');
  expect(invalid.value).toBe(true);
  expect(value.value).toEqual({ $expr: 'trigger.price +' });
  expect(state(view).state.doc.toString()).toBe('{{ trigger.price + }}');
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
  const area = expressionSurface(view);
  await editExpression(view, '{{  }}');
  state(view).dispatch({ selection: { anchor: 3 } });
  await area.trigger('keydown', { code: 'Space', key: ' ', ctrlKey: true });
  await flushPromises();
  expect(rendered().get('[role="listbox"]').text()).toContain('Пользователь → Запись');
  expect(rendered().get('[role="listbox"]').text()).not.toContain('Компания → Запись');
  expect(rendered().get('[role="listbox"]').text()).not.toContain('Стоимость');
});
