// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Editor } from '@tiptap/vue-3';
import { expressionSource } from '@core/ui/expression-document';
import DateEditor from '@core/fields/views/DateEditor.vue';
import { field, object, runtime } from './fixtures';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import { fieldsPort, metadataPort, recordsPort } from '@core/runtime/ports';
import WorkflowValue from '@platform/automations/views/WorkflowValue.vue';
import WorkflowServiceField from '@platform/automations/views/WorkflowServiceField.vue';
import WorkflowNodeConfig from '@platform/automations/views/WorkflowNodeConfig.vue';
import WorkflowTimerSettings from '@platform/automations/views/WorkflowTimerSettings.vue';
import WorkflowWebhookSettings from '@platform/automations/views/WorkflowWebhookSettings.vue';
import WorkflowTriggerSettings from '@platform/automations/views/WorkflowTriggerSettings.vue';
import WorkflowActionSettings from '@platform/automations/views/WorkflowActionSettings.vue';
import WorkflowActorPicker from '@platform/automations/views/WorkflowActorPicker.vue';
import WorkflowRecordSelector from '@platform/automations/views/WorkflowRecordSelector.vue';
import WorkflowRecordValue from '@platform/automations/views/WorkflowRecordValue.vue';
import { workflowActorsPort, workflowsPort } from '@platform/automations/ports';
import type { WorkflowNode } from '@platform/automations/application/graph';
import type { WorkflowDefinition } from '@platform/automations/application/workflows-api';
import type { HumanField } from '@platform/automations/application/human-tasks-api';
import type { RecordEnvelope } from '@core/records/contracts';
import { ApiError } from '@core/http/errors';
import { workflowValidationAttemptKey } from '@platform/automations/application/workflow-validation';

const userId = '00000000-0000-4000-8000-000000000001';
const otherId = '00000000-0000-4000-8000-000000000002';
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
    locale: ref('ru'),
    timeZone: ref('Europe/Moscow'),
  }),
}));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ user: ref({ id: '00000000-0000-4000-8000-000000000001' }) }),
}));
const notificationError = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: notificationError }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
const cleanup: (() => void)[] = [];
function ignoreSynchronousSelectionChange(event: Event) {
  // Happy DOM delivers selection changes synchronously inside editor transactions.
  event.stopImmediatePropagation();
}
beforeEach(() => {
  document.addEventListener('selectionchange', ignoreSynchronousSelectionChange, true);
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) close();
  document.removeEventListener('selectionchange', ignoreSynchronousSelectionChange, true);
  await flushPromises();
  notificationError.mockClear();
});
function user(id: string, name: string, blocked = false): RecordEnvelope {
  return {
    id,
    objectKey: 'User',
    version: 1,
    createdAt: '2026-10-15T00:00:00Z',
    updatedAt: '2026-10-15T00:00:00Z',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    values: { displayName: name, blockedAt: blocked ? '2026-10-15T00:00:00Z' : null },
  };
}
function global(provide: Record<symbol, unknown> = {}) {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  void router.push('/');
  cleanup.push(() => cache.clear());
  cleanup.push(() => router.options.history.destroy());
  return {
    plugins: [router, [VueQueryPlugin, { queryClient: cache }] as [typeof VueQueryPlugin, object]],
    provide: {
      [workflowActorsPort as symbol]: { list: async () => [], get: async () => user(userId, 'Me') },
      [workflowsPort as symbol]: { actions: async () => ({ items: [] }) },
      [fieldsPort as symbol]: runtime,
      ...provide,
    },
  };
}
function keep(view: VueWrapper) {
  cleanup.push(() => view.unmount());
  return view;
}
async function select(view: VueWrapper, label: string, itemLabel: string) {
  const selector = `[role="combobox"][aria-label="${label}"]`;
  const trigger = view.get<HTMLElement>(selector).element;
  trigger.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
  );
  const item = () => {
    const dropdown = document.getElementById(trigger.getAttribute('aria-controls') ?? '');
    return Array.from(dropdown?.querySelectorAll('[role="option"]') ?? []).find(
      (option) => option.textContent?.trim() === itemLabel,
    );
  };
  await expect.poll(item, { message: `option ${itemLabel}` }).toBeDefined();
  item()!.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
  await expect.poll(() => trigger.getAttribute('aria-expanded')).not.toBe('true');
}
async function insertSource(view: VueWrapper, label: string, path: string) {
  await flushPromises();
  await view.get(`button[aria-label="${label}: вставить поле"]`).trigger('click');
  await flushPromises();
  const body = new DOMWrapper(document.body);
  await body.get('.expression-catalog input[type="search"]').setValue(path);
  await body.get(`[data-source="${path}"]`).trigger('click');
  await flushPromises();
}
function expressionSurface(view: VueWrapper, label: string) {
  return view.get<HTMLElement>(`[role="textbox"][aria-label="${label}: текст выражения"]`);
}
function expressionEditor(view: VueWrapper, label: string) {
  return Reflect.get(expressionSurface(view, label).element, 'editor') as Editor;
}
async function readExpression(view: VueWrapper, label: string) {
  await flushPromises();
  return expressionSource(expressionEditor(view, label).state.doc);
}
async function editExpression(view: VueWrapper, label: string, insert: string) {
  await flushPromises();
  const { state, view: target } = expressionEditor(view, label);
  target.dispatch(state.tr.replaceWith(1, state.doc.content.size - 1, state.schema.text(insert)));
  await flushPromises();
}

