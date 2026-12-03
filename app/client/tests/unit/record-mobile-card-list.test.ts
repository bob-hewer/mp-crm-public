// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { ref } from 'vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from './fixtures';

const mobile = ref(true);
vi.mock('@core/layouts/use-mobile-layout', () => ({ useMobileLayout: () => mobile }));
vi.mock('@core/relations/use-relation-previews', () => ({ provideRelationPreviews: () => {} }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
  }),
}));

const record = (id: string): RecordEnvelope => ({
  id,
  objectKey: 'WorkItem',
  version: 1,
  values: { name: id, note: 'note' },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
});

it('renders actual record cards rather than a horizontally scrolling table in mobile mode', async () => {
  const view = shallowMount(RecordTable, {
    props: {
      metadata: object([field('name'), field('note')]),
      layout: { formatVersion: 3, entity: 'WorkItem', kind: 'list', fields: ['name', 'note'] },
      records: [record('First'), record('Second')],
      columnKeys: ['name', 'note'],
    },
    global: {
      renderStubDefaultSlot: true,
      stubs: { RecordDraftScope: { props: ['record', 'metadata'], template: '<slot />' } },
    },
  });
  try {
    expect(view.find('.record-mobile-list').exists()).toBe(true);
    expect(view.find('table').exists()).toBe(false);
    expect(view.findAll('.record-mobile-item')).toHaveLength(2);
    expect(view.findAll('.record-mobile-item__title')[0]!.text()).toContain('First');
    expect(view.findAll('.record-mobile-item__label').map((item) => item.text())).toEqual([
      'note',
      'note',
    ]);
    await view.find('.record-mobile-item__title').trigger('click');
    expect(view.emitted('open')).toEqual([['First']]);
    await view.setProps({ records: [record('Third')] });
    expect(view.findAll('.record-mobile-item')).toHaveLength(1);
  } finally {
    view.unmount();
  }
});
