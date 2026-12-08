// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, defineComponent, h, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RelationInput from '@core/relations/views/RelationInput.vue';
import RelationFilterInput from '@core/filters/RelationFilterInput.vue';
import { recordOpeningView } from '@core/records/record-card-view';
import {
  filterBuilderViewPort,
  metadataPort,
  recordCreationViewPort,
  recordsPort,
  relationsPort,
} from '@core/runtime/ports';
import type { RecordEnvelope } from '@core/records/contracts';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import { field, object } from './fixtures';
import { relationFormContext } from '@core/relations/relation-values';

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('@core/layouts/use-mobile-layout', () => ({
  useMobileLayout: () => computed(() => viewport.mobile),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_object: string, key: string) => key,
    timeZone: ref('UTC'),
    locale: ref('en'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: vi.fn(), success: vi.fn() }),
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: defineComponent({
    inheritAttrs: false,
    props: ['modelValue', 'ui'],
    emits: ['update:modelValue'],
    setup(props, { attrs, emit, slots }) {
      return () =>
        h('div', [
          h('input', {
            ...attrs,
            value: props.modelValue,
            onInput: (event: Event) =>
              emit('update:modelValue', (event.target as HTMLInputElement).value),
          }),
          slots.default?.(),
          slots['trailing']?.(),
        ]);
    },
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: {
    props: ['items', 'modelValue'],
    emits: ['update:modelValue'],
    template: `<select :value="modelValue" @change="$emit('update:modelValue', $event.target.value)">
      <option v-for="item in items" :key="item.value" :value="item.value">{{ item.label }}</option>
    </select>`,
  },
}));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({
  default: {
    props: ['open', 'reference'],
    template: '<div><slot /><div v-if="open" data-popover><slot name="content" /></div></div>',
  },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template:
      '<div v-if="open" data-surface="modal"><slot name="content"><slot name="body" /></slot></div>',
  },
}));
vi.mock('@nuxt/ui/components/Drawer.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" data-surface="drawer"><slot name="body" /></div>',
  },
}));

let view: VueWrapper;
let cache: QueryClient;
let unmounted = false;
beforeEach(() => {
  viewport.mobile = false;
  unmounted = false;
});
afterEach(() => {
  if (!unmounted) view?.unmount();
  cache?.clear();
});

function target(name: string, objectKey = 'Target'): RecordEnvelope {
  return {
    id: crypto.randomUUID(),
    objectKey,
    version: 1,
    values: { name },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
}
function editor(
  cardinality: 'one' | 'many' = 'one',
  objectKey = 'Target',
  secondaryObjectKey?: string,
  filter = false,
) {
  const relationField = field('related', cardinality === 'many' ? 'relation_many' : 'relation');
  const metadata = object([relationField]);
  const relation: RelationDescriptor = {
    sourceObject: metadata.key,
    key: 'related',
    field: 'related',
    kind: secondaryObjectKey
      ? 'polymorphic_to_one'
      : cardinality === 'many'
        ? 'many_to_many'
        : 'many_to_one',
    direction: 'forward',
    relatedObjects: secondaryObjectKey ? [objectKey, secondaryObjectKey] : [objectKey],
    cardinality,
  };
  metadata.relations = [relation];
  const sourceValues = ref({ description: '' });
  const targets = [
    target('First target', objectKey),
    target('Second target', secondaryObjectKey ?? objectKey),
  ];
  const candidates = vi.fn(async (_object: string, _field: string, targetKey: string) => {
    const items = targets.filter((item) => item.objectKey === targetKey);
    return { items, total: items.length, policyRevision: 1 };
  });
  const createView = defineComponent({
    props: {
      objectKey: String,
      card: Boolean,
      initialValues: Object,
      related: Boolean,
      notifyOnLeave: Boolean,
    },
    emits: ['created', 'cancel'],
    template: '<div data-create-form />',
  });
  const remove = vi.fn();
  const openingView = defineComponent({
    props: ['objectKey', 'values', 'related', 'context'],
    emits: ['created', 'close'],
    setup(props, { emit }) {
      return () =>
        h(createView, {
          objectKey: props.objectKey,
          initialValues: props.values,
          card: true,
          related: props.related,
          notifyOnLeave: true,
          onCreated: (record: RecordEnvelope) => {
            emit('created', record);
            emit('close');
          },
          onCancel: () => emit('close'),
        });
    },
  });
  const resolve = vi.fn((metadata: ObjectDescriptor, context?: 'relation') =>
    metadata.key === 'User' && context === 'relation' ? undefined : createView,
  );
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  view = mount(filter ? RelationFilterInput : RelationInput, {
    props: filter
      ? {
          metadata,
          relation,
          field: relationField,
          modelValue: '',
          operator: cardinality === 'many' ? 'in' : 'eq',
        }
      : {
          metadata,
          relation,
          field: relationField,
          modelValue: cardinality === 'many' ? [] : null,
        },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [relationFormContext as symbol]: { metadata, values: sourceValues },
        [metadataPort as symbol]: { object: async (key: string) => ({ ...object(), key }) },
        [relationsPort as symbol]: { draftCandidates: candidates, filterCandidates: candidates },
        [recordsPort as symbol]: { labels: async () => ({ items: [] }), delete: remove },
        [filterBuilderViewPort as symbol]: { template: '<div />' },
        [recordCreationViewPort as symbol]: { resolve },
        [recordOpeningView as symbol]: openingView,
      },
      stubs: {
        ImageValue: true,
        RouterLink: true,
        CopyValueButton: true,
        ClearValueButton: {
          props: ['label'],
          emits: ['clear'],
          template: '<button :aria-label="label" @click="$emit(\'clear\')">Clear</button>',
        },
      },
    },
  });
  return { targets, candidates, resolve, createView, remove, sourceValues };
}

