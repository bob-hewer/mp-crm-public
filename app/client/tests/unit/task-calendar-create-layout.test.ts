// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordTagRow from '@core/records/views/RecordTagRow.vue';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));

it('submits shared tags from the standard creation card even when tags are hidden from ordinary fields', async () => {
  const tags = field('sharedTags', 'relation_many');
  tags.presentation.create = false;
  const metadata = object([tags]);
  metadata.relations.push({
    field: tags.key,
    key: tags.key,
    sourceObject: metadata.key,
    relatedObjects: ['Tag'],
    cardinality: 'many',
    kind: 'many_to_many',
    direction: 'forward',
    sharedTags: true,
  });
  const form = mount(RecordForm, {
    props: {
      descriptor: metadata,
      layout: { formatVersion: 3, entity: metadata.key, kind: 'create', fields: [] },
    },
    global: {
      provide: { [fieldsPort as symbol]: runtime, [recordsPort as symbol]: {} },
      stubs: { RecordTagRow: true, UButton: true },
    },
  });
  const id = '00000000-0000-4000-8000-000000000001';
  form.getComponent(RecordTagRow).vm.$emit('update:draftTags', [{ id }]);
  expect(form.vm.collect()).toEqual({ sharedTags: [id] });
  form.unmount();
});

it('keeps changes from the shared header local until the explicit creation save', async () => {
  const metadata = object([field('completed', 'boolean')]);
  const form = mount(RecordForm, {
    props: {
      descriptor: metadata,
      headerFields: true,
      explicitSave: true,
      externalActions: true,
      layout: { formatVersion: 3, entity: metadata.key, kind: 'detail', fields: ['completed'] },
    },
    global: {
      provide: { [fieldsPort as symbol]: runtime, [recordsPort as symbol]: {} },
      stubs: { UButton: true },
    },
  });

  form.vm.setHeaderValues({ completed: true });
  expect(form.vm.values.completed).toBe(true);
  await form.get('form').trigger('submit');
  expect(form.emitted('save')).toBeUndefined();
  form.vm.submit();
  expect(form.emitted('save')).toEqual([[{ completed: true }]]);
  form.unmount();
});
