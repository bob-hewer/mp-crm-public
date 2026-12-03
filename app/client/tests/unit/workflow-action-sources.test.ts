// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import WorkflowTriggerSettings from '@platform/automations/views/WorkflowTriggerSettings.vue';
import { workflowsPort } from '@platform/automations/ports';
import {
  referenceOptions,
  expressionSources,
  parentLoopReferences,
  resolveActionTrigger,
} from '@platform/automations/application/reference-options';
import { bindingError } from '@platform/automations/application/workflow-expression';
import type {
  ActionRecord,
  WorkflowDefinition,
} from '@platform/automations/application/workflows-api';
import { object, field } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ user: ref({ id: '00000000-0000-4000-8000-000000000001' }) }),
}));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));

it('offers only typed lists for foreach and distinguishes record and outer-row values', () => {
  const descriptor = object([field('name')]);
  const outer = referenceOptions([], [descriptor], true, undefined, {
    kind: 'json',
    many: true,
    columns: [
      {
        key: 'column_1',
        label: 'Контакты',
        type: { kind: 'relation', many: true, objects: [descriptor.key] },
      },
      { key: 'column_2', label: 'Суффикс', type: { kind: 'short_text' } },
    ],
  });
  expect(expressionSources(outer, { kind: 'array' }).map((s) => s.value)).toEqual([
    'item.column_1',
  ]);
  const inner = referenceOptions(
    [],
    [descriptor],
    true,
    undefined,
    { kind: 'relation', many: true, objects: [descriptor.key] },
    undefined,
    [{ value: 'parent.item.column_2', label: 'Строка → Суффикс', type: { kind: 'short_text' } }],
  );
  expect(
    bindingError({ $expr: 'currentRecord.values.name + parent.item.column_2' }, inner, {
      kind: 'short_text',
    }),
  ).toBeUndefined();
  const inputs = referenceOptions([], [descriptor], false, {
    kind: 'subworkflow',
    object_key: null,
    config: { inputs: [{ name: 'contact', kind: 'record', objectKey: descriptor.key }] },
  });
  expect(
    expressionSources(inputs, { kind: 'record_id', objects: [descriptor.key] }).map((s) => s.value),
  ).toContain('input.contact.id');
});

const select = defineComponent({
  props: {
    modelValue: String,
    items: { type: Array<{ value: string; label: string }>, default: () => [] },
  },
  emits: ['update:modelValue'],
  setup:
    (props, { emit, attrs }) =>
    () =>
      h(
        'select',
        {
          ...attrs,
          value: props.modelValue,
          onChange: (event: Event) =>
            emit('update:modelValue', (event.target as HTMLSelectElement).value),
        },
        props.items.map((item) => h('option', { value: item.value }, item.label)),
      ),
});
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function selectedAction(scope: 'object' | 'record' | 'selection') {
  const actionId = '00000000-0000-4000-8000-000000000010';
  const draft = ref<WorkflowDefinition['trigger']>({
    kind: 'action',
    object_key: null,
    config: {},
  });
  const metadata = object([field('name'), field('completed', 'boolean')]);
  const actions: ActionRecord[] = [
    {
      id: actionId,
      revision: 1,
      definition: { key: 'run', label: 'Run', object_key: 'WorkItem', scope, mode: 'both' },
    },
  ];
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const view = mount(
    defineComponent({
      setup: () => () =>
        h(WorkflowTriggerSettings, {
          trigger: draft.value,
          objects: [metadata],
          workflowId: '00000000-0000-4000-8000-000000000020',
          onChange: (value) => {
            draft.value = value;
          },
        }),
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [workflowsPort as symbol]: { actions: async () => ({ items: actions }) } },
        stubs: { USelect: select, UButton: true, ErrorState: true },
      },
    },
  );
  cleanups.push(() => {
    view.unmount();
    cache.clear();
  });
  await flushPromises();
  await view.get('select[aria-label="Экшен триггера"]').setValue(actionId);
  await flushPromises();
  const resolved = resolveActionTrigger(draft.value, actions);
  const options = referenceOptions([], [metadata], false, resolved);
  expect(draft.value.config).toEqual({ enabled: true, actionId });
  return { options, draft, resolved };
}

it.each(['object', 'selection'] as const)(
  'resolves actual %s action selection without offering a single record',
  async (scope) => {
    const { options } = await selectedAction(scope);
    expect(options.some((item) => item.value.startsWith('input.record.'))).toBe(false);
    expect(options.some((item) => item.value.startsWith('trigger.'))).toBe(false);
    expect(options.some((item) => item.value === 'input.recordId')).toBe(false);
    expect(options.find((item) => item.value === 'input.records')?.type).toEqual({
      kind: 'records',
      objects: ['WorkItem'],
      many: true,
    });
    expect(
      bindingError({ $expr: 'input.record.id' }, options, {
        kind: 'record_id',
        objects: ['WorkItem'],
      }),
    ).toBeDefined();
    expect(
      bindingError({ $expr: 'string(input.record.id)' }, options, { kind: 'text' }),
    ).toBeDefined();
    expect(bindingError({ $expr: 'input.record' }, options, { kind: 'json' })).toBeDefined();
    expect(
      bindingError({ $template: '{{ input.recordId }}' }, options, { kind: 'text' }),
    ).toBeDefined();
  },
);