it('retains typed zero, false and null without a separate literal type selector', async () => {
  const value = ref<unknown>(0);
  const view = keep(
    mount(
      defineComponent({
        setup: () => () =>
          h(WorkflowValue, {
            modelValue: value.value,
            label: 'Input',
            sources: [{ value: 'steps.read.count', label: 'Count', type: { kind: 'integer' } }],
            'onUpdate:modelValue': (next: unknown) => {
              value.value = next;
            },
          }),
      }),
      { attachTo: document.body, global: global() },
    ),
  );
  expect(view.find('[aria-label="Input: тип значения"]').exists()).toBe(false);
  expect(value.value).toBe(0);
  await view.get('input[inputmode="decimal"], input[inputmode="numeric"]').setValue('12.5');
  expect(value.value).toBe(12.5);
  await view.get('input[inputmode="decimal"], input[inputmode="numeric"]').setValue('');
  expect(value.value).toBeNull();
  expect(view.find('input[inputmode="decimal"], input[inputmode="numeric"]').exists()).toBe(true);
  await view.get('input[inputmode="decimal"], input[inputmode="numeric"]').setValue('0');
  expect(value.value).toBe(0);
  value.value = false;
  await flushPromises();
  expect(value.value).toBe(false);
  await select(view, 'Input', 'Да');
  expect(value.value).toBe(true);
  await select(view, 'Input', 'Нет');
  expect(value.value).toBe(false);
  await view.get('[role="combobox"][aria-label="Input"]').trigger('keydown', { key: 'Delete' });
  expect(value.value).toBeNull();
  expect(view.find('[role="combobox"][aria-label="Input"]').exists()).toBe(true);
  await select(view, 'Input', 'Нет');
  expect(value.value).toBe(false);
  await view.get('button[aria-label="Input: выражение"]').trigger('click');
  await insertSource(view, 'Input', 'steps.read.count');
  expect(value.value).toEqual({ $expr: { source: 'steps.read.count', version: 2 } });
  expect(await readExpression(view, 'Input')).toBe('{{ steps.read.count }}');
});

it('opens legacy record references in fx and changes them through the compatible field picker', async () => {
  const sources = [
    { value: 'steps.one.id', label: 'One', type: { kind: 'record_id', objects: ['WorkItem'] } },
    { value: 'steps.two.id', label: 'Two', type: { kind: 'record_id', objects: ['WorkItem'] } },
    { value: 'steps.other.id', label: 'Other', type: { kind: 'record_id', objects: ['Other'] } },
  ];
  const view = keep(
    mount(WorkflowRecordSelector, {
      attachTo: document.body,
      global: global(),
      props: {
        modelValue: { $ref: 'steps.one.id' },
        objectKey: 'WorkItem',
        sources,
        label: 'Record',
      },
    }),
  );
  expect(view.emitted('update:modelValue')).toBeUndefined();
  await insertSource(view, 'Record', 'steps.two.id');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([{ $expr: 'steps.two.id' }]);
});

