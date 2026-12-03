// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import { fieldsPort } from '@core/runtime/ports';
import type { Filter } from '@core/records/contracts';
import type { ConditionMetadata } from '@core/filters/condition-types';
import { field, object, runtime } from './fixtures';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';

const { error } = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open"><slot name="body" /><slot name="footer" /></div>',
  },
}));
vi.mock('@core/filters/FilterGroupEditor.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('UTC'), locale: ref('ru') }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error }) }));

const metadata = object([field('status'), field('amount', 'decimal'), field('active', 'boolean')]);
async function apply(
  filters: Filter[],
  descriptor: ConditionMetadata = metadata,
  validate?: (filters: Filter[]) => void,
) {
  error.mockClear();
  const wrapper = mount(FilterBuilder, {
    props: { metadata: descriptor, modelValue: filters, validate },
    global: { provide: { [fieldsPort as symbol]: runtime } },
  });
  await wrapper.findAll('button')[0]!.trigger('click');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'apply')!
    .trigger('click');
  return wrapper;
}
describe('recursive filter editor', () => {
  it('describes a missing saved filter field without showing the raw exception', async () => {
    error.mockClear();
    const wrapper = mount(FilterBuilder, {
      props: { metadata, modelValue: [{ field: 'removed', op: 'eq', value: 'sample' }] },
      global: { provide: { [fieldsPort as symbol]: runtime } },
    });
    try {
      await wrapper.findAll('button')[0]!.trigger('click');
      expect(publicErrorDescription(error.mock.lastCall?.[0])).toBe('Поле фильтра недоступно.');
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });
  it.each([
    ['many_to_many', 'forward'],
    ['polymorphic_to_many', 'reverse'],
  ] as const)(
    'round-trips %s %s references and empty predicates without scalar conversion',
    async (kind, direction) => {
      const descriptor = object([
        field('links', 'relation_many', {
          filterOperators: ['has', 'not_has', 'is_null', 'is_not_null'],
        }),
      ]);
      descriptor.relations = [
        {
          field: 'links',
          key: 'links',
          sourceObject: direction === 'reverse' ? 'Target' : 'WorkItem',
          kind,
          direction,
          cardinality: 'many',
          relatedObjects: ['Target'],
        },
      ];
      const filters: Filter[] = [
        {
          logic: 'or',
          filters: [
            {
              field: 'links',
              op: 'not_has',
              value: { objectKey: 'Target', recordId: '12345678-1234-4234-8234-123456789abc' },
            },
            { field: 'links', op: 'is_null' },
          ],
        },
      ];
      const wrapper = await apply(filters, descriptor);
      expect(error).not.toHaveBeenCalled();
      expect(wrapper.emitted('update:modelValue')).toEqual([[filters]]);
      wrapper.unmount();
    },
  );
  it('preserves effective task resource filters when editing saved conditions', async () => {
    const key = 'requestedResources';
    const descriptor = object([
      field(key, 'relation_many', {
        filterOperators: ['has', 'not_has', 'has_task_resource', 'not_has_task_resource'],
      }),
    ]);
    descriptor.key = 'Task';
    descriptor.relations = [
      {
        field: key,
        key,
        sourceObject: 'Task',
        kind: 'many_to_many',
        direction: 'forward',
        cardinality: 'many',
        relatedObjects: ['PlanningResource'],
      },
    ];
    const value = {
      objectKey: 'PlanningResource',
      recordId: '12345678-1234-4234-8234-123456789abc',
    };
    const filters: Filter[] = [
      { field: key, op: 'has_task_resource', value },
      { field: key, op: 'not_has_task_resource', value },
    ];
    const wrapper = await apply(filters, descriptor);
    expect(error).not.toHaveBeenCalled();
    expect(wrapper.emitted('update:modelValue')).toEqual([[filters]]);
    wrapper.unmount();
  });
  it('round-trips single-reference equality and reference collections without scalar handlers', async () => {
    const descriptor = object([
      field('owner', 'relation', {
        filterOperators: ['eq', 'ne', 'in', 'not_in', 'is_null', 'is_not_null'],
      }),
    ]);
    descriptor.relations = [
      {
        field: 'owner',
        key: 'owner',
        sourceObject: 'WorkItem',
        kind: 'many_to_one',
        direction: 'forward',
        cardinality: 'one',
        relatedObjects: ['User'],
      },
    ];
    const reference = { objectKey: 'User', recordId: '12345678-1234-4234-8234-123456789abc' };
    const filters: Filter[] = [
      { field: 'owner', op: 'eq', value: reference },
      { field: 'owner', op: 'in', value: [reference] },
    ];
    const wrapper = await apply(filters, descriptor);
    expect(error).not.toHaveBeenCalled();
    expect(wrapper.emitted('update:modelValue')).toEqual([[filters]]);
    wrapper.unmount();
  });
  it('retains nested AND/OR, exact decimals, false, null and dynamic operands on reopening', async () => {
    const filters: Filter[] = [
      {
        logic: 'or',
        filters: [
          { field: 'status', op: 'in', value: ['paid', 'waiting'] },
          {
            logic: 'and',
            filters: [
              { field: 'amount', op: 'eq', value: '123456789012345.6789' },
              { field: 'active', op: 'eq', value: false },
              { field: 'status', op: 'is_null' },
              { field: 'status', op: 'eq', value: { $field: 'sourceStatus' } },
            ],
          },
        ],
      },
    ];
    const wrapper = await apply(filters);
    expect(error).not.toHaveBeenCalled();
    expect(wrapper.emitted('update:modelValue')).toEqual([[filters]]);
    wrapper.unmount();
  });
  it('rejects total condition overflow across groups without emitting a partial filter', async () => {
    const conditions: Filter[] = Array.from({ length: 11 }, () => ({
      field: 'status',
      op: 'eq',
      value: 'paid',
    }));
    const wrapper = await apply([
      { logic: 'and', filters: conditions },
      { logic: 'or', filters: conditions },
    ]);
    expect(error).toHaveBeenCalled();
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    wrapper.unmount();
  });
  it.each<Filter[]>([
    [{ logic: 'or', filters: [{ field: 'status', op: 'eq', value: 'paid' }] }],
    [{ logic: 'and', filters: [{ field: 'status', op: 'eq', value: 'paid' }] }],
    [{ field: 'status', op: 'eq', value: { $field: 'sourceStatus' } }],
  ])('enforces optional flat AND and explicit-value capabilities', async (...filters) => {
    const wrapper = await apply(filters, {
      ...metadata,
      filterCapabilities: { logicalOperators: ['and'], maxDepth: 0, dynamicValues: false },
    });
    expect(error).toHaveBeenCalled();
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    expect(wrapper.findAll('button').some((button) => button.text() === 'apply')).toBe(true);
    wrapper.unmount();
  });
  it('keeps the draft dialog open when the owning API rejects compiled criteria', async () => {
    const filters: Filter[] = [{ field: 'status', op: 'eq', value: 'paid' }];
    const invalid = new Error('Conflicting criteria');
    const validate = vi.fn(() => {
      throw invalid;
    });
    const wrapper = await apply(filters, metadata, validate);
    expect(validate).toHaveBeenCalledWith(filters);
    expect(error).toHaveBeenCalledWith(invalid);
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    expect(wrapper.findAll('button').some((button) => button.text() === 'apply')).toBe(true);
    wrapper.unmount();
  });
});
