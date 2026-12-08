// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RelationSection from '@core/relations/views/RelationSection.vue';
import { recordCreationPanel } from '@core/records/record-creation-panel';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import type { RecordValues } from '@core/records/contracts';
import RelationInput from '@core/relations/views/RelationInput.vue';
import QuietButton from '@core/ui/QuietButton.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { provideRelationPreviews } from '@core/relations/use-relation-previews';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import { clearRecordRelationPreviews } from '@core/records/record-cache';
import { ApiError } from '@core/http/errors';
import {
  filterBuilderViewPort,
  metadataPort,
  recordCreationViewPort,
  recordsPort,
  relationsPort,
} from '@core/runtime/ports';
import { relationReferenceSchema, type RecordEnvelope } from '@core/records/contracts';
import type { FieldValueSnapshot } from '@core/fields/field-value-snapshot';
import { object, field } from './fixtures';
import {
  collectionPreviewContext,
  createCollectionPreview,
} from '@core/ui/collection-preview-context';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_: string, key: string) => key,
    timeZone: ref('UTC'),
    locale: ref('ru'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn() }) }));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<div><input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)"/><slot/><slot name="trailing"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot/></button>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({ default: { template: '<select/>' } }));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open', 'content'],
    emits: ['update:open'],
    template: '<div v-if="open"><slot name="body"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({ default: { template: '<div><slot/></div>' } }));

