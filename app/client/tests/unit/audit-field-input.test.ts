// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import ConditionValue from '@core/filters/ConditionValue.vue';
import DynamicValueMenu from '@core/filters/DynamicValueMenu.vue';
import RelationInput from '@core/relations/views/RelationInput.vue';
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

  it('offers current user and compatible authors without treating free text as an identity', async () => {
    const wrapper = mount(DynamicValueMenu, {
      props: { contextOnly: true, metadata, field: createdBy, operator: 'eq' },
      global: global(),
    });
    cleanups.push(() => wrapper.unmount());
    expect(wrapper.text()).toContain('updatedBy');
    expect(wrapper.findAll('button').some((item) => item.text() === 'name')).toBe(false);
    const current = wrapper
      .findAll('button')
      .find((item) => item.text() === 'Текущий пользователь');
    expect(current).toBeDefined();
    await current!.trigger('click');
    expect(wrapper.emitted('change')).toEqual([[{ $context: 'current_user' }]]);
  });

  it('offers ordinary schedule fields as datetime expression operands', () => {
    const wrapper = mount(DynamicValueMenu, {
      props: { contextOnly: true, metadata, field: metadata.fields[3]!, operator: 'gte' },
      global: global(),
    });
    cleanups.push(() => wrapper.unmount());
    expect(wrapper.findAll('button').some((item) => item.text() === 'endsAt')).toBe(true);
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
      const wrapper = mount(DynamicValueMenu, {
        props: {
          contextOnly: true,
          metadata: relationMetadata,
          field: key === 'owner' ? owner : createdBy,
          operator: 'eq',
        },
        global: global(),
      });
      cleanups.push(() => wrapper.unmount());
      const unsupported = key === 'owner' ? 'createdBy' : 'owner';
      expect(wrapper.findAll('button').some((item) => item.text() === unsupported)).toBe(false);
    },
  );

  it('does not offer current_record for scalar audit identities on User', () => {
    const wrapper = mount(DynamicValueMenu, {
      props: {
        contextOnly: true,
        metadata: { ...metadata, key: 'User' },
        field: createdBy,
        operator: 'eq',
      },
      global: global(),
    });
    cleanups.push(() => wrapper.unmount());
    expect(wrapper.text()).not.toContain('Текущая запись');
  });
});
