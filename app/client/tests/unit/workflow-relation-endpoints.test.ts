// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { ref } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import WorkflowNodeConfig from '@platform/automations/views/WorkflowNodeConfig.vue';
import { fieldType, compatible } from '@platform/automations/application/reference-options';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
    t: (key: string) => key,
    locale: ref('ru'),
  }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
const views: VueWrapper[] = [];
afterEach(() => views.splice(0).forEach((view) => view.unmount()));

const descriptor: RelationDescriptor = {
  sourceObject: 'ServiceItem',
  key: 'contexts',
  field: 'services',
  kind: 'polymorphic_to_many',
  direction: 'reverse',
  relatedObjects: ['ServiceItem'],
  cardinality: 'many',
};
function metadata(): ObjectDescriptor {
  return {
    ...object([
      field('name'),
      field('services', 'relation_many'),
      field('otherServices', 'relation_many'),
    ]),
    key: 'Order',
    relations: [
      descriptor,
      {
        ...descriptor,
        sourceObject: 'OtherService',
        field: 'otherServices',
        relatedObjects: ['OtherService'],
      },
      {
        ...descriptor,
        sourceObject: 'Order',
        direction: 'forward',
        field: 'contexts',
        relatedObjects: ['Order', 'Project'],
      },
      { ...descriptor, sourceObject: 'Order', field: 'childOrders', relatedObjects: ['Order'] },
    ],
  };
}
async function editor(config: Record<string, unknown>) {
  const view = mount(WorkflowNodeConfig, {
    props: {
      node: {
        id: 'link',
        kind: 'relate',
        label: 'Link',
        position: { x: 0, y: 0 },
        config: { objectKey: 'Order', ...config },
      },
      objects: [metadata()],
      sources: [],
      nested: false,
    },
    global: { stubs: { WorkflowRecordSelector: true, USelectMenu: true, AppIcon: true } },
  });
  views.push(view);
  await flushPromises();
  return view;
}

it('types inverse polymorphic fields as homogeneous collections for ordinary workflow inputs', () => {
  const value = fieldType(field('services', 'relation_many'), metadata());
  expect(value).toEqual({
    kind: 'relation',
    objects: ['ServiceItem'],
    many: true,
    polymorphic: false,
  });
  expect(compatible(value, { kind: 'relation', objects: ['ServiceItem'], many: true })).toBe(true);
  const forward = fieldType(field('contexts', 'relation_many'), metadata());
  expect(forward.polymorphic).toBe(true);
});

it('selects and reopens the full canonical endpoint when incoming relations share a key', async () => {
  const view = await editor({
    relationKey: 'contexts',
    sourceObject: 'OtherService',
    reverse: true,
    targetObject: 'OtherService',
    targetId: 'saved',
  });
  const select = (view.findAllComponents(USelect) as VueWrapper[]).find(
    (item) => (item.props() as { placeholder?: string }).placeholder === 'Выберите связь',
  )!;
  const items = (select.props() as { items: { value: string; label: string }[] }).items;
  expect(new Set(items.map((item) => item.value)).size).toBe(4);
  expect(
    items.find((item) => item.value === (select.props() as { modelValue?: string }).modelValue)
      ?.label,
  ).toContain('otherServices');
  expect(view.emitted('change')).toBeUndefined();
  select.vm.$emit(
    'update:modelValue',
    items.find((item) => item.label.includes('services') && !item.label.includes('otherServices'))!
      .value,
  );
  await flushPromises();
  expect(view.emitted('change')?.at(-1)?.[0]).toMatchObject({
    relationKey: 'contexts',
    sourceObject: 'ServiceItem',
    reverse: true,
    targetObject: 'ServiceItem',
    targetId: null,
  });
  const reverseSelf = items.find((item) => item.label.includes('childOrders'))!;
  select.vm.$emit('update:modelValue', reverseSelf.value);
  await flushPromises();
  expect(view.emitted('change')?.at(-1)?.[0]).toMatchObject({
    relationKey: 'contexts',
    sourceObject: 'Order',
    reverse: true,
    targetObject: 'Order',
  });
});

it('does not silently select one of several endpoints for an ambiguous legacy key', async () => {
  const view = await editor({ relationKey: 'contexts' });
  const select = (view.findAllComponents(USelect) as VueWrapper[]).find(
    (item) => (item.props() as { placeholder?: string }).placeholder === 'Выберите связь',
  )!;
  expect((select.props() as { modelValue?: string }).modelValue).toBe('');
  expect(view.emitted('change')).toBeUndefined();
});
