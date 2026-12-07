// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { ref } from 'vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import { resolveTableColumnWidths } from '@core/records/use-table-columns';
import { field, object } from './fixtures';
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({ default: { template: '<input />' } }));
vi.mock('@core/records/views/TableFieldPreview.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/forms/PreviewFieldValue.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/forms/RecordDraftScope.vue', () => ({ default: { template: '<slot />' } }));
vi.mock('@core/records/views/InlineFieldEditor.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/relations/views/RelationField.vue', () => ({ default: { template: '<span />' } }));

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_object: string, key: string) => key }),
}));
vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ busy: ref(false) }),
}));
vi.mock('@core/relations/use-relation-previews', () => ({ provideRelationPreviews: () => {} }));

const stubs = { Primitive: false, ScrollAreaRoot: false, ScrollAreaViewport: false };

it('enables sortable computed headers by default and respects explicit opt-out', async () => {
  const wrapper = shallowMount(RecordTable, {
    global: { stubs },
    props: {
      metadata: object([field('total', 'rollup', { computed: true, resultType: 'currency' })]),
      layout: { formatVersion: 3, entity: 'WorkItem', kind: 'list', fields: ['total'] },
      records: [
        {
          id: 'row',
          objectKey: 'WorkItem',
          version: 1,
          values: { total: '10' },
          createdAt: '',
          updatedAt: '',
          createdBy: null,
          updatedBy: null,
          deletedAt: null,
        },
      ],
    },
  });
  expect(wrapper.get('th[data-column-key="name"]').text()).toBe('name');
  await wrapper.get('.table-column-heading').trigger('click');
  expect(wrapper.emitted('sort')).toEqual([['total']]);
  await wrapper.setProps({ sortable: false });
  expect(wrapper.find('.table-column-heading').exists()).toBe(false);
  await wrapper.setProps({ columnLabels: { total: 'Balance' } });
  expect(wrapper.get('th[data-column-key="total"]').text()).toBe('Balance');
  wrapper.unmount();
});

it('resizes the last column and starts keyboard resizing from the saved template width', async () => {
  const wrapper = shallowMount(RecordTable, {
    global: { stubs },
    props: {
      metadata: object([field('name'), field('status', 'enum')]),
      layout: {
        formatVersion: 3,
        entity: 'WorkItem',
        kind: 'list',
        blocks: [
          {
            key: 'main',
            rows: [
              {
                key: 'row',
                columns: [
                  { key: 'name', fields: ['name'], width: 350 },
                  { key: 'status', fields: ['status'], width: 420 },
                ],
              },
            ],
          },
        ],
      },
      records: [],
    },
  });
  await wrapper
    .get('th[data-column-key="name"] .table-column-resize')
    .trigger('keydown', { key: 'ArrowRight' });
  expect(wrapper.emitted('resize')?.at(-1)).toEqual(['name', 360]);
  await wrapper
    .get('th[data-column-key="status"] .table-column-resize')
    .trigger('keydown', { key: 'ArrowLeft' });
  expect(wrapper.emitted('resize')?.at(-1)).toEqual(['status', 410]);
  wrapper.unmount();
});

it('uses a 320px automatic floor and distributes free space without overriding manual widths', () => {
  const keys = ['name', 'status', 'phone'];
  expect(resolveTableColumnWidths(keys, {}, 1200, 60)).toEqual({
    name: 380,
    status: 380,
    phone: 380,
  });
  expect(resolveTableColumnWidths(keys, {}, 900, 60)).toEqual({
    name: 320,
    status: 320,
    phone: 320,
  });
  expect(resolveTableColumnWidths(keys, { name: 180 }, 1200, 60)).toEqual({
    name: 180,
    status: 480,
    phone: 480,
  });
  expect(resolveTableColumnWidths(keys, { name: 180, status: 220, phone: 240 }, 1200, 60)).toEqual({
    name: 180,
    status: 220,
    phone: 740,
  });
  expect(resolveTableColumnWidths(keys, {}, 1201, 60)).toEqual({
    name: 381,
    status: 380,
    phone: 380,
  });
});
