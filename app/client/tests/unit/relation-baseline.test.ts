// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { useRelationBaseline } from '@core/relations/use-relation-baseline';
import { recordsPort } from '@core/runtime/ports';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import { cachedRelationValue } from '@core/relations/relation-values';
import { object } from './fixtures';
import type { FieldValueRequest, FieldValueSnapshot } from '@core/fields/field-value-snapshot';
import type { RelationDescriptor } from '@core/metadata/contracts';

const anchor = '00000000-0000-4000-8000-000000000001';
const target = '00000000-0000-4000-8000-000000000002';
const descriptor: RelationDescriptor = {
  sourceObject: 'Order',
  key: 'contacts',
  field: 'contacts',
  kind: 'many_to_many',
  direction: 'forward',
  relatedObjects: ['Contact'],
  cardinality: 'many',
};
let cache: QueryClient;
let view: VueWrapper;
afterEach(() => {
  view?.unmount();
  cache?.clear();
});
function value(input: FieldValueRequest, ids: string[]): FieldValueSnapshot {
  return { ...input, atVersion: input.expectedVersion, value: ids };
}

function setup(fieldValue: (input: FieldValueRequest) => Promise<FieldValueSnapshot>) {
  const enabled = ref(false);
  const version = ref(1);
  let baseline!: ReturnType<typeof useRelationBaseline>;
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  configureLiveQueries(cache);
  view = mount(
    defineComponent({
      setup() {
        baseline = useRelationBaseline(
          () => ({ descriptor, anchor: { objectKey: 'Order', recordId: anchor } }),
          () => ({
            expectedVersion: version.value,
            policyRevision: 1,
            modelRevision: 'a'.repeat(64),
          }),
          () => enabled.value,
        );
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [recordsPort as symbol]: { fieldValue } },
      },
    },
  );
  return { enabled, version, baseline };
}

it('loads only on explicit activation and refreshes target membership through existing invalidation', async () => {
  let ids = Array.from({ length: 1000 }, () => crypto.randomUUID());
  const fieldValue = vi.fn(async (input: FieldValueRequest) => value(input, ids));
  const state = setup(fieldValue);
  await flushPromises();
  expect(fieldValue).not.toHaveBeenCalled();
  state.enabled.value = true;
  await flushPromises();
  expect(state.baseline.data.value?.value).toEqual(ids);
  ids = ids.slice(1);
  await invalidateRecords(cache, { Contact: [target] });
  await flushPromises();
  expect(fieldValue).toHaveBeenCalledTimes(2);
  expect(state.baseline.data.value?.value).toEqual(ids);
});

it('does not let a delayed old-version snapshot replace the current field value', async () => {
  let resolve!: (snapshot: FieldValueSnapshot) => void;
  let pending!: FieldValueRequest;
  const fieldValue = vi.fn((input: FieldValueRequest) => {
    if (input.expectedVersion === 1) {
      pending = input;
      return new Promise<FieldValueSnapshot>((done) => {
        resolve = done;
      });
    }
    return Promise.resolve(value(input, []));
  });
  const state = setup(fieldValue);
  state.enabled.value = true;
  await flushPromises();
  state.version.value = 2;
  await flushPromises();
  expect(state.baseline.data.value?.atVersion).toBe(2);
  resolve(value(pending, [target]));
  await flushPromises();
  expect(state.baseline.data.value?.atVersion).toBe(2);
  expect(state.baseline.data.value?.value).toEqual([]);
});

it('offers the complete snapshot to the existing field-editing owner only with current proof', () => {
  cache = new QueryClient();
  const metadata = {
    ...object(),
    key: 'Order',
    modelRevision: 'a'.repeat(64),
    relations: [descriptor],
  };
  cache.setQueryData(['metadata', 'object', 'Order'], metadata);
  cache.setQueryData(['records', 'Order', 'one', anchor], {
    id: anchor,
    objectKey: 'Order',
    version: 3,
    values: {},
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  });
  const location = { descriptor, anchor: { objectKey: 'Order', recordId: anchor } };
  const input = {
    ...location.anchor,
    fieldKey: 'contacts',
    expectedVersion: 3,
    modelRevision: metadata.modelRevision,
    policyRevision: metadata.policyRevision,
  };
  const key = ['records', 'relation', location, 'value', input];
  const address = { ...location.anchor, fieldKey: 'contacts' };
  cache.setQueryData(key, value(input, [target]));
  expect(cachedRelationValue(cache, address)).toEqual({ value: [target] });
  for (const changed of [
    { atVersion: 2 },
    { policyRevision: metadata.policyRevision + 1 },
    { modelRevision: 'b'.repeat(64) },
    { fieldKey: 'other' },
  ]) {
    cache.setQueryData(key, { ...value(input, [target]), ...changed });
    expect(cachedRelationValue(cache, address)).toBeUndefined();
  }
});

it('restores an editable UUID baseline from complete polymorphic inverse card previews', () => {
  cache = new QueryClient();
  const inverse: RelationDescriptor = {
    ...descriptor,
    sourceObject: 'ServiceItem',
    key: 'contexts',
    field: 'services',
    kind: 'polymorphic_to_many',
    direction: 'reverse',
    relatedObjects: ['ServiceItem'],
  };
  const metadata = { ...object(), key: 'Order', relations: [inverse] };
  cache.setQueryData(['metadata', 'object', 'Order'], metadata);
  cache.setQueryData(['records', 'Order', 'one', anchor], {
    id: anchor,
    objectKey: 'Order',
    version: 3,
    values: {},
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    relationPreviews: {
      services: {
        items: [
          {
            objectKey: 'ServiceItem',
            id: target,
            version: 1,
            deletedAt: null,
            values: {},
            referenceLabel: 'Service',
            referenceReadable: true,
            referencePresentation: { open: 'record', hasImage: false },
          },
        ],
        total: 1,
        complete: true,
        dependencies: ['ServiceItem'],
        atVersion: 3,
        policyRevision: metadata.policyRevision,
        modelRevision: metadata.modelRevision,
      },
    },
  });
  expect(
    cachedRelationValue(cache, { objectKey: 'Order', recordId: anchor, fieldKey: 'services' }),
  ).toEqual({ value: [target] });
});
