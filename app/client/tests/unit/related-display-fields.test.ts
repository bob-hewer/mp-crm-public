// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import {
  useRelatedDisplayFields,
  useRelatedDisplayRecords,
} from '@core/relations/related-display-fields';
import { invalidateRecords } from '@core/query/invalidation';
import { metadataPort, relationsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
  }),
}));

it('projects only readable single-related fields and reloads them after target commits', async () => {
  const source = object([
    field('contact', 'relation'),
    field('many', 'relation_many'),
    field('denied', 'relation', { api: { read: false, write: false } }),
  ]);
  const target = {
    ...object([
      field('name'),
      field('phone'),
      field('starts', 'datetime', { schedulePart: true }),
      field('ends', 'datetime', { schedulePart: true }),
      field('secret', 'short_text', { api: { read: false, write: false } }),
    ]),
    key: 'Contact',
  };
  target.ui.schedule = {
    enabled: true,
    defaultView: 'week',
    startField: 'starts',
    endField: 'ends',
  };
  source.relations = source.fields.map((item) => ({
    sourceObject: source.key,
    field: item.key,
    key: item.key,
    relatedObjects: [target.key],
    direction: 'forward',
    kind: 'many_to_one',
    cardinality: item.key === 'many' ? 'many' : 'one',
  }));
  const row = { objectKey: source.key, id: 'a', values: {}, version: 1, deletedAt: null };
  let phone = '101';
  let readable = true;
  const previews = vi.fn(async () => ({
    a: {
      items: [
        { ...row, objectKey: target.key, id: 'b', values: { phone }, referenceReadable: readable },
      ],
    },
  }));
  const probe = defineComponent({
    setup() {
      const options = useRelatedDisplayFields(() => source);
      const exported = useRelatedDisplayFields(() => source, 'export');
      const records = useRelatedDisplayRecords(
        () => options.value,
        () => [row],
        () => true,
      );
      return () =>
        h(
          'output',
          { 'data-export': exported.value.map((item) => item.label).join(',') },
          [
            options.value.map((item) => [item.key, item.localLabel].join('=')).join(','),
            String(records.value.get('contact')?.get('a')?.values['phone'] ?? ''),
          ].join('|'),
        );
    },
  });
  const cache = new QueryClient();
  const wrapper = mount(probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: { catalogue: async () => ({ objects: [source, target] }) },
        [relationsPort as symbol]: { previews },
      },
    },
  });
  await vi.waitFor(() =>
    expect(wrapper.text()).toBe(
      'contact.name=name,contact.phone=phone,contact.starts=recordSchedule|101',
    ),
  );
  expect(wrapper.attributes('data-export')).toBe(
    'contact.name,contact.phone,contact.starts,contact.ends',
  );
  expect(previews).toHaveBeenCalledTimes(1);
  phone = '202';
  await invalidateRecords(cache, { Contact: ['b'] });
  await vi.waitFor(() =>
    expect(wrapper.text()).toBe(
      'contact.name=name,contact.phone=phone,contact.starts=recordSchedule|202',
    ),
  );
  readable = false;
  await invalidateRecords(cache, { WorkItem: ['a'] });
  await vi.waitFor(() =>
    expect(wrapper.text()).toBe(
      'contact.name=name,contact.phone=phone,contact.starts=recordSchedule|',
    ),
  );
  wrapper.unmount();
  await flushPromises();
  cache.clear();
});