it('keeps mapped field values and compatible references in the existing field adapter', async () => {
  const view = keep(
    mount(WorkflowRecordValue, {
      attachTo: document.body,
      global: global(),
      props: {
        modelValue: { $ref: 'steps.read.count' },
        field: field('quantity', 'integer'),
        object: object([field('quantity', 'integer')]),
        sources: [
          { value: 'steps.read.count', label: 'Count', type: { kind: 'integer' } },
          { value: 'steps.read.number', label: 'Number', type: { kind: 'integer' } },
        ],
      },
    }),
  );
  await insertSource(view, 'quantity', 'steps.read.number');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([{ $expr: 'steps.read.number' }]);
});

it('edits an arithmetic field expression through the shared fx control without coercing it to a literal', async () => {
  const view = keep(
    mount(WorkflowRecordValue, {
      attachTo: document.body,
      global: global(),
      props: {
        modelValue: { $expr: 'trigger.price + 100' },
        field: field('price', 'decimal'),
        object: object([field('price', 'decimal')]),
        sources: [{ value: 'trigger.price', label: 'Стоимость', type: { kind: 'decimal' } }],
      },
    }),
  );
  expect(await readExpression(view, 'price')).toBe('{{ trigger.price + 100 }}');
  await editExpression(view, 'price', '{{ trigger.price * 2 }}');
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([{ $expr: 'trigger.price * 2' }]);
  expect(view.emitted('invalid')?.at(-1)).toEqual([false]);
});

it('clears a failed literal edit when switching the typed field to a valid expression', async () => {
  const value = ref<unknown>(1);
  const invalid = ref(false);
  const quantity = field('quantity', 'integer');
  const view = keep(
    mount(
      defineComponent({
        setup: () => () =>
          h(WorkflowRecordValue, {
            modelValue: value.value,
            field: quantity,
            object: object([quantity]),
            sources: [],
            'onUpdate:modelValue': (next: unknown) => {
              value.value = next;
            },
            onInvalid: (next: boolean) => {
              invalid.value = next;
            },
          }),
      }),
      { attachTo: document.body, global: global({ [fieldsPort as symbol]: createFieldRuntime() }) },
    ),
  );
  await view.get('input[aria-label="quantity"]').setValue('-');
  expect(invalid.value).toBe(true);
  expect(value.value).toBe(1);
  await view.get('button[aria-label="quantity: выражение"]').trigger('click');
  expect(value.value).toEqual({ $expr: { source: '1', version: 2 } });
  expect(invalid.value).toBe(false);
});

it('retains a typed record expression in the ordinary record selector', async () => {
  const view = keep(
    mount(WorkflowRecordSelector, {
      attachTo: document.body,
      global: global({
        [metadataPort as symbol]: { object: async () => ({ ...object(), key: 'User' }) },
        [recordsPort as symbol]: { labels: async () => ({ items: [] }) },
      }),
      props: {
        modelValue: { $expr: 'ref("steps.read-user.id")' },
        objectKey: 'User',
        label: 'Исполнитель',
        sources: [
          {
            value: 'steps.read-user.id',
            label: 'Пользователь',
            type: { kind: 'record_id', objects: ['User'] },
          },
        ],
      },
    }),
  );
  expect(await readExpression(view, 'Исполнитель')).toBe('{{ ref("steps.read-user.id") }}');
  expect(view.emitted('update:modelValue')).toBeUndefined();
  expect(view.emitted('invalid')?.at(-1)).toEqual([false]);
});

it('binds a human task assignee to a typed previous User result without losing the static actor picker', async () => {
  const source: WorkflowNode = {
    id: 'read-user',
    kind: 'read',
    label: 'Пользователь',
    position: { x: 0, y: 0 },
    config: { objectKey: 'User', recordId: userId },
  };
  const node: WorkflowNode = {
    id: 'human',
    kind: 'approval',
    label: 'Согласование',
    position: { x: 0, y: 0 },
    config: { title: 'Задание', assigneeId: { $expr: 'ref("steps.read-user.id")' }, fields: [] },
  };
  const view = keep(
    mount(WorkflowNodeConfig, {
      attachTo: document.body,
      global: global(),
      props: { node, sources: [source], objects: [{ ...object(), key: 'User' }], nested: false },
    }),
  );
  const label = 'Кому отправить задание';
  expect(await readExpression(view, label)).toBe('{{ ref("steps.read-user.id") }}');
  await editExpression(view, label, '{{ coalesce(ref("steps.read-user.id"), null) }}');
  expect(view.emitted('change')?.at(-1)?.[0]).toMatchObject({
    assigneeId: { $expr: 'coalesce(ref("steps.read-user.id"), null)' },
    title: 'Задание',
  });
  await view.get('button[aria-label="Кому отправить задание: выражение"]').trigger('click');
  expect(view.emitted('change')?.at(-1)?.[0]).toMatchObject({ assigneeId: null });
});