let view: VueWrapper;
let cache: QueryClient;
afterEach(() => {
  view?.unmount();
  cache?.clear();
});
const record = (objectKey: string, name: string, id = crypto.randomUUID()): RecordEnvelope => ({
  objectKey,
  id,
  version: 1,
  values: { name },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
});
function setup(
  hydrated = false,
  cardinality: 'one' | 'many' = 'one',
  readonlyCard = false,
  extraTag?: RecordEnvelope,
) {
  const relationField = field('related', cardinality === 'many' ? 'relation_many' : 'relation');
  const metadata = object([relationField]);
  if (readonlyCard) metadata.actions.update = false;
  const collection = { ...createCollectionPreview(), expanded: ref(false) };
  const targetMetadata = {
    ...object(),
    key: 'Target',
    actions: { read: false, create: false, update: false },
  };
  const relation = {
    sourceObject: 'WorkItem',
    key: 'related',
    field: 'related',
    kind: cardinality === 'many' ? 'many_to_many' : 'many_to_one',
    direction: 'forward' as const,
    relatedObjects: ['Target'],
    cardinality,
  };
  metadata.relations = [relation];
  const anchor = record('WorkItem', 'Anchor');
  let target = record('Target', 'Original title');
  const previews = vi.fn(async () => ({
    [anchor.id]: { items: [target], total: 1, policyRevision: 1 },
  }));
  const query = vi.fn(async () => ({
    items: extraTag ? [target, extraTag] : [target],
    total: extraTag ? 2 : 1,
    policyRevision: 1,
  }));
  const labels = vi.fn(async () => ({ items: [], policyRevision: 1 }));
  const update = vi.fn(async () => anchor);
  const metadataRead = vi.fn(async () => targetMetadata);
  const shown = (revision: number) => ({
    ...anchor,
    version: revision,
    ...(hydrated
      ? {
          relationPreviews: {
            related: {
              items: [
                relationReferenceSchema.parse({
                  ...target,
                  values: {},
                  referenceLabel: String(target.values.name),
                  referenceReadable: true,
                  referencePresentation: { open: null, hasImage: false },
                }),
              ],
              total: extraTag ? 2 : 1,
              complete: !extraTag,
              atVersion: revision,
              policyRevision: metadata.policyRevision,
              modelRevision: metadata.modelRevision,
              dependencies: ['Target'],
            },
          },
        }
      : {}),
  });
  const displayed = ref<RecordEnvelope>();
  const pending = ref(false);
  const error = ref<unknown>();
  const Parent = defineComponent({
    props: { revision: { type: Number, default: 1 } },
    setup(props) {
      const current = () => displayed.value ?? shown(props.revision);
      provideRelationPreviews(
        () => metadata,
        () => [current()],
        () => ['related'],
        () => true,
        hydrated
          ? { pending: () => pending.value, error: () => error.value, retry() {}, legacy: false }
          : undefined,
      );
      return () =>
        h(RelationSection, {
          record: current(),
          metadata,
          relation,
          compact: !readonlyCard,
          chips: Boolean(extraTag),
        });
    },
  });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureLiveQueries(cache);
  view = mount(Parent, {
    attachTo: document.body,
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [collectionPreviewContext as symbol]: collection,
        [metadataPort as symbol]: { object: metadataRead },
        [relationsPort as symbol]: { previews, query },
        [recordsPort as symbol]: { labels, update },
        [filterBuilderViewPort as symbol]: { template: '<div/>' },
        [recordCreationViewPort as symbol]: { resolve: () => undefined },
      },
      stubs: {
        CopyValueButton: true,
        ClearValueButton: true,
        ImageValue: true,
        RouterLink: { template: '<a><slot /></a>' },
      },
    },
  });
  return {
    anchor,
    collection,
    previews,
    query,
    labels,
    metadataRead,
    update,
    rename: (name: string) => {
      target = { ...target, version: target.version + 1, values: { name } };
    },
    replace: () => {
      target = record('Target', 'Replacement');
    },
    targetId: () => target.id,
    refresh: () => {
      pending.value = true;
      displayed.value = clearRecordRelationPreviews(
        shown(1),
        { Target: [target.id] },
        {},
        true,
      ) as RecordEnvelope;
    },
    finish: () => {
      displayed.value = shown(2);
      pending.value = false;
    },
    deny: () => {
      error.value = new ApiError(403, 'forbidden', 'Denied');
    },
  };
}
it('loads a read-only relation page when the card collection opens beyond its hydration preview', async () => {
  const test = setup(true, 'many', true);
  await flushPromises();
  expect(test.query).not.toHaveBeenCalled();
  test.rename('Full collection title');
  test.collection.expanded.value = true;
  await flushPromises();
  expect(test.query).toHaveBeenCalledOnce();
  expect(
    view.findAll('input').some((input) => input.element.value === 'Full collection title'),
  ).toBe(true);
  expect(test.update).not.toHaveBeenCalled();
});
it('fills a read-only tag field from its authorized page when hydration provides a prefix', async () => {
  const test = setup(true, 'many', true, record('Target', 'Second record'));
  await flushPromises();
  expect(test.query).toHaveBeenCalledOnce();
  expect(view.findAll('[data-slot="itemText"]').map((tag) => tag.text())).toEqual([
    'Original title',
    'Second record',
  ]);
  test.deny();
  await flushPromises();
  expect(view.findAll('[data-slot="itemText"]')).toHaveLength(0);
  expect(test.update).not.toHaveBeenCalled();
});
it('keeps the rendered relation label throughout ordinary refresh and replaces it atomically; access errors clear it', async () => {
  const test = setup(true);
  await flushPromises();
  expect(view.getComponent(RelationInput).get('input').element.value).toBe('Original title');
  test.refresh();
  await flushPromises();
  expect(view.getComponent(RelationInput).get('input').element.value).toBe('Original title');
  expect(view.text()).not.toContain('…');
  expect(test.query).not.toHaveBeenCalled();
  expect(test.labels).not.toHaveBeenCalled();
  test.rename('Fresh title');
  test.finish();
  await flushPromises();
  expect(view.getComponent(RelationInput).get('input').element.value).toBe('Fresh title');
  test.refresh();
  test.deny();
  await flushPromises();
  expect(view.text()).not.toContain('Fresh title');
  expect(view.findAll('input').map((input) => input.element.value)).not.toContain('Fresh title');
});
it('keeps the muted collection action keyboard accessible and expands only on activation, then restores focus', async () => {
  const test = setup(true, 'many');
  await flushPromises();
  const action = view.get('.relation-table-field__expand');
  expect(view.getComponent(QuietButton).props('variant')).toBe('link');
  expect(view.getComponent(QuietButton).props('color')).toBe('neutral');
  expect(view.findComponent(UModal).exists()).toBe(false);
  expect(test.query).not.toHaveBeenCalled();
  (action.element as HTMLButtonElement).focus();
  await flushPromises();
  expect(document.activeElement).toBe(action.element);
  expect(view.findComponent(UModal).exists()).toBe(false);
  expect(view.findComponent(RelationInput).exists()).toBe(false);
  expect(test.update).not.toHaveBeenCalled();

  await action.trigger('click');
  await flushPromises();
  const modal = view.getComponent(UModal);
  expect(modal.props('open')).toBe(true);
  expect(test.query).not.toHaveBeenCalled();
  expect(view.findComponent(RelationInput).exists()).toBe(true);
  expect(test.update).not.toHaveBeenCalled();
  modal.vm.$emit('update:open', false);
  await flushPromises();
  expect(modal.props('open')).toBe(false);
  const closeEvent = new Event('closeAutoFocus', { cancelable: true });
  const content = modal.props('content') as { onCloseAutoFocus: (event: Event) => void };
  content.onCloseAutoFocus(closeEvent);
  expect(closeEvent.defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(action.element);
  expect(test.update).not.toHaveBeenCalled();
});
it('renders published hydration through the actual field without preview, page, label or target metadata HTTP', async () => {
  const test = setup(true);
  await flushPromises();
  expect(view.getComponent(RelationInput).get('input').element.value).toBe('Original title');
  expect(test.previews).not.toHaveBeenCalled();
  expect(test.query).not.toHaveBeenCalled();
  expect(test.labels).not.toHaveBeenCalled();
  expect(test.metadataRead).not.toHaveBeenCalled();
  expect(view.find('[role="alert"]').exists()).toBe(false);
});
it('loads full membership only on edit and never emits a truncated prefix as loaded or a PATCH value', async () => {
  const relationField = field('related', 'relation_many');
  const metadata = object([relationField]);
  const relation = {
    sourceObject: metadata.key,
    key: 'related',
    field: 'related',
    kind: 'many_to_many',
    direction: 'forward' as const,
    relatedObjects: ['Target'],
    cardinality: 'many' as const,
  };
  metadata.relations = [relation];
  const anchor = record(metadata.key, 'Anchor');
  const first = {
    ...record('Target', 'First'),
    values: {},
    referenceLabel: 'First',
    referenceReadable: true,
    referencePresentation: { open: null, hasImage: false },
  };
  const second = record('Target', 'Second');
  let finish!: (value: FieldValueSnapshot) => void;
  const fieldValue = vi.fn(
    () =>
      new Promise<FieldValueSnapshot>((resolve) => {
        finish = resolve;
      }),
  );
  const query = vi.fn(async () => ({ items: [first, second], total: 2, policyRevision: 1 }));
  const metadataRead = vi.fn(async () => ({ ...object(), key: 'Target' }));
  const labels = vi.fn();
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  view = mount(RelationInput, {
    props: {
      metadata,
      relation,
      field: relationField,
      record: anchor,
      compact: true,
      editingActive: false,
      currentPreview: {
        page: { items: [first], total: 2, complete: false },
        hydrated: true,
        pending: false,
        error: undefined,
        retry() {},
      },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: { object: metadataRead },
        [relationsPort as symbol]: { query },
        [recordsPort as symbol]: { labels, fieldValue },
        [filterBuilderViewPort as symbol]: { template: '<div/>' },
        [recordCreationViewPort as symbol]: { resolve: () => undefined },
      },
      stubs: { ImageValue: true, RouterLink: true, CopyValueButton: true },
    },
  });
  await flushPromises();
  expect(view.findAll('input').map(({ element }) => element.value)).toContain('First');
  expect(query).not.toHaveBeenCalled();
  expect(fieldValue).not.toHaveBeenCalled();
  expect(metadataRead).not.toHaveBeenCalled();
  expect(labels).not.toHaveBeenCalled();
  expect(view.emitted('loaded')).toBeUndefined();
  await view.findAll('button')[0]!.trigger('click');
  expect(view.emitted('update:modelValue')).toBeUndefined();
  await view.setProps({ editingActive: true });
  await flushPromises();
  expect(fieldValue).toHaveBeenCalledOnce();
  expect(query).not.toHaveBeenCalled();
  expect(view.emitted('loaded')).toBeUndefined();
  finish({
    objectKey: metadata.key,
    recordId: anchor.id,
    fieldKey: relation.field,
    atVersion: anchor.version,
    modelRevision: metadata.modelRevision,
    policyRevision: metadata.policyRevision,
    value: [first.id, second.id],
  });
  await flushPromises();
  expect(view.emitted('loaded')?.at(-1)).toEqual([[first.id, second.id]]);
});
it('feeds the actual compact relation input from the batched column preview without per-row page or label reads', async () => {
  const test = setup();
  await flushPromises();
  expect(test.previews).toHaveBeenCalledOnce();
  expect(test.query).not.toHaveBeenCalled();
  expect(test.labels).not.toHaveBeenCalled();
  expect(view.getComponent(RelationInput).get('input').element.value).toBe('Original title');
  await view.setProps({ revision: 2 });
  await invalidateRecords(cache, { WorkItem: [test.anchor.id] }, {});
  await flushPromises();
  expect(test.previews).toHaveBeenCalledOnce();
  expect(test.query).not.toHaveBeenCalled();
  expect(test.labels).not.toHaveBeenCalled();
  expect(view.find('[role="alert"]').exists()).toBe(false);
});
it('refreshes target titles and changed membership through the same preview without redundant labels', async () => {
  const test = setup();
  await flushPromises();
  test.rename('New title');
  await invalidateRecords(cache, { Target: [test.targetId()] }, {});
  await flushPromises();
  expect(view.getComponent(RelationInput).get('input').element.value).toBe('New title');
  test.replace();
  await invalidateRecords(
    cache,
    { WorkItem: [test.anchor.id], Target: [test.targetId()] },
    { WorkItem: [test.anchor.id], Target: [test.targetId()] },
  );
  await flushPromises();
  expect(view.getComponent(RelationInput).get('input').element.value).toBe('Replacement');
  expect(test.previews).toHaveBeenCalledTimes(3);
  expect(test.query).not.toHaveBeenCalled();
  expect(test.labels).not.toHaveBeenCalled();
});