async function openPicker() {
  await flushPromises();
  await view.get('button[aria-label="choose"]').trigger('click');
  await flushPromises();
}
async function choose(name: string) {
  const choice = view
    .get('[data-popover]')
    .findAll('[role="option"]')
    .find((option) => option.text() === name);
  expect(choice).toBeDefined();
  await choice!.trigger('click');
  await flushPromises();
}

describe('relation picker selection lifecycle', () => {
  it('uses the anchored suggestions for a filter and removes a selected chip independently', async () => {
    const { targets } = editor('many', 'Target', undefined, true);
    await openPicker();
    expect(view.find('[data-popover]').exists()).toBe(true);
    await choose('First target');
    await choose('Second target');
    const chips = view.findAll('[data-slot="item"]:has(> [data-slot="itemText"])');
    expect(chips.map((chip) => chip.get('[data-slot="itemText"]').text())).toEqual([
      'First target',
      'Second target',
    ]);
    await chips[0]!.get('[data-slot="itemDelete"]').trigger('click');
    const secondReference = { objectKey: 'Target', recordId: targets[1]!.id };
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([JSON.stringify([secondReference])]);
  });

  it('does not create candidate cache entries or requests for unrelated source edits', async () => {
    const test = editor('many');
    await flushPromises();
    const queries = () =>
      cache.getQueryCache().findAll({ queryKey: ['records', 'relation-candidates'] });
    const initial = queries()[0]!.queryHash;
    for (let index = 0; index < 20; index++) {
      test.sourceValues.value.description = 'x'.repeat(51200) + index;
      await flushPromises();
    }
    expect(queries()).toHaveLength(1);
    expect(queries()[0]!.queryHash).toBe(initial);
    expect(test.candidates).not.toHaveBeenCalled();
    await openPicker();
    expect(test.candidates).toHaveBeenCalledOnce();
    test.sourceValues.value.description = 'another edit';
    await flushPromises();
    expect(test.candidates).toHaveBeenCalledOnce();
    expect(queries()).toHaveLength(1);
  });
  it.each(['one', 'many'] as const)(
    'selects a separately created target for %s without deleting it when the source closes',
    async (cardinality) => {
      const test = editor(cardinality);
      const existing: string[] = [];
      if (cardinality === 'many') {
        await openPicker();
        await choose('First target');
        existing.push(test.targets[0]!.id);
      }
      await flushPromises();
      await view.get('button[aria-label="create"]').trigger('click');
      await flushPromises();
      const creation = view.getComponent(test.createView);
      expect(creation.props('related')).toBe(true);
      expect(creation.props('card')).toBe(true);
      const created = target('Created independently');
      creation.vm.$emit('created', created);
      await flushPromises();
      expect(view.emitted('update:modelValue')?.at(-1)).toEqual([
        cardinality === 'one' ? created.id : [...existing, created.id],
      ]);
      expect(view.find('[data-create-form]').exists()).toBe(false);
      view.unmount();
      unmounted = true;
      expect(test.remove).not.toHaveBeenCalled();
    },
  );

  it('does not select a target when its creation form is cancelled', async () => {
    const test = editor();
    await flushPromises();
    await view.get('button[aria-label="create"]').trigger('click');
    await flushPromises();
    view.getComponent(test.createView).vm.$emit('cancel');
    await flushPromises();
    expect(view.emitted('update:modelValue')).toBeUndefined();
    expect(view.find('[data-create-form]').exists()).toBe(false);
    expect(test.remove).not.toHaveBeenCalled();
  });
  it('replaces a selected single reference and still allows clearing it', async () => {
    const test = editor();
    await openPicker();
    await choose('First target');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([test.targets[0]!.id]);
    expect(view.find('[data-popover]').exists()).toBe(false);
    expect(view.find('button[aria-label="choose"]').exists()).toBe(true);
    expect(view.get('input').element.value).toBe('First target');
    await view.get('input').trigger('focusout');
    const selected = view.get('input');
    expect(selected.attributes('role')).toBe('combobox');
    expect(selected.attributes('readonly')).toBeUndefined();
    expect(view.findComponent({ name: 'CopyValueButton' }).exists()).toBe(false);
    await selected.trigger('focus');
    expect(view.find('[data-popover]').exists()).toBe(false);
    await openPicker();
    await choose('Second target');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([test.targets[1]!.id]);
    expect(view.find('[data-popover]').exists()).toBe(false);
    await view.get('input').trigger('focus');
    await view.get('button[aria-label^="unlink:"]').trigger('click');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([null]);
    expect(view.find('button[aria-label="choose"]').exists()).toBe(true);
  });

  it('keeps the multi selector available for another choice', async () => {
    const test = editor('many');
    await openPicker();
    await choose('First target');
    expect(view.find('[data-popover]').exists()).toBe(true);
    await choose('Second target');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([
      test.targets.map((item) => item.id),
    ]);
    expect(view.find('button[aria-label="choose"]').exists()).toBe(true);
  });

  it('switches the target type inside the picker when replacing a polymorphic reference', async () => {
    const { targets } = editor('one', 'Target', 'Alternative');
    await openPicker();
    await choose('First target');
    expect(view.find('[data-popover]').exists()).toBe(false);
    await openPicker();
    const select = view
      .findAllComponents({ name: 'SelectMenu' })
      .find((control) => view.get('[data-popover]').element.contains(control.element))!;
    select.vm.$emit('update:modelValue', 'Alternative');
    await flushPromises();
    await choose('Second target');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([
      { objectKey: 'Alternative', recordId: targets[1]!.id },
    ]);
  });

  it.each([false, true])('uses the same candidate contract on mobile=%s', async (mobile) => {
    viewport.mobile = mobile;
    const test = editor();
    await openPicker();
    expect(view.get('[data-popover]').find('input[type="search"]').exists()).toBe(true);
    expect(test.candidates).toHaveBeenCalledOnce();
    await choose('Second target');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([test.targets[1]!.id]);
  });

  it('never offers User invitation from a relation field', async () => {
    const test = editor('one', 'User');
    await flushPromises();
    expect(test.resolve).toHaveBeenCalledWith(expect.objectContaining({ key: 'User' }), 'relation');
    expect(view.find('button[aria-label="create"]').exists()).toBe(false);
    await openPicker();
    expect(view.findAll('button').some((button) => button.text() === 'create')).toBe(false);
    expect(view.find('[data-create-form]').exists()).toBe(false);
  });
});