it('preserves computed read pagination as expressions rather than converting bindings into NaN', async () => {
  const node: WorkflowNode = {
    id: 'read',
    kind: 'read',
    label: 'Чтение',
    position: { x: 0, y: 0 },
    config: {
      objectKey: 'WorkItem',
      recordId: { $ref: 'input.recordId' },
      limit: { $expr: 'trigger.quantity + 10' },
      offset: { $expr: 'trigger.quantity * 2' },
    },
  };
  const view = keep(
    mount(WorkflowNodeConfig, {
      attachTo: document.body,
      global: global(),
      props: {
        node,
        sources: [],
        objects: [object([field('quantity', 'integer')])],
        nested: false,
        trigger: { kind: 'create', object_key: 'WorkItem', config: {} },
      },
    }),
  );
  expect(await readExpression(view, 'Максимум записей')).toBe('{{ trigger.quantity + 10 }}');
  await editExpression(view, 'Пропустить записей', '{{ trigger.quantity * 3 }}');
  expect(view.emitted('change')?.at(-1)?.[0]).toMatchObject({
    offset: { $expr: 'trigger.quantity * 3' },
    limit: { $expr: 'trigger.quantity + 10' },
  });
});

it('uses the common temporal control and zone conversion while retaining invalid schedule input', async () => {
  const attempted = ref(false);
  const trigger = ref<WorkflowDefinition['trigger']>({
    kind: 'schedule',
    object_key: null,
    config: {
      enabled: false,
      timer: { actorId: userId, startAt: '2026-10-15T09:30:00Z', intervalSeconds: 600 },
    },
  });
  const invalid = vi.fn();
  const view = keep(
    mount(
      defineComponent({
        setup: () => () =>
          h(WorkflowTimerSettings, {
            trigger: trigger.value,
            objects: [],
            onInvalid: invalid,
            onChange: (next: WorkflowDefinition['trigger']) => {
              trigger.value = next;
            },
          }),
      }),
      {
        attachTo: document.body,
        global: global({ [workflowValidationAttemptKey as symbol]: attempted }),
      },
    ),
  );
  await flushPromises();
  const date = view.getComponent(DateEditor);
  expect(date.props('input')).toBe('2026-10-15T12:30:00');
  expect(date.findAll('[data-slot="segment"]').length).toBeGreaterThan(0);
  date.vm.$emit('change', '2026-10-16T14:45:00');
  await flushPromises();
  expect(trigger.value.config['timer']).toMatchObject({
    startAt: '2026-10-16T11:45:00Z',
    intervalSeconds: 600,
    actorId: userId,
  });
  date.vm.$emit('change', '');
  await flushPromises();
  expect(date.props('input')).toBe('');
  expect(invalid).toHaveBeenLastCalledWith(true);
  expect(trigger.value.config['timer']).toMatchObject({ startAt: '2026-10-16T11:45:00Z' });
  expect(notificationError).not.toHaveBeenCalled();
  expect(view.find('[role="alert"]').exists()).toBe(false);
  attempted.value = true;
  await flushPromises();
  expect(view.get('[role="alert"]').text()).toContain('required');
  expect(view.get('[role="group"][aria-label="Первый запуск"]').attributes('aria-invalid')).toBe(
    'true',
  );
  date.vm.$emit('change', '2026-10-17T15:00:00');
  await flushPromises();
  expect(invalid).toHaveBeenLastCalledWith(false);
  await view.get('input[inputmode="decimal"], input[inputmode="numeric"]').setValue('20');
  expect(trigger.value.config['timer']).toMatchObject({ intervalSeconds: 1200 });
  expect(trigger.value.config['enabled']).toBe(false);
});

