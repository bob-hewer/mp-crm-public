// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { defineComponent, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { useCrmBranchMove } from '@core/records/use-crm-branch-move';
import { recordsPort } from '@core/runtime/ports';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, timeZone: ref('UTC') }),
}));
const task = {
  objectKey: 'Task',
  id: 'branch',
  version: 4,
  createdAt: '',
  updatedAt: '',
  deletedAt: null,
  createdBy: null,
  updatedBy: null,
  values: {},
};
it('keeps the branch unchanged on cancellation and retries the same version only after confirmation', async () => {
  const moveTaskToList = vi.fn(async (_id: string, input: { confirmed: boolean }) => ({
    confirmationRequired: !input.confirmed,
    record: input.confirmed ? task : null,
    contextRequired: false,
  }));
  const cache = new QueryClient();
  const component = defineComponent({ setup: useCrmBranchMove, template: '<div />' });
  const wrapper = mount(component, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordsPort as symbol]: { moveTaskToList } },
    },
  });
  try {
    const target = { crmObject: 'Artist', crmRecordId: 'album', linkOnly: true };
    const cancelled = wrapper.vm.move(task, 'revision', target);
    await flushPromises();
    expect(wrapper.vm.disclosure.open).toBe(true);
    wrapper.vm.disclosure['onUpdate:open'](false);
    expect(await cancelled).toBe(false);
    expect(moveTaskToList).toHaveBeenCalledTimes(1);
    const accepted = wrapper.vm.move(task, 'revision', target);
    await flushPromises();
    wrapper.vm.disclosure.onConfirm();
    expect(await accepted).toBe(true);
    expect(moveTaskToList.mock.calls[2]).toEqual([
      'branch',
      {
        ...target,
        modelRevision: 'revision',
        expectedVersion: 4,
        timeZone: 'UTC',
        confirmed: true,
      },
    ]);
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});
