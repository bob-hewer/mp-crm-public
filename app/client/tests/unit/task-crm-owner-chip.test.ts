// @vitest-environment happy-dom
import { computed } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import TaskCrmOwner from '@core/records/views/TaskCrmOwner.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from './fixtures';

vi.mock(import('@core/i18n/ui-text'), async (original) => ({
  ...(await original()),
  useUiText: () => (key: string) => key,
}));
vi.mock('@core/metadata/use-object-definitions', () => ({
  useObjectDefinitions: () =>
    computed(() => ({
      Contact: { ui: { color: '#8443aa' } },
      Order: { ui: { color: '#27a755' } },
    })),
}));
const move = vi.hoisted(() => vi.fn());
vi.mock('@core/records/use-crm-branch-move', () => ({
  useCrmBranchMove: () => ({ move, disclosure: {} }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

it('colors each CRM chip by its own object and restricts unlink to editable task links', async () => {
  const descriptor = object([field('contexts', 'relation_many')]);
  descriptor.actions.update = true;
  descriptor.relations = [
    {
      key: 'contexts',
      field: 'contexts',
      sourceObject: 'Task',
      relatedObjects: ['Contact', 'Order'],
      cardinality: 'many',
      direction: 'forward',
      kind: 'polymorphic_to_many',
    },
  ];
  const base: RecordEnvelope = {
    objectKey: 'Task',
    id: 'task',
    version: 1,
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    values: {},
  };
  const owners = ['Contact', 'Order'].map((objectKey, index) => ({
    version: 1,
    deletedAt: null,
    objectKey,
    id: String(index),
    referenceLabel: objectKey,
    referenceReadable: index === 0,
    referencePresentation: {
      open: index === 0 ? ('record' as const) : null,
      hasImage: false,
      ...(index === 0 && { color: '#9240d1' }),
    },
    values: {},
  }));
  const record = {
    ...base,
    relationPreviews: {
      contexts: {
        items: owners,
        total: 2,
        complete: true,
        atVersion: 1,
        policyRevision: 1,
        modelRevision: 'test',
        dependencies: [],
      },
    },
  };
  const wrapper = mount(TaskCrmOwner, {
    props: { record, metadata: descriptor },
    global: { stubs: { AppIcon: true, ConfirmDialog: true, RecordPicker: true } },
  });
  try {
    const tags = wrapper.findAll<HTMLElement>('[data-slot=item]');
    expect(tags.map((tag) => tag.element.style.getPropertyValue('--reference-color'))).toEqual([
      '#9240d1',
      '#27a755',
    ]);
    expect(tags).toHaveLength(2);
    expect(tags[0]!.attributes('data-disabled')).toBeUndefined();
    expect(tags[1]!.attributes('data-disabled')).toBe('');
    await tags[1]!.get('[data-slot=itemDelete]').trigger('click');
    expect(move).not.toHaveBeenCalled();
    move.mockResolvedValueOnce(false);
    await tags[0]!.get('[data-slot=itemDelete]').trigger('click');
    expect(move).toHaveBeenCalledWith(record, descriptor.modelRevision, {
      linkOnly: true,
      crmObject: 'Contact',
      crmRecordId: undefined,
      detachRecord: true,
    });
    await flushPromises();
    expect(wrapper.findAll('[data-slot=itemText]').map((node) => node.text())).toEqual([
      'Contact',
      'Order',
    ]);
    for (const patch of [{ values: { isCrmRoot: true } }, { deletedAt: '2026-03-01' }]) {
      await wrapper.setProps({ record: { ...record, ...patch } });
      expect(wrapper.findAll('[data-slot=itemDelete]:not(:disabled)')).toHaveLength(0);
    }
    await wrapper.setProps({
      record,
      metadata: { ...descriptor, actions: { ...descriptor.actions, update: false } },
    });
    expect(wrapper.findAll('[data-slot=itemDelete]:not(:disabled)')).toHaveLength(0);
  } finally {
    wrapper.unmount();
  }
});