it.each([
  { cardinality: 'one' as const, polymorphic: false, compact: false },
  { cardinality: 'many' as const, polymorphic: false, compact: false },
  { cardinality: 'one' as const, polymorphic: true, compact: false },
  { cardinality: 'many' as const, polymorphic: true, compact: true },
])(
  'saves a newly created relation without waiting for blur: %o',
  async ({ cardinality, polymorphic, compact }) => {
    const metadata = object([
      field('related', cardinality === 'many' ? 'relation_many' : 'relation'),
    ]);
    const relation = {
      sourceObject: metadata.key,
      key: 'related',
      field: 'related',
      kind: polymorphic
        ? `polymorphic_to_${cardinality}`
        : cardinality === 'many'
          ? 'many_to_many'
          : 'many_to_one',
      direction: 'forward' as const,
      relatedObjects: polymorphic ? ['Target', 'Other'] : ['Target'],
      cardinality,
    };
    metadata.relations = [relation];
    const anchor = record(metadata.key, 'Anchor');
    const previous = record('Target', 'Previous');
    const child = record('Target', 'Created');
    const reference = (item: RecordEnvelope) =>
      polymorphic ? { objectKey: item.objectKey, recordId: item.id } : item.id;
    const before = cardinality === 'many' ? [reference(previous)] : null;
    const after =
      cardinality === 'many' ? [reference(previous), reference(child)] : reference(child);
    anchor.values.related = before;

    const open = vi.fn(async () => child);
    const clear = vi.fn();
    const update = vi.fn(
      async (
        _object: string,
        _id: string,
        version: number,
        _revision: string,
        values: RecordValues,
      ) => {
        expect(values).toEqual({
          related:
            cardinality === 'many' ? { add: [reference(child)], remove: [] } : reference(child),
        });
        return { ...anchor, version: version + 1, values: { ...anchor.values, related: after } };
      },
    );
    const fieldValue = vi.fn(async () => ({
      objectKey: metadata.key,
      recordId: anchor.id,
      fieldKey: 'related',
      atVersion: anchor.version,
      modelRevision: metadata.modelRevision,
      policyRevision: metadata.policyRevision,
      value: before,
    }));
    const items = cardinality === 'many' ? [previous] : [];
    const query = vi.fn(async () => ({ items, total: items.length }));
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    configureLiveQueries(cache);
    cache.setQueryData(['metadata', 'object', metadata.key], metadata);
    view = mount(RelationSection, {
      attachTo: document.body,
      props: { metadata, relation, record: anchor, compact },
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [metadataPort as symbol]: {
            object: async (key: string) => ({ ...object(), key }),
          },
          [relationsPort as symbol]: { query, candidates: query },
          [recordsPort as symbol]: {
            labels: async () => ({ items: [] }),
            fieldValue,
            update,
          },
          [filterBuilderViewPort as symbol]: { template: '<div />' },
          [recordCreationViewPort as symbol]: {
            resolve: () => defineComponent({ template: '<div />' }),
          },
          [recordCreationPanel as symbol]: { open },
          [inlineDraftContext as symbol]: { change: vi.fn(), clear, setBusy: vi.fn() },
        },
        stubs: { ImageValue: true, RouterLink: true, CopyValueButton: true },
      },
    });
    await flushPromises();
    if (compact) {
      await view.get('.relation-table-field__expand').trigger('click');
      await flushPromises();
    }
    clear.mockClear();
    await view.getComponent(RelationInput).get('button[aria-label="create"]').trigger('click');
    await flushPromises();
    expect(open).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledWith('related');
  },
);