it('preserves field-date units and timezone offset through the shared inputs', async () => {
  const attempted = ref(false);
  const trigger = ref<WorkflowDefinition['trigger']>({
    kind: 'field_date',
    object_key: 'WorkItem',
    config: {
      timer: {
        actorId: userId,
        fieldKey: 'dueAt',
        offsetSeconds: -120,
        timezoneOffsetMinutes: 180,
      },
    },
  });
  const view = keep(
    mount(
      defineComponent({
        setup: () => () =>
          h(WorkflowTimerSettings, {
            trigger: trigger.value,
            objects: [object([field('dueAt', 'datetime'), field('birthday', 'date')])],
            onChange: (next: WorkflowDefinition['trigger']) => {
              trigger.value = next;
            },
          }),
      }),
      {
        attachTo: document.body,
        global: global({ [workflowValidationAttemptKey as symbol]: attempted }),
      },
    ),
  );
  await select(view, 'Поле даты', 'birthday');
  const inputs = view.findAll('input[inputmode="decimal"], input[inputmode="numeric"]');
  await inputs[0]!.setValue('-10');
  await inputs[1]!.setValue('-60');
  expect(trigger.value.config['timer']).toMatchObject({
    fieldKey: 'birthday',
    offsetSeconds: -600,
    timezoneOffsetMinutes: -60,
    actorId: userId,
  });
  expect(view.findComponent(DateEditor).exists()).toBe(false);
  trigger.value = { ...trigger.value, kind: 'schedule' };
  await flushPromises();
  expect(notificationError).not.toHaveBeenCalled();
  expect(view.find('[role="alert"]').exists()).toBe(false);
  attempted.value = true;
  await flushPromises();
  expect(view.get('[role="alert"]').text()).toContain('required');
});

it.each(['enum', 'multi_enum'] as const)(
  'preserves %s task option identity when renamed and reordered in the shared editor',
  async (kind) => {
    const itemId = crypto.randomUUID();
    const config = ref<Record<string, unknown>>({
      title: 'Task',
      fields: [
        {
          key: 'decision',
          label: 'Decision',
          kind,
          required: true,
          options: [],
          allowedObjects: [],
          config: {
            options: [
              { id: itemId, key: 'accepted', label: 'Accept', color: '#112233' },
              { key: 'reject', label: 'Reject' },
            ],
          },
        },
      ],
    });
    const node = computedNode(config, 'form');
    const view = keep(
      mount(
        defineComponent({
          setup: () => () =>
            h(WorkflowNodeConfig, {
              node: node(),
              sources: [],
              objects: [],
              nested: false,
              onChange: (next) => {
                config.value = next;
              },
            }),
        }),
        { attachTo: document.body, global: global() },
      ),
    );
    const field = () => (config.value['fields'] as HumanField[])[0]!;
    const options = () => field().config['options'] as { id: string; key: string; label: string }[];
    const input = view.get<HTMLInputElement>('input[aria-label="Значение варианта 1"]').element;
    input.value = 'Approved';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await expect
      .poll(() => options()[0])
      .toMatchObject({
        id: itemId,
        key: 'accepted',
        label: 'Approved',
      });
    const handle = view.get('button[aria-label="Переместить вариант 1"]').element;
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await expect.poll(() => options().map((option) => option.key)).toEqual(['reject', 'accepted']);
    expect(options()[1]).toMatchObject({ id: itemId, key: 'accepted', label: 'Approved' });
    expect(field().required).toBe(true);
    expect(view.find('[role="textbox"][aria-label$="текст выражения"]').exists()).toBe(false);
  },
);

function computedNode(config: { value: Record<string, unknown> }, kind: WorkflowNode['kind']) {
  return (): WorkflowNode => ({
    id: 'step',
    kind,
    label: 'Step',
    position: { x: 0, y: 0 },
    config: config.value,
  });
}

it('reports an unavailable mapped field without losing the saved value or removal action', async () => {
  const attempted = ref(false);
  const config = { objectKey: 'WorkItem', values: { missing: 'preserved' } };
  const view = keep(
    mount(WorkflowNodeConfig, {
      props: {
        node: computedNode({ value: config }, 'create')(),
        sources: [],
        objects: [object([field('name')])],
        nested: false,
      },
      global: global({ [workflowValidationAttemptKey as symbol]: attempted }),
    }),
  );
  expect(notificationError).not.toHaveBeenCalled();
  expect(view.text()).not.toContain('Поле недоступно');
  expect(view.getComponent(WorkflowNodeConfig).props('node').config).toEqual(config);
  expect(view.emitted('change')).toBeUndefined();
  attempted.value = true;
  await flushPromises();
  expect(view.get('[role="alert"]').text()).toContain('Поле недоступно');
  await view
    .findAll('button')
    .find((button) => button.text() === 'Убрать поле')!
    .trigger('click');
  expect(view.emitted('change')?.at(-1)).toEqual([{ ...config, values: {} }]);
});

