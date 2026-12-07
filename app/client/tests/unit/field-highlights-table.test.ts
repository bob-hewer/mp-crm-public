// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import { shallowMount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordTable from '@core/records/views/RecordTable.vue';
import { FieldEditing, fieldEditingPort } from '@core/fields/field-editing';
import { FieldHighlights, fieldHighlightsPort } from '@core/fields/field-highlight';
import { relationsPort } from '@core/runtime/ports';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from './fixtures';
afterEach(() => vi.restoreAllMocks());
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_: string, key: string) => key }),
}));

it('glows the visible title and collection cell on a committed update without opening a card or expanding the collection', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1024);
  const metadata = object([field('name'), field('tags', 'string_array')]);
  const row: RecordEnvelope = {
    objectKey: metadata.key,
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'Before', tags: ['one'] },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  const cache = new QueryClient();
  cache.setQueryData(['records', metadata.key, 'page'], { items: [row], total: 1 });
  const highlights = new FieldHighlights();
  const editing = new FieldEditing(cache, highlights);
  const view = shallowMount(RecordTable, {
    props: {
      metadata,
      records: [row],
      layout: { formatVersion: 3, entity: metadata.key, kind: 'list', fields: ['name', 'tags'] },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [fieldEditingPort as symbol]: editing,
        [fieldHighlightsPort as symbol]: highlights,
        [relationsPort as symbol]: { previews: vi.fn() },
      },
      stubs: {
        Primitive: false,
        ScrollAreaRoot: false,
        ScrollAreaViewport: false,
        RecordFieldShell: false,
        TableRecordField: false,
        RecordDraftScope: { template: '<slot/>' },
      },
    },
  });
  await nextTick();
  const title = view.get('[data-field-key="name"]');
  const collection = view.get('.table-collection-preview');
  const fields = (record: RecordEnvelope) =>
    ['name', 'tags'].map((fieldKey) => ({
      objectKey: record.objectKey,
      recordId: record.id,
      fieldKey,
      generation: 0,
      editors: [],
      exclusive: null,
      revoked: [],
      record,
      value: record.values[fieldKey],
    }));
  editing.receive({ type: 'field.ack', fields: fields(row) });
  await nextTick();
  expect(title.attributes('data-highlight')).toBeUndefined();
  expect(collection.attributes('data-highlight')).toBeUndefined();
  editing.receive({
    type: 'records.changed',
    fields: fields({ ...row, version: 2, values: { name: 'After', tags: ['two'] } }),
  });
  await nextTick();
  expect(title.attributes('data-highlight')).toBe('1');
  expect(collection.attributes('data-highlight')).toBe('1');
  expect(collection.element.closest('.table-record-field__body')).toBeNull();
  expect(view.emitted('open')).toBeUndefined();
  view.unmount();
  editing.clear();
  cache.clear();
});
