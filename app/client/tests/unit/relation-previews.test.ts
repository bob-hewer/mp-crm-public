// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import {
  provideRelationPreviews,
  useRelationPreviews,
} from '@core/relations/use-relation-previews';
import { relationsPort } from '@core/runtime/ports';
import type { RecordEnvelope } from '@core/records/contracts';
import { object, field } from './fixtures';

it.each([10, 50, 100])('indexes %i rows once for ten hydrated relation columns', async (count) => {
  let identities = 0;
  const keys = Array.from({ length: 10 }, (_, index) => `relation${index}`);
  const metadata = object(keys.map((key) => field(key, 'relation_many')));
  const rows: RecordEnvelope[] = Array.from({ length: count }, (_, index) => ({
    objectKey: metadata.key,
    get id() {
      identities++;
      return String(index);
    },
    version: 1,
    values: {},
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    relationPreviews: Object.fromEntries(
      keys.map((key) => [
        key,
        {
          items: [],
          total: 0,
          complete: true,
          atVersion: 1,
          policyRevision: metadata.policyRevision,
          modelRevision: metadata.modelRevision,
          dependencies: ['Target'],
        },
      ]),
    ),
  }));
  const Probe = defineComponent({
    setup() {
      const read = useRelationPreviews()!;
      return () =>
        h(
          'output',
          Array.from({ length: count }, (_, index) =>
            keys.map((key) => read(String(index), key).page?.total),
          )
            .flat()
            .join(','),
        );
    },
  });
  const Parent = defineComponent({
    setup() {
      provideRelationPreviews(
        () => metadata,
        () => rows,
        () => keys,
        () => true,
        { legacy: false, pending: () => false, error: () => undefined, retry: () => {} },
      );
      return () => h(Probe);
    },
  });
  const cache = new QueryClient();
  const previews = vi.fn();
  const wrapper = mount(Parent, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [relationsPort as symbol]: { previews } },
    },
  });
  await flushPromises();
  expect(wrapper.get('output').text().split(',')).toHaveLength(count * 10);
  expect(identities).toBe(count);
  expect(previews).not.toHaveBeenCalled();
  wrapper.unmount();
  cache.clear();
});

it('loads a relation column as one batch and keeps its cache when row versions change', async () => {
  const metadata = object([field('related', 'relation_many')]);
  metadata.relations = [
    {
      sourceObject: 'WorkItem',
      key: 'related',
      field: 'related',
      kind: 'many_to_many',
      direction: 'forward',
      relatedObjects: ['Target'],
      cardinality: 'many',
    },
  ];
  const rows: RecordEnvelope[] = Array.from({ length: 20 }, (_, index) => ({
    objectKey: 'WorkItem',
    id: String(index),
    version: 1,
    values: {},
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  }));
  const previews = vi.fn(async (_descriptor, anchors: { recordId: string }[]) =>
    Object.fromEntries(
      anchors.map((anchor) => [anchor.recordId, { items: [], total: 0, policyRevision: 1 }]),
    ),
  );
  const Probe = defineComponent({
    setup() {
      const preview = useRelationPreviews()!;
      return () => h('output', String(preview('0', 'related').pending));
    },
  });
  const Parent = defineComponent({
    props: { revision: { type: Number, default: 1 }, active: { type: Boolean, default: true } },
    setup(props) {
      provideRelationPreviews(
        () => metadata,
        () => rows.map((row) => ({ ...row, version: props.revision })),
        () => ['related'],
        () => props.active,
      );
      return () => h(Probe);
    },
  });
  const cache = new QueryClient();
  const wrapper = mount(Parent, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [relationsPort as symbol]: { previews } },
    },
  });
  await flushPromises();
  expect(previews).toHaveBeenCalledTimes(1);
  expect(previews.mock.calls[0]?.[1]).toHaveLength(20);
  expect(wrapper.get('output').text()).toBe('false');
  await wrapper.setProps({ revision: 2 });
  await flushPromises();
  expect(previews).toHaveBeenCalledTimes(1);
  expect(wrapper.get('output').text()).toBe('false');
  await wrapper.setProps({ active: false });
  await cache.invalidateQueries({ queryKey: ['records'] });
  await flushPromises();
  expect(previews).toHaveBeenCalledTimes(1);
  await wrapper.setProps({ active: true });
  await flushPromises();
  expect(previews).toHaveBeenCalledTimes(2);
  expect(wrapper.get('output').text()).toBe('false');
  wrapper.unmount();
  cache.clear();
});

it('treats null and unrequested modern coverage as no-probe states and retries only the root owner', async () => {
  const metadata = object([field('related', 'relation_many')]);
  metadata.relations = [
    {
      sourceObject: metadata.key,
      key: 'related',
      field: 'related',
      kind: 'many_to_many',
      direction: 'forward',
      relatedObjects: ['Target'],
      cardinality: 'many',
    },
  ];
  const rows: RecordEnvelope[] = ['denied', 'unrequested', 'empty'].map((id) => {
    const relationPreviews: NonNullable<RecordEnvelope['relationPreviews']> = {};
    if (id === 'denied') relationPreviews.related = null;
    if (id === 'empty')
      relationPreviews.related = {
        items: [],
        total: 0,
        complete: true,
        atVersion: 1,
        policyRevision: metadata.policyRevision,
        modelRevision: metadata.modelRevision,
        dependencies: ['Target'],
      };
    return {
      objectKey: metadata.key,
      id,
      version: 1,
      values: {},
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
      relationPreviews,
    };
  });
  const previews = vi.fn();
  const retry = vi.fn();
  let states!: ReturnType<NonNullable<ReturnType<typeof useRelationPreviews>>>[];
  const Probe = defineComponent({
    setup() {
      const read = useRelationPreviews()!;
      return () => {
        states = rows.map((row) => read(row.id, 'related'));
        return h('div');
      };
    },
  });
  const Parent = defineComponent({
    setup() {
      provideRelationPreviews(
        () => metadata,
        () => rows,
        () => ['related'],
        () => true,
        { pending: () => true, error: () => undefined, retry },
      );
      return () => h(Probe);
    },
  });
  const cache = new QueryClient();
  const wrapper = mount(Parent, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [relationsPort as symbol]: { previews } },
    },
  });
  await flushPromises();
  expect(previews).not.toHaveBeenCalled();
  expect(states.map((state) => state.hydrated)).toEqual([true, true, true]);
  expect(states[0]?.unavailable).toBe(true);
  expect(states[0]?.pending).toBe(false);
  expect(states[1]?.page).toBeUndefined();
  expect(states[2]?.page).toMatchObject({ items: [], total: 0, complete: true });
  states[1]!.retry();
  expect(retry).toHaveBeenCalledOnce();
  wrapper.unmount();
  cache.clear();
});
