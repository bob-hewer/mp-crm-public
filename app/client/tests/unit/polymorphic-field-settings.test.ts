// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { computed, defineComponent, h, ref, type Ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import FieldDialog from '@platform/configuration/views/FieldDialog.vue';
import RelationFieldSettings from '@platform/configuration/views/field-editor/RelationFieldSettings.vue';
import FieldOptionRulesSettings from '@platform/configuration/views/field-editor/FieldOptionRulesSettings.vue';
import type { ConditionMetadata } from '@core/filters/condition-types';
import {
  useFieldEditorContext,
  type FieldEditorContext,
} from '@platform/configuration/application/field-editor-context';
import { addRelation } from '@platform/configuration/application/source-operations';
import type {
  ConfigurationBundle,
  FieldSource,
} from '@platform/configuration/application/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';

const { useObject } = vi.hoisted(() => ({ useObject: vi.fn() }));
vi.mock('@core/records/use-record-queries', () => ({ useObject }));
vi.mock('@core/filters/FilterBuilder.vue', () => ({
  default: {
    name: 'FilterBuilder',
    props: ['metadata', 'modelValue', 'sourceFields'],
    template: '<div />',
  },
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: { template: '<div><slot name="body"/><slot name="footer"/></div>' },
}));
vi.mock('@platform/configuration/application/field-editor-composition', () => ({
  fieldEditorComposition: () => [],
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
const views: VueWrapper[] = [];
afterEach(() => {
  views.splice(0).forEach((view) => view.unmount());
  vi.clearAllMocks();
});

function source() {
  let bundle: ConfigurationBundle = {
    formatVersion: 1,
    entities: ['ServiceItem', 'Order', 'Project'].map((key) => ({
      formatVersion: 2,
      key,
      titleField: 'name',
      fields: { name: { type: 'short_text' }, amount: { type: 'decimal' } },
    })),
    layouts: [],
    navigation: null,
    translations: {},
  };
  bundle = addRelation(bundle, 'ServiceItem', 'parent', {
    kind: 'polymorphic_to_one',
    sourceField: 'parent',
    allowedTargets: ['Order', 'Project'],
    targetEndpoints: {
      Order: { key: 'services', field: 'services' },
      Project: { key: 'services', field: 'services' },
    },
  });
  return addRelation(bundle, 'Order', 'project', {
    kind: 'polymorphic_to_one',
    sourceField: 'project',
    allowedTargets: ['Project'],
    targetEndpoints: { Project: { key: 'orders', field: 'orders' } },
  });
}
function dialog(bundle: ConfigurationBundle, objectKey: string, value: FieldSource) {
  const entity = bundle.entities.find((item) => item.key === objectKey)!;
  entity.fields['result'] = value;
  let model!: FieldEditorContext;
  const Probe = defineComponent({
    setup() {
      model = useFieldEditorContext();
      return () => h('div');
    },
  });
  const persist = vi.fn();
  const view = mount(FieldDialog, {
    props: {
      open: true,
      entity,
      bundle,
      fieldKey: 'result',
      types: [{ key: 'decimal', formula: true }],
      persist,
    },
    slots: { placement: () => h(Probe) },
    global: {
      stubs: {
        FieldGeneralSettings: Probe,
        FieldCalculationSettings: true,
        FieldFormulaSettings: true,
        FieldDefaultSettings: true,
        FieldRebuildButton: true,
      },
      provide: { [fieldsPort as symbol]: runtime },
    },
  });
  views.push(view);
  return { view, model, persist };
}

it.each([
  {
    objectKey: 'Order',
    fieldKey: 'services',
    direction: 'reverse',
    targets: ['ServiceItem'],
  },
  {
    objectKey: 'ServiceItem',
    fieldKey: 'parent',
    direction: 'forward',
    targets: ['Order', 'Project'],
  },
] as const)(
  'offers the $direction polymorphic collection in option rules with its canonical endpoint',
  async ({ objectKey, fieldKey, direction, targets }) => {
    const bundle = source();
    const owner = bundle.entities.find((entity) => entity.key === 'ServiceItem')!;
    owner.relations!['parent']!.kind = 'polymorphic_to_many';
    owner.fields['parent'] = { type: 'relation_many' };
    const condition = {
      field: fieldKey,
      op: 'has' as const,
      value: { objectKey: targets[0], recordId: '12345678-1234-4234-8234-123456789abc' },
    };
    const { view, model } = dialog(bundle, objectKey, {
      type: 'enum',
      config: {
        options: [],
        optionRules: [{ conditions: [condition], optionKeys: [], input: 'persisted' }],
      },
    });
    await flushPromises();
    const filter = view
      .getComponent(FieldOptionRulesSettings)
      .getComponent({ name: 'FilterBuilder' });
    const metadata = (filter.props() as { metadata: ConditionMetadata }).metadata;
    expect(metadata.relations.find((relation) => relation.field === fieldKey)).toEqual({
      sourceObject: 'ServiceItem',
      key: 'parent',
      field: fieldKey,
      kind: 'polymorphic_to_many',
      direction,
      relatedObjects: [...targets],
      cardinality: 'many',
    });
    expect(metadata.fields.find((field) => field.key === fieldKey)?.type).toBe('relation_many');
    const changed = { ...condition, op: 'not_has' as const };
    filter.vm.$emit('update:modelValue', [changed]);
    await flushPromises();
    expect(model.field.value.config?.['optionRules']).toEqual([
      { conditions: [changed], optionKeys: [], input: 'persisted' },
    ]);
  },
);

it('offers one-hop qualified formulas and lookups and one additional hop in rollup filters', async () => {
  const { view, model, persist } = dialog(source(), 'ServiceItem', {
    type: 'lookup',
    config: { calculation: { path: 'parent.Order.amount' } },
  });
  expect(model.formulaFields.value.some((item) => item.value === 'parent.Order.amount')).toBe(true);
  expect(model.formulaFields.value.some((item) => item.value === 'parent.amount')).toBe(false);
  expect(model.calculationPaths.value).toContainEqual(
    expect.objectContaining({ value: 'parent.Order.amount' }),
  );
  expect(
    model.calculationPaths.value.some(
      (item) => item.value === 'parent.Order.project.Project.amount',
    ),
  ).toBe(false);
  expect(model.calculationResultType.value).toBe('decimal');
  expect(
    model.calculationFilterFields.value.find((item) => item.value === 'project.Project.amount'),
  ).toMatchObject({ type: 'decimal', many: false });
  expect(
    model.calculationFilterFields.value.some(
      (item) => item.value === 'services.parent.Project.amount',
    ),
  ).toBe(false);
  await view
    .findAll('button')
    .find((button) => button.text() === 'save')!
    .trigger('click');
  await flushPromises();
  expect(persist.mock.calls[0]?.[1]).toMatchObject({
    type: 'lookup',
    config: { calculation: { path: 'parent.Order.amount' } },
  });
});

it('authors ordinary inverse rollups and excludes to-many values from scalar formula choices', async () => {
  const { view, model, persist } = dialog(source(), 'Order', {
    type: 'rollup',
    config: { calculation: { path: 'services.amount', aggregate: 'sum' } },
  });
  expect(model.calculationPaths.value.some((item) => item.value === 'services.amount')).toBe(true);
  expect(model.formulaFields.value.some((item) => item.value === 'services.amount')).toBe(false);
  model.setCalculation('aggregate', 'count');
  expect(model.calculationPaths.value.some((item) => item.value === 'services')).toBe(true);
  model.setCalculation('path', 'services');
  await view
    .findAll('button')
    .find((button) => button.text() === 'save')!
    .trigger('click');
  await flushPromises();
  expect(persist.mock.calls[0]?.[1]).toMatchObject({
    config: { calculation: { path: 'services', aggregate: 'count' } },
  });
});

it('uses the concrete source object for inverse picker filters and preserves dynamic field bindings', async () => {
  useObject.mockImplementation((key: Ref<string>) => ({
    data: computed(() => ({ ...object([field('amount', 'decimal')]), key: key.value })),
  }));
  const bundle = source();
  const entity = bundle.entities.find((item) => item.key === 'Order')!;
  const view = mount(RelationFieldSettings, {
    props: {
      bundle,
      entity,
      fieldKey: 'services',
      field: { ...entity.fields['services']!, config: { allowCreate: false } },
    },
    global: { stubs: { UCheckbox: true, USelect: true } },
  });
  views.push(view);
  const builder = view.getComponent({ name: 'FilterBuilder' });
  expect(builder.props('metadata').key).toBe('ServiceItem');
  const filters = [{ field: 'amount', op: 'gte', value: { $field: 'amount' } }];
  builder.vm.$emit('update:modelValue', filters);
  await flushPromises();
  expect(view.emitted('change')?.[0]?.[0]).toEqual({
    allowCreate: false,
    filters: { ServiceItem: filters },
  });
});