it('adds different fields repeatedly and keeps a nullable default sort in the existing node draft', async () => {
  const config = ref<Record<string, unknown>>({ objectKey: 'WorkItem', values: {}, limit: 25 });
  const kind = ref<WorkflowNode['kind']>('create');
  const node = computedNode(config, 'create');
  const view = keep(
    mount(
      defineComponent({
        setup: () => () =>
          h(WorkflowNodeConfig, {
            node: { ...node(), kind: kind.value },
            sources: [],
            objects: [object([field('name'), field('summary')])],
            nested: false,
            onChange: (next) => {
              config.value = next;
            },
          }),
      }),
      {
        attachTo: document.body,
        global: { ...global(), stubs: { WorkflowRecordValue: true, WorkflowRecordSelector: true } },
      },
    ),
  );
  // Field rendering itself has separate FieldEditor coverage; the node adapter owns selection/draft merge.
  await select(view, 'Добавить поле шага', 'name');
  await select(view, 'Добавить поле шага', 'summary');
  expect(config.value['values']).toEqual({ name: null, summary: null });
  kind.value = 'read';
  await flushPromises();
  await select(view, 'Сортировка шага', 'summary');
  expect(config.value['sortField']).toBe('summary');
  await select(view, 'Сортировка шага', 'По умолчанию');
  expect(config.value['sortField']).toBeNull();
  expect(config.value['limit']).toBe(25);
});

it('retains legacy task choice strings instead of changing their stored value format', async () => {
  const config = ref<Record<string, unknown>>({
    fields: [
      { key: 'legacy', label: 'Legacy', kind: 'choice', required: true, options: ['One', 'Two'] },
    ],
  });
  const node = computedNode(config, 'form');
  const view = keep(
    mount(
      defineComponent({
        setup: () => () =>
          h(WorkflowNodeConfig, {
            node: node(),
            sources: [],
            objects: [],
            nested: false,
            onChange: (next) => {
              config.value = next;
            },
          }),
      }),
      { global: global() },
    ),
  );
  const optionsLabel = view.findAll('label').find((label) => label.text().startsWith('Варианты'));
  await view
    .get(`textarea[id="${optionsLabel!.attributes('for')}"]`)
    .setValue('One\nRenamed\nThree');
  expect((config.value['fields'] as HumanField[])[0]!.options).toEqual(['One', 'Renamed', 'Three']);
});

it('retains action configuration and legacy placement semantics when a shared select changes scope', async () => {
  const trigger = ref<WorkflowDefinition['trigger']>({
    kind: 'action',
    object_key: 'WorkItem',
    config: {
      action: {
        key: 'approve',
        label: 'Approve',
        target: 'entity',
        placements: [{ surface: 'list', position: -10 }],
        icon: 'check',
        color: '#112233',
        mode: 'button_api',
      },
    },
  });
  const view = keep(
    mount(
      defineComponent({
        setup: () => () =>
          h(WorkflowActionSettings, {
            trigger: trigger.value,
            objects: [object()],
            onChange: (next) => {
              trigger.value = next;
            },
          }),
      }),
      { attachTo: document.body, global: global() },
    ),
  );
  await select(view, 'Область действия', 'Несколько записей');
  expect(trigger.value.config['action']).toMatchObject({
    key: 'approve',
    label: 'Approve',
    scope: 'selection',
    position: -10,
    icon: 'check',
    color: '#112233',
    mode: 'button_api',
  });
  expect(trigger.value.config['action']).not.toHaveProperty('placements');
});

it('keeps nullable trigger selection and enabled state without serializing UI placeholder values', async () => {
  const trigger = ref<WorkflowDefinition['trigger']>({
    kind: 'action',
    object_key: null,
    config: { enabled: false },
  });
  const actionId = crypto.randomUUID();
  const view = keep(
    mount(
      defineComponent({
        setup: () => () =>
          h(WorkflowTriggerSettings, {
            trigger: trigger.value,
            objects: [object()],
            workflowId: userId,
            onChange: (next) => {
              trigger.value = next;
            },
          }),
      }),
      {
        attachTo: document.body,
        global: global({
          [workflowsPort as symbol]: {
            actions: async () => ({
              items: [{ id: actionId, definition: { label: 'Run now', object_key: 'WorkItem' } }],
            }),
          },
        }),
      },
    ),
  );
  await select(view, 'Экшен триггера', 'Run now · WorkItem');
  expect(trigger.value).toMatchObject({
    object_key: 'WorkItem',
    config: { actionId, enabled: false },
  });
  await select(view, 'Экшен триггера', 'Ручной запуск / API без экшена');
  expect(trigger.value).toEqual({ kind: 'action', object_key: null, config: { enabled: false } });
});

