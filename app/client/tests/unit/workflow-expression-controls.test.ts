// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Editor } from '@tiptap/vue-3';
import { documentPosition, expressionSource } from '@core/ui/expression-document';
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
const expressionSurface = (view: VueWrapper) => view.get<HTMLElement>('.expression-document');
function state(view: VueWrapper) {
  return Reflect.get(expressionSurface(view).element, 'editor') as Editor;
}
function selection(view: VueWrapper, offset: number) {
  const editor = state(view);
  editor.commands.setTextSelection(documentPosition(editor.state.doc, offset));
}
async function editExpression(view: VueWrapper, value: string) {
  await flushPromises();
  const editor = state(view);
  const { state: current, view: surface } = editor;
  surface.dispatch(
    current.tr.replaceWith(1, current.doc.content.size - 1, current.schema.text(value)),
  );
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
  const tag = view.get('.expression-inline-tag button');
  expect(tag.text()).toBe('Запись');
  expect(tag.attributes('title')).toBe('Пользователь → Запись');
  expect(expressionSource(state(view).state.doc)).toBe('{{ ref("steps.read-user.id") }}');
  expect(
    view.get('.expression-input').find('button[aria-label="Значение: выражение"]').exists(),
  ).toBe(true);
});

it('retains the saved expression version during edits and uses version 2 for newly enabled fx', async () => {
  const legacy = editor({ $expr: '1 / null' });
  const modern = editor({ $expr: { source: '{{ 1 / null }}', version: 2 } });
  const fresh = editor('Untouched literal');
  await flushPromises();
  expect(expressionSource(state(modern.view).state.doc)).toBe('{{ 1 / null }}');
  expect(modern.view.findComponent(WorkflowValue).emitted('update:modelValue')).toBeUndefined();
  expect(legacy.view.findComponent(WorkflowValue).emitted('update:modelValue')).toBeUndefined();
  await editExpression(legacy.view, '{{ 2 + null }}');
  await editExpression(modern.view, 'Updated {{ 2 + null }}');
  expect(legacy.value.value).toEqual({ $expr: '2 + null' });
  expect(modern.value.value).toEqual({
    $template: { source: 'Updated {{ 2 + null }}', version: 2 },
  });
  await fresh.view.get('button[aria-label="Значение: выражение"]').trigger('click');
  await editExpression(fresh.view, '{{ 2 + null }}');
  expect(fresh.value.value).toEqual({ $expr: { source: '2 + null', version: 2 } });
});

it('allows typed null operands in version 2 numeric operations', async () => {
  const { view, invalid } = editor(
    { $expr: { source: 'null + 2', version: 2 } },
    { kind: 'integer' },
  );
  await flushPromises();
  expect(invalid.value).toBe(false);
  await editExpression(view, '{{ -null + null - 1 }}');
  expect(invalid.value).toBe(false);
  await editExpression(view, '{{ true + null }}');
  expect(invalid.value).toBe(true);
});

it('removes just the focused tag with Backspace and returns focus to the expression', async () => {
  const { view, value } = editor({
    $template: 'Заказ {{ trigger.name }} на {{ trigger.price }}.',
  });
  await flushPromises();
  const tag = view.get('.expression-inline-tag');
  expect(tag.findAll('button')).toHaveLength(1);
  expect(tag.find('input, [data-slot="itemDelete"]').exists()).toBe(false);
  const label = tag.get('[data-slot="item"] > button');
  expect(label.get('[data-slot="itemText"]').text()).toBe('Название');
  await label.trigger('keydown', { key: 'Backspace' });
  expect(value.value).toEqual({ $template: 'Заказ  на {{ trigger.price }}.' });
  expect(view.findAll('.expression-inline-tag')).toHaveLength(1);
  expect(rendered().find('[role="dialog"]').exists()).toBe(false);
  expect(document.activeElement).toBe(expressionSurface(view).element);
});

