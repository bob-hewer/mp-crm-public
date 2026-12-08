// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { ref } from 'vue';
import DynamicValueMenu from '@core/filters/DynamicValueMenu.vue';
import ExpressionInput from '@core/ui/ExpressionInput.vue';
import type { ConditionMetadata } from '@core/filters/condition-types';
import { metadataPort } from '@core/runtime/ports';
import {
  referenceOptions,
  expressionSources,
} from '@platform/automations/application/reference-options';
import { compileFieldRule, validateFieldRule } from '@core/filters/field-rules';
import { conditionsSchema, linkedConditionsSchema } from '@core/filters/conditions-schema';
import { viewFilter } from '@core/layouts/widget-contracts';
import { analyticsFields } from '@core/analytics/analytics-field-paths';
import { field, object } from './fixtures';

vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    locale: ref('ru'),
    timeZone: ref('Europe/Moscow'),
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
  }),
}));
const source = object([
  field('amount', 'integer'),
  field('day', 'date'),
  field('contact', 'relation'),
  field('projects', 'relation_many'),
  field('recordId', 'short_text', { storage: 'envelope' }),
]);
const contact = {
  ...object([field('amount', 'integer'), field('email', 'email')]),
  key: 'Contact',
};
source.relations = ['contact', 'projects'].map((key, i) => ({
  sourceObject: source.key,
  key,
  field: key,
  relatedObjects: [contact.key],
  cardinality: i ? 'many' : 'one',
  direction: 'forward',
  kind: i ? 'one_to_many' : 'many_to_one',
}));
const cache = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
async function editor(meta: ConditionMetadata, index: number, operator: string) {
  const view = mount(DynamicValueMenu, {
    props: { metadata: meta, field: source.fields[index]!, operator, value: { $expr: '' } },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache() }]],
      provide: { [metadataPort as symbol]: { object: async () => contact } },
    },
  });
  await flushPromises();
  return view;
}
describe('condition and analytics source catalogues', () => {
  it('distinguishes scalar and membership operands with one related hop', async () => {
    const view = await editor(source, 0, 'eq');
    const choices = () =>
      view
        .getComponent(ExpressionInput)
        .props('choices')
        .map((item) => item.value);
    expect(choices()).toContain('currentRecord.values.contact.amount');
    expect(choices()).not.toContain('currentRecord.values.projects.amount');
    await view.setProps({ operator: 'in' });
    expect(choices()).toContain('currentRecord.values.projects.amount');
    expect(choices()).not.toContain('currentRecord.values.projects.email');
    expect(choices()).not.toContain('currentRecord.values.contact.amount');
    view.unmount();
  });
  it('offers the current year for equality and suppresses session context in field rules', async () => {
    const view = await editor(source, 1, 'eq');
    const context = () =>
      view
        .getComponent(ExpressionInput)
        .props('menuItems')
        ?.flatMap((item) => item.source ?? '') ?? [];
    expect(context().some((item) => item.includes('current_year'))).toBe(true);
    await view.setProps({ operator: 'lt' });
    expect(context().some((item) => item.includes('current_year'))).toBe(false);
    expect(context().some((item) => item.includes('current_date'))).toBe(true);
    await view.setProps({
      metadata: { ...source, relations: [], filterCapabilities: { localFieldsOnly: true } },
    });
    expect(context().some((item) => item.includes('current_date'))).toBe(false);
    view.unmount();
  });
  it('publishes typed one-hop step operands and exposes many only for collection consumers', () => {
    const refs = referenceOptions(
      [
        {
          id: 'read',
          kind: 'read',
          label: 'Read',
          config: { objectKey: source.key, recordId: 'id' },
          position: { x: 0, y: 0 },
        },
      ],
      [source, contact],
      false,
    );
    const email = 'steps.read.values.contact.email',
      emails = 'steps.read.values.projects.email';
    expect(expressionSources(refs, { kind: 'short_text' }).map((item) => item.value)).toContain(
      email,
    );
    expect(expressionSources(refs, { kind: 'short_text' }).map((item) => item.value)).not.toContain(
      emails,
    );
    expect(
      expressionSources(refs, { kind: 'short_text', many: true }).map((item) => item.value),
    ).toContain(emails);
    expect(refs.find((item) => item.value === 'steps.read.recordId')?.type).toMatchObject({
      kind: 'short_text',
    });
    expect(refs.find((item) => item.value === 'steps.read.id')?.type).toMatchObject({
      kind: 'record_id',
    });
    expect(refs.find((item) => item.value === 'steps.read.values.contact.id')?.type).toMatchObject({
      kind: 'record_id',
      objects: ['Contact'],
    });
  });
  it('keeps self-relations available as values without exposing a hop back into the same object', async () => {
    const parent = field('parent', 'relation');
    const linked = {
      ...source,
      fields: [...source.fields, parent],
      relations: [
        {
          ...source.relations[0]!,
          field: parent.key,
          key: parent.key,
          relatedObjects: [source.key],
        },
      ],
    };
    const view = await editor(linked, 0, 'eq');
    expect(
      view
        .getComponent(ExpressionInput)
        .props('choices')
        .some((item) => item.value.includes('parent.amount')),
    ).toBe(false);
    const refs = referenceOptions([], [linked], false, {
      kind: 'create',
      object_key: linked.key,
      config: {},
    });
    expect(refs.some((item) => item.value === 'trigger.parent')).toBe(true);
    expect(refs.some((item) => item.value.startsWith('trigger.parent.'))).toBe(false);
    view.unmount();
  });
  it('reopens a saved local field reference and evaluates expressions inserted by the selector', async () => {
    const rhs = field('factor', 'integer');
    const meta = {
      ...source,
      fields: [source.fields[0]!, rhs],
      relations: [],
      filterCapabilities: { localFieldsOnly: true },
    };
    const view = await editor(meta, 0, 'eq');
    await view.setProps({ value: { $field: 'factor' } });
    const input = view.getComponent(ExpressionInput);
    const choice = input
      .props('choices')
      .find((item) => item.value === 'currentRecord.values.factor')!;
    expect(input.props('modelValue')).toBe(choice.insertion);
    for (const value of [{ $field: 'factor' }, { $expr: choice.insertion! }]) {
      const rule = [{ field: 'amount', op: 'eq', value }];
      expect(compileFieldRule(rule, meta.fields)({ amount: 3, factor: 3 })).toBe(true);
      expect(() => validateFieldRule(rule, [source.fields[0]!])).toThrow();
    }
    const expression = choice.insertion + ' + 1';
    input.vm.$emit('update:modelValue', expression);
    expect(view.emitted('change')?.at(-1)).toEqual([{ $expr: expression }]);
    expect(
      compileFieldRule(
        [{ field: 'amount', op: 'eq', value: { $expr: expression } }],
        meta.fields,
      )({ amount: 4, factor: 3 }),
    ).toBe(true);
    view.unmount();
  });
  it('preserves computed left operands only in linked conditions, including grouped predicates', () => {
    const left = { $expr: { source: 'currentRecord.values.amount + 10', version: 2 } };
    for (const leaf of [
      { field: 'amount', op: 'gt', left, value: { $field: 'limit', $scope: 'owner' } },
      { field: 'amount', op: 'is_null', left },
    ]) {
      for (const conditions of [[leaf], [{ logic: 'or', filters: [leaf] }]]) {
        expect(linkedConditionsSchema.parse(conditions)).toEqual(conditions);
        expect(conditionsSchema.safeParse(conditions).success).toBe(false);
      }
    }
    const saved = [{ field: 'amount', op: 'gt', value: 3 }];
    expect(conditionsSchema.parse(saved)).toEqual(saved);
    expect(linkedConditionsSchema.parse(saved)).toEqual(saved);
  });
  it('preserves the many-relation chart drilldown marker through navigation and saved layouts', () => {
    for (const predicate of [
      { field: 'projects.amount', op: 'eq', value: 1, relatedGroup: true },
      { field: 'projects.amount', op: 'is_null', relatedGroup: true },
    ]) {
      expect(conditionsSchema.parse([predicate])).toEqual([predicate]);
      expect(viewFilter.parse(predicate)).toEqual(predicate);
    }
  });
  it('includes readable related measures and groups with the same labels as the source list', () => {
    const denied = { ...field('secret', 'decimal'), api: { read: false, write: false } };
    const fields = analyticsFields(
      source,
      [{ ...contact, fields: [...contact.fields, denied] }],
      (_object, key) => key,
    );
    expect(fields).toContainEqual(
      expect.objectContaining({ value: 'projects.amount', label: 'projects → amount' }),
    );
    expect(fields.some((item) => item.value === 'contact.secret')).toBe(false);
  });
});