it('resolves record action aliases without persisting a duplicate definition', async () => {
  const { options, draft, resolved } = await selectedAction('record');
  expect(options.map((item) => item.value)).toEqual(
    expect.arrayContaining(['input.record.id', 'input.recordId', 'input.records', 'trigger.name']),
  );
  expect(
    bindingError({ $expr: 'input.record.id' }, options, {
      kind: 'record_id',
      objects: ['WorkItem'],
    }),
  ).toBeUndefined();
  expect(resolved.config['action']).toMatchObject({ scope: 'record' });
  expect(draft.value.config).not.toHaveProperty('action');
});

it('does not infer record sources while an actionId cannot be resolved and does not use stale inline scope', () => {
  const trigger: WorkflowDefinition['trigger'] = {
    kind: 'action',
    object_key: 'WorkItem',
    config: { actionId: 'missing', action: { scope: 'record' } },
  };
  const options = referenceOptions([], [object()], false, resolveActionTrigger(trigger, []));
  expect(options.map((item) => item.value)).toEqual(['input']);
  expect(trigger.config['action']).toEqual({ scope: 'record' });
});

it.each(['action', 'webhook'] as const)(
  'preserves arbitrary unstructured %s input bindings',
  (kind) => {
    const options = referenceOptions([], [object()], false, { kind, object_key: null, config: {} });
    expect(
      bindingError({ $expr: 'string(input.record.custom)' }, options, { kind: 'text' }),
    ).toBeUndefined();
  },
);

it('offers all typed full-record item envelope fields and readable metadata fields', () => {
  const metadata = object([
    field('name'),
    field('secret', 'short_text', { api: { read: false, write: false } }),
  ]);
  const options = referenceOptions([], [metadata], true, undefined, {
    kind: 'records',
    objects: ['WorkItem'],
    many: true,
  });
  for (const [path, kind] of [
    ['item.version', 'integer'],
    ['item.objectKey', 'short_text'],
    ['item.modelRevision', 'short_text'],
    ['item.deletedAt', 'datetime'],
  ])
    expect(bindingError({ $expr: path! }, options, { kind: kind! })).toBeUndefined();
  expect(options.some((item) => item.value === 'item.values.secret')).toBe(false);
  expect(bindingError({ $expr: 'item.version + 1' }, options, { kind: 'integer' })).toBeUndefined();
});

it('makes the list of IDs returned by foreach selectable for a matching multi-relation', () => {
  const descriptor = object();
  const position = { x: 0, y: 0 };
  const source = referenceOptions(
    [
      {
        id: 'songs',
        kind: 'foreach',
        label: 'Songs',
        position,
        config: {},
        body: {
          nodes: [
            {
              id: 'create',
              kind: 'create',
              label: 'Project',
              position,
              config: { objectKey: descriptor.key },
            },
            {
              id: 'end',
              kind: 'end',
              label: 'End',
              position,
              config: { result: { $ref: 'steps.create.id' } },
            },
          ],
          edges: [{ source: 'create', target: 'end', port: 'next' }],
        },
      },
    ],
    [descriptor],
    false,
  );
  expect(
    expressionSources(source, { kind: 'relation', objects: [descriptor.key], many: true }).map(
      (item) => item.value,
    ),
  ).toContain('steps.songs');
  expect(
    expressionSources(source, { kind: 'relation', objects: ['OtherObject'], many: true }).map(
      (item) => item.value,
    ),
  ).not.toContain('steps.songs');
});

it('offers the outer row text and accepts concatenating it with the current contact name', () => {
  const descriptor = object([field('name', 'short_text')]);
  const contacts = { kind: 'relation', many: true, objects: [descriptor.key] };
  const rows = referenceOptions([], [descriptor], true, undefined, {
    kind: 'json',
    many: true,
    columns: [
      { key: 'contacts', label: 'Contacts', type: contacts },
      { key: 'text', label: 'Text', type: { kind: 'short_text' } },
    ],
  });
  const sources = referenceOptions(
    [],
    [descriptor],
    true,
    undefined,
    contacts,
    undefined,
    parentLoopReferences(rows, 'Rows'),
  );
  expect(
    expressionSources(sources, { kind: 'short_text' }).map((option) => option.value),
  ).toContain('parent.item.text');
  expect(
    bindingError({ $expr: 'currentRecord.values.name + " " + parent.item.text' }, sources, {
      kind: 'short_text',
    }),
  ).toBeUndefined();
});