it.each([
  ['delete', 'Удаление в корзину'],
  ['restore', 'Восстановление из корзины'],
  ['purge', 'Окончательное удаление'],
] as const)(
  'offers the distinct %s lifecycle event with ordinary record filters',
  async (kind, label) => {
    const trigger = ref<WorkflowDefinition['trigger']>({
      kind: 'action',
      object_key: null,
      config: { enabled: false },
    });
    const view = keep(
      mount(
        defineComponent({
          setup: () => () =>
            h(WorkflowTriggerSettings, {
              trigger: trigger.value,
              objects: [object()],
              workflowId: userId,
              onChange: (next) => {
                trigger.value = next;
              },
            }),
        }),
        { attachTo: document.body, global: global() },
      ),
    );
    await flushPromises();
    await select(view, 'Триггер', label);
    expect(trigger.value).toEqual({ kind, object_key: null, config: { enabled: false } });
    trigger.value = { ...trigger.value, object_key: 'WorkItem' };
    await flushPromises();
    expect(view.text()).toContain('Фильтры записи');
    expect(view.find('[aria-label="Отслеживаемые поля"]').exists()).toBe(false);
    expect(view.text()).not.toContain('Архивирование');
  },
);

it('uses the existing object and record selectors for restore nodes', async () => {
  const view = keep(
    mount(WorkflowNodeConfig, {
      props: {
        node: {
          id: 'restore',
          kind: 'restore',
          label: 'Restore',
          position: { x: 0, y: 0 },
          config: { objectKey: 'WorkItem', recordId: { $ref: 'input.recordId' } },
        },
        sources: [],
        objects: [object()],
        nested: false,
      },
      global: global(),
    }),
  );
  expect(view.find('[aria-label="Объект шага"]').exists()).toBe(true);
  expect(view.getComponent(WorkflowRecordSelector).props('modelValue')).toEqual({
    $ref: 'input.recordId',
  });
  expect(await readExpression(view, 'Запись')).toBe('{{ input.recordId }}');
});

it('retains historical blocked actors as disabled while using the existing allowed-actor query', async () => {
  const list = vi.fn(async () => [user(otherId, 'Allowed')]);
  const get = vi.fn(async () => user(userId, 'Blocked previous', true));
  const view = keep(
    mount(WorkflowActorPicker, {
      attachTo: document.body,
      props: { modelValue: userId },
      global: global({ [workflowActorsPort as symbol]: { list, get } }),
    }),
  );
  await flushPromises();
  expect(list).toHaveBeenCalledOnce();
  expect(get).toHaveBeenCalledOnce();
  await view.get('button[aria-label="Пользователь"]').trigger('click');
  await flushPromises();
  const blocked = [...document.querySelectorAll('[role="option"]')].find((item) =>
    item.textContent?.includes('Blocked previous'),
  );
  expect(blocked?.hasAttribute('data-disabled')).toBe(true);
  await new DOMWrapper(blocked as HTMLElement).trigger('click');
  expect(view.emitted('update:modelValue')).toBeUndefined();
  const allowed = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
    item.textContent?.includes('Allowed'),
  )!;
  await new DOMWrapper(allowed).trigger('click');
  await flushPromises();
  expect(view.emitted('update:modelValue')?.at(-1)).toEqual([otherId]);
});

it('reports actor lookup failures with their original diagnostics and retries from the notification', async () => {
  const error = new ApiError(503, 'service_unavailable', 'Actor lookup failed', 'actor-request');
  const list = vi.fn().mockRejectedValueOnce(error).mockResolvedValue([]);
  const view = keep(
    mount(WorkflowActorPicker, {
      attachTo: document.body,
      global: global({ [workflowActorsPort as symbol]: { list } }),
    }),
  );
  await vi.waitFor(() => expect(notificationError).toHaveBeenCalled());
  expect(notificationError).toHaveBeenLastCalledWith(error, expect.any(Object));
  expect(view.find('[role="alert"]').exists()).toBe(false);
  expect(view.text()).not.toContain(error.message);
  const retry = notificationError.mock.calls.at(-1)?.[1]?.retry as (() => void) | undefined;
  expect(retry).toBeTypeOf('function');
  retry?.();
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
});

