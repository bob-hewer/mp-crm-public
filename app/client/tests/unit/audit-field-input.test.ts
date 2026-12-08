// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import ConditionValue from '@core/filters/ConditionValue.vue';
import DynamicValueMenu from '@core/filters/DynamicValueMenu.vue';
import RelationInput from '@core/relations/views/RelationInput.vue';
import type { ConditionMetadata } from '@core/filters/condition-types';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { ExpressionMenuItem } from '@core/ui/expression-menu';
import { compileFilters, type FilterDraft } from '@core/filters/filter-draft';
import { fieldsPort, metadataPort, sessionPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: {
    props: ['items'],
    template:
      '<div><slot/><button v-for="item in items.flat()" @click="item.onSelect?.()">{{item.label}}</button></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot/></button>' },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({ default: { template: '<input/>' } }));
vi.mock('@core/relations/views/RelationInput.vue', () => ({
  default: {
    props: { modelValue: {}, candidateSource: String, relation: Object, selectionOnly: Boolean },
    emits: ['update:modelValue'],
    template: '<div><slot name="actions-start"/></div>',
  },
}));

const author = '00000000-0000-4000-8000-000000000002';
const createdBy = field('createdBy', 'short_text', {
  storage: 'envelope',
  config: { referenceTarget: 'User' },
  writable: false,
  uiEditable: false,
  api: { read: true, write: false },
  filterOperators: ['eq', 'ne', 'in', 'not_in', 'is_null', 'is_not_null'],
});
const metadata = object([
  field('name'),
  createdBy,
  { ...createdBy, key: 'updatedBy' },
  field('startsAt', 'datetime', { schedulePart: true }),
  field('endsAt', 'datetime', { schedulePart: true }),
]);
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));
function global() {
  const cache = new QueryClient();
  cleanups.push(() => cache.clear());
  return {
    plugins: [
      [VueQueryPlugin, { queryClient: cache }] as [
        typeof VueQueryPlugin,
        { queryClient: QueryClient },
      ],
    ],
    provide: {
      [metadataPort as symbol]: { object: vi.fn() },
      [fieldsPort as symbol]: runtime,
      [sessionPort as symbol]: { coordinator: { current: () => undefined } },
    },
  };
}
function contextMenu(metadata: ConditionMetadata, field: FieldDescriptor, operator: string) {
  let items: ExpressionMenuItem[] = [];
  const wrapper = mount(DynamicValueMenu, {
    props: { contextOnly: true, metadata, field, operator },
    slots: {
      default: (slot: { items: ExpressionMenuItem[] }) => {
        items = slot.items;
        return [];
      },
    },
    global: global(),
  });
  cleanups.push(() => wrapper.unmount());
  return { wrapper, items };
}

describe('audit author and schedule filter values', () => {
  it.each(['eq', 'in'] as const)(
    'uses authorized author labels and submits scalar IDs for %s',
    async (op) => {
      const row: FilterDraft = {
        id: 'r',
        field: 'createdBy',
        op,
        input: op === 'in' ? JSON.stringify([author]) : author,
      };
      const wrapper = mount(ConditionValue, {
        props: { metadata, field: createdBy, modelValue: row },
        global: global(),
      });
      cleanups.push(() => wrapper.unmount());
      const picker = wrapper.findComponent(RelationInput);
      expect(picker.exists()).toBe(true);
      expect(picker.props('candidateSource')).toBe('labels');
      expect(picker.props('selectionOnly')).toBe(true);
      const selected = { objectKey: 'User', recordId: author };
      expect(picker.props('modelValue')).toEqual(op === 'in' ? [selected] : selected);
      const chosen = { ...selected, recordId: '00000000-0000-4000-8000-000000000003' };
      picker.vm.$emit('update:modelValue', op === 'in' ? [chosen] : chosen);
      await flushPromises();
      expect(compileFilters([row], metadata, runtime, 'UTC', 'en')).toEqual([
        { field: 'createdBy', op, value: op === 'in' ? [chosen.recordId] : chosen.recordId },
      ]);
      expect(metadata.relations).toEqual([]);
    },
  );

  it('offers current user and compatible authors without treating free text as an identity', () => {
    const { wrapper, items } = contextMenu(metadata, createdBy, 'eq');
    const labels = items.map((item) => item.label);
    expect(labels).toContain('updatedBy');
    expect(labels).not.toContain('name');
    const current = items.find((item) => item.label === 'Текущий пользователь');
    expect(current?.onSelect).toBeTypeOf('function');
    current!.onSelect!(new Event('select'));
    expect(wrapper.emitted('change')).toEqual([[{ $context: 'current_user' }]]);
  });

  it('offers ordinary schedule fields as datetime expression operands', () => {
    const { items } = contextMenu(metadata, metadata.fields[3]!, 'gte');
    expect(items.map((item) => item.label)).toContain('endsAt');
  });

  it.each(['createdBy', 'owner'])(
    'keeps scalar audit operands separate from model relations for %s',
    (key) => {
      const owner = field('owner', 'relation');
      const relationMetadata = {
        ...metadata,
        fields: [...metadata.fields, owner],
        relations: [
          {
            sourceObject: 'WorkItem',
            key: 'owner',
            field: 'owner',
            kind: 'many_to_one',
            direction: 'forward' as const,
            cardinality: 'one' as const,
            relatedObjects: ['User'],
          },
        ],
      };
      const { items } = contextMenu(relationMetadata, key === 'owner' ? owner : createdBy, 'eq');
      const labels = items.map((item) => item.label);
      const unsupported = key === 'owner' ? 'createdBy' : 'owner';
      expect(labels).toContain('Текущий пользователь');
      expect(labels).not.toContain(unsupported);
    },
  );

  it('does not offer current_record for scalar audit identities on User', () => {
    const { items } = contextMenu({ ...metadata, key: 'User' }, createdBy, 'eq');
    const labels = items.map((item) => item.label);
    expect(labels).toContain('Текущий пользователь');
    expect(labels).not.toContain('Текущая запись');
  });
});
