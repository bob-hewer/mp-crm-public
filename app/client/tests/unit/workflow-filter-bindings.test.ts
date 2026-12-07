// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount, shallowMount, type VueWrapper } from '@vue/test-utils';
import FilterBuilderEditor from '@core/filters/FilterBuilderEditor.vue';
import FilterGroupEditor from '@core/filters/FilterGroupEditor.vue';
import { fieldsPort } from '@core/runtime/ports';
import type { Filter } from '@core/records/contracts';
import type { FilterDraft } from '@core/filters/filter-draft';
import WorkflowFilterValue from '../../src/platform/automations/views/WorkflowFilterValue.vue';
import WorkflowValue from '../../src/platform/automations/views/WorkflowValue.vue';
import {
  workflowBinding,
  type WorkflowBinding,
} from '../../src/platform/automations/application/workflow-expression';
import { field, object, runtime } from './fixtures';

const { error } = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@core/filters/FilterGroupEditor.vue', () => ({
  default: { props: ['modelValue'], template: '<div />' },
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    timeZone: ref('UTC'),
    locale: ref('ru'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error }) }));

const mounted: VueWrapper[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  error.mockClear();
});
const metadata = object([field('name'), field('amount', 'integer'), field('active', 'boolean')]);
const filterValueGlobals = {
  provide: { [fieldsPort as symbol]: runtime },
  stubs: { DynamicValueMenu: { template: '<slot :items="[]" />' } },
};

async function editor(filters: Filter<WorkflowBinding>[]) {
  const view = mount(FilterBuilderEditor, {
    props: { metadata, modelValue: filters, bindingParser: workflowBinding, embedded: true },
    global: { provide: { [fieldsPort as symbol]: runtime } },
  });
  mounted.push(view);
  await view.findAll('button')[0]!.trigger('click');
  return view;
}

it('reopens and applies nested bindings without changing literal false, zero, null or reference paths', async () => {
  const filters: Filter<WorkflowBinding>[] = [
    {
      logic: 'or',
      filters: [
        { field: 'amount', op: 'eq', value: { $expr: 'trigger.amount + 1' } },
        { field: 'name', op: 'eq', value: { $template: 'Hello {{ trigger.name }}' } },
        {
          logic: 'and',
          filters: [
            { field: 'active', op: 'eq', value: false },
            { field: 'amount', op: 'eq', value: 0 },
            { field: 'name', op: 'in', value: [null, ''] },
            { field: 'name', op: 'eq', value: { $ref: 'trigger.name' } },
            { field: 'name', op: 'is_null' },
          ],
        },
      ],
    },
  ];
  const view = await editor(filters);
  await view
    .findAll('button')
    .find((button) => button.text() === 'apply')!
    .trigger('click');
  expect(error).not.toHaveBeenCalled();
  expect(view.emitted('update:modelValue')).toEqual([[filters]]);
});

it('cancel discards an edited binding without replacing the saved filter tree', async () => {
  const filters: Filter<WorkflowBinding>[] = [
    { field: 'name', op: 'eq', value: { $ref: 'trigger.name' } },
  ];
  const view = await editor(filters);
  view.getComponent(FilterGroupEditor).vm.$emit('update:modelValue', {
    id: 'root',
    logic: 'and',
    children: [
      { id: 'changed', field: 'name', op: 'eq', input: '', binding: { $template: 'Changed' } },
    ],
  });
  await flushPromises();
  await view
    .findAll('button')
    .find((button) => button.text() === 'cancel')!
    .trigger('click');
  expect(view.emitted('update:modelValue')).toBeUndefined();
  await view.findAll('button')[0]!.trigger('click');
  await view
    .findAll('button')
    .find((button) => button.text() === 'apply')!
    .trigger('click');
  expect(view.emitted('update:modelValue')).toEqual([[filters]]);
});

it.each([
  { key: 'active', input: false, value: false },
  { key: 'amount', input: '0', value: 0 },
])('restores the literal $value when leaving fx for $key', async ({ key, input, value }) => {
  const row: FilterDraft<WorkflowBinding> = { id: key, field: key, op: 'eq', input };
  const view = shallowMount(WorkflowFilterValue, {
    props: {
      object: metadata,
      field: metadata.fields.find((item) => item.key === key)!,
      modelValue: row,
      sources: [],
    },
    global: filterValueGlobals,
  });
  mounted.push(view);
  expect(view.getComponent(WorkflowValue).props('modelValue')).toBe(value);
  const binding = { $ref: `trigger.${key}` };
  view.getComponent(WorkflowValue).vm.$emit('update:modelValue', binding);
  const dynamic = view.emitted('update:modelValue')!.at(-1)![0] as FilterDraft<WorkflowBinding>;
  expect(dynamic).toMatchObject({ input, binding });
  await view.setProps({ modelValue: dynamic });
  view.getComponent(WorkflowValue).vm.$emit('update:modelValue', value);
  const literal = view.emitted('update:modelValue')!.at(-1)![0] as FilterDraft<WorkflowBinding>;
  await view.setProps({ modelValue: literal });
  expect(literal.binding).toBeUndefined();
  expect(view.getComponent(WorkflowValue).props('modelValue')).toBe(value);
});

it.each(['eq', 'has', 'in', 'not_in'] as const)(
  'uses operator cardinality for a many relation %s binding',
  (op) => {
    const relationField = field('owners', 'relation_many', {
      filterOperators: ['eq', 'has', 'in', 'not_in'],
    });
    const descriptor = object([relationField]);
    descriptor.relations = [
      {
        key: 'owners',
        field: 'owners',
        sourceObject: 'WorkItem',
        kind: 'many_to_many',
        direction: 'forward',
        cardinality: 'many',
        relatedObjects: ['User'],
      },
    ];
    const view = shallowMount(WorkflowFilterValue, {
      props: {
        object: descriptor,
        field: relationField,
        modelValue: {
          id: 'row',
          field: 'owners',
          op,
          input: '',
          binding: { $expr: { source: 'trigger.owner', version: 2 } },
        },
        sources: [],
      },
      global: filterValueGlobals,
    });
    mounted.push(view);
    expect(view.getComponent(WorkflowValue).props('expected')).toEqual({
      kind: 'relation',
      objects: ['User'],
      polymorphic: false,
      many: op === 'in' || op === 'not_in',
    });
  },
);