it('shows a completed text block as one tag without changing the saved literal or delimiters', async () => {
  const saved = { $template: { source: 'Текст {{ "закрыть }}" }}!', version: 2 } };
  const { view, value } = editor(saved);
  await flushPromises();
  const tag = view.get('.expression-inline-tag button');
  expect(tag.text()).toBe('"закрыть }}"');
  expect(expressionSurface(view).text()).toBe('Текст "закрыть }}"!');
  expect(expressionSource(state(view).state.doc)).toBe(saved.$template.source);
  expect(value.value).toEqual(saved);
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
  expect(value.value).toEqual({ $template: { source: 'Привет, {{ trigger.name }}!', version: 2 } });
  await editExpression(view, '{{ trigger.price + 100 }}');
  expect(value.value).toEqual({ $expr: { source: 'trigger.price + 100', version: 2 } });
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toBe('Привет, {{ trigger.name }}!');
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toEqual({ $expr: { source: 'trigger.price + 100', version: 2 } });
});

it('starts a decimal expression from the exact stored digits without converting them to a JavaScript number', async () => {
  const { view, value, invalid } = editor('12345678901234567890.10', { kind: 'decimal' });
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toEqual({ $expr: { source: '12345678901234567890.10', version: 2 } });
  expect(invalid.value).toBe(false);
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  expect(value.value).toBe('12345678901234567890.10');
});

it('inserts a searched source at the saved caret and uses ref for hyphenated step IDs', async () => {
  const { view, value } = editor({ $template: 'Кому:  конец' });
  await flushPromises();
  const area = expressionSurface(view);
  area.element.focus();
  selection(view, 6);
  await view.get('button[aria-label="Значение: вставить поле"]').trigger('click');
  await flushPromises();
  await rendered().get('input[aria-label="Поиск поля или результата"]').setValue('Пользователь');
  await rendered().get('[data-source="steps.read-user.id"]').trigger('click');
  expect(value.value).toEqual({ $template: 'Кому: {{ ref("steps.read-user.id") }} конец' });
  expect(document.activeElement).toBe(area.element);
});

it('completes a field with the keyboard without replacing the surrounding template', async () => {
  const { view, value, invalid } = editor({ $template: 'Имя: {{ trigger.na }}.' });
  await flushPromises();
  const area = expressionSurface(view);
  area.element.focus();
  selection(view, 18);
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
  expect(view.find('[data-slot="error"]').exists()).toBe(false);
  await flushPromises();
  await expressionSurface(view).trigger('blur');
  expect(view.find('[data-slot="error"]').exists()).toBe(false);
  attempted.value = true;
  await flushPromises();
  expect(view.get('[data-slot="error"]').text()).toContain('Тип результата');
  await editExpression(view, '{{ ref("steps.read-user.id") }}');
  expect(invalid.value).toBe(false);
  await editExpression(view, '{{ trigger.price + }}');
  expect(invalid.value).toBe(true);
  expect(value.value).toEqual({ $expr: 'trigger.price +' });
  expect(expressionSource(state(view).state.doc)).toBe('{{ trigger.price + }}');
});

it('limits both the source picker and keyboard suggestions to compatible User results', async () => {
  const { view, value } = editor(null, { kind: 'record_id', objects: ['User'] });
  await view.get('button[aria-label="Значение: выражение"]').trigger('click');
  await flushPromises();
  await view.get('button[aria-label="Значение: вставить поле"]').trigger('click');
  await flushPromises();
  expect(rendered().find('[data-source="steps.read-company.id"]').exists()).toBe(false);
  expect(rendered().find('[data-source="trigger.price"]').exists()).toBe(false);
  await rendered().get('input[aria-label="Поиск поля или результата"]').setValue('Пользователь');
  await rendered().get('[data-source="steps.read-user.id"]').trigger('click');
  await flushPromises();
  expect(value.value).toEqual({ $expr: { source: 'ref("steps.read-user.id")', version: 2 } });
  const area = expressionSurface(view);
  await editExpression(view, '{{  }}');
  selection(view, 3);
  await area.trigger('keydown', { code: 'Space', key: ' ', ctrlKey: true });
  await flushPromises();
  expect(rendered().get('[role="listbox"]').text()).toContain('Пользователь → Запись');
  expect(rendered().get('[role="listbox"]').text()).not.toContain('Компания → Запись');
  expect(rendered().get('[role="listbox"]').text()).not.toContain('Стоимость');
});