it.each(['schedule', 'field_date', 'webhook'] as const)(
  'shows fixed System authorship for %s without querying selectable execution accounts',
  async (kind) => {
    const list = vi.fn(async () => []);
    const trigger: WorkflowDefinition['trigger'] = {
      kind,
      object_key: 'WorkItem',
      config: { timer: { actorId: otherId, startAt: '2026-10-16T10:00:00Z', fieldKey: 'dueAt' } },
    };
    const globals = global({ [workflowActorsPort as symbol]: { list } });
    const view = keep(
      kind === 'webhook'
        ? mount(WorkflowWebhookSettings, {
            props: { trigger, workflowId: userId },
            global: globals,
          })
        : mount(WorkflowTimerSettings, {
            props: { trigger, objects: [object([field('dueAt', 'date')])] },
            global: globals,
          }),
    );
    await flushPromises();
    expect(view.findComponent(WorkflowActorPicker).exists()).toBe(false);
    expect(view.text()).toContain('workflowSystemExecutor');
    expect(list).not.toHaveBeenCalled();
  },
);

it('reports action catalogue failures through notifications and keeps the retry available', async () => {
  const error = new ApiError(503, 'service_unavailable', 'Actions unavailable', 'actions-request');
  const actions = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ items: [] });
  const view = keep(
    mount(WorkflowTriggerSettings, {
      attachTo: document.body,
      props: {
        trigger: { kind: 'action', object_key: null, config: {} },
        objects: [],
        workflowId: userId,
      },
      global: global({ [workflowsPort as symbol]: { actions } }),
    }),
  );
  await vi.waitFor(() => expect(notificationError).toHaveBeenCalled());
  expect(notificationError).toHaveBeenLastCalledWith(error, expect.any(Object));
  expect(view.find('[role="alert"]').exists()).toBe(false);
  const retry = notificationError.mock.calls.at(-1)?.[1]?.retry as (() => void) | undefined;
  expect(retry).toBeTypeOf('function');
  retry?.();
  await vi.waitFor(() => expect(actions).toHaveBeenCalledTimes(2));
});

it('keeps an unavailable legacy reference and shows its error only after a validation attempt', async () => {
  const attempted = ref(false);
  const view = keep(
    mount(WorkflowRecordValue, {
      attachTo: document.body,
      global: global({ [workflowValidationAttemptKey as symbol]: attempted }),
      props: {
        modelValue: { $ref: 'steps.read.removed' },
        field: field('quantity', 'integer'),
        object: object([field('quantity', 'integer')]),
        sources: [],
      },
    }),
  );
  expect(notificationError).not.toHaveBeenCalled();
  expect(await readExpression(view, 'quantity')).toBe('{{ steps.read.removed }}');
  expect(view.find('[data-slot="error"]').exists()).toBe(false);
  expect(view.emitted('update:modelValue')).toBeUndefined();
  expect(view.emitted('invalid')).toEqual([[true]]);
  attempted.value = true;
  await flushPromises();
  expect(view.get('[data-slot="error"]').text()).toContain('Источник недоступен');
  expect(expressionSurface(view, 'quantity').attributes('aria-invalid')).toBe('true');
  expect(notificationError).not.toHaveBeenCalled();
});

it('publishes a typed hidden field from the workflow editor and selects the returned key', async () => {
  const createServiceField = vi.fn().mockResolvedValue({ field: 'workflowScore' });
  const view = keep(
    mount(WorkflowServiceField, {
      props: { objectKey: 'Task' },
      global: global({ [workflowsPort as symbol]: { createServiceField } }),
    }),
  );
  await view.get('button').trigger('click');
  await view.get('input').setValue('workflowScore');
  await view
    .findAll('button')
    .find((button) => button.text() === 'Опубликовать поле')!
    .trigger('click');
  await flushPromises();
  expect(createServiceField).toHaveBeenCalledWith('Task', 'workflowScore', 'short_text', false);
  expect(view.emitted('created')).toEqual([['workflowScore']]);
});
