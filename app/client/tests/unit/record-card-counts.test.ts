// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { expect, it, vi } from 'vitest';
import { collaborationPort } from '@core/collaboration/api';
import { recordsPort, relationsPort } from '@core/runtime/ports';
import { useRecordCardCounts } from '@core/records/use-record-card-counts';
import { invalidateRecords } from '@core/query/invalidation';
import type { RelationDescriptor } from '@core/metadata/contracts';

it('counts collapsed visible collections, refreshes membership and counts the staged root children', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const planned = ref(false);
  const anchor = { objectKey: 'Project', recordId: 'project' };
  const contexts: RelationDescriptor = {
    sourceObject: 'Task',
    key: 'contexts',
    field: 'contexts',
    kind: 'many_to_many',
    direction: 'forward',
    cardinality: 'many',
    relatedObjects: ['Project'],
  };
  const children: RelationDescriptor = {
    ...contexts,
    key: 'parent',
    field: 'subtasks',
    direction: 'reverse',
    relatedObjects: ['Task'],
  };
  const query = vi.fn().mockResolvedValue({ total: 92 });
  const files = vi.fn().mockResolvedValue({ total: 75 });
  const root = vi.fn().mockResolvedValue({ active: true, taskId: 'root' });
  const component = defineComponent({
    setup: () =>
      useRecordCardCounts(
        () => anchor,
        () => true,
        () => planned.value,
        () => contexts,
        () => children,
      ),
    template:
      '<div><span class="files">{{fileCount}}</span><span class="tasks">{{taskCount}}</span></div>',
  });
  const wrapper = mount(component, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: { crmRootTask: root },
        [relationsPort as symbol]: { query },
        [collaborationPort as symbol]: { attachmentCount: files },
      },
    },
  });
  await vi.waitFor(() => expect(wrapper.get('.tasks').text()).toBe('92'));
  expect(wrapper.get('.files').text()).toBe('75');
  expect(query).toHaveBeenCalledWith(
    expect.objectContaining({
      anchor,
      descriptor: expect.objectContaining({ direction: 'reverse', key: 'contexts' }),
      query: { limit: 1, offset: 0 },
    }),
    expect.anything(),
  );
  expect(root).not.toHaveBeenCalled();
  query.mockResolvedValue({ total: 93 });
  files.mockResolvedValue({ total: 76 });
  await invalidateRecords(cache, { Task: ['new'], Project: ['project'] });
  await flushPromises();
  expect(wrapper.get('.tasks').text()).toBe('93');
  expect(wrapper.get('.files').text()).toBe('76');
  planned.value = true;
  await vi.waitFor(() =>
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        anchor: { objectKey: 'Task', recordId: 'root' },
        descriptor: children,
      }),
      expect.anything(),
    ),
  );
  files.mockRejectedValue(new Error('denied'));
  query.mockRejectedValue(new Error('denied'));
  await invalidateRecords(cache, { Task: ['new'], Project: ['project'] });
  await flushPromises();
  expect(wrapper.get('.tasks').text()).toBe('');
  expect(wrapper.get('.files').text()).toBe('');
  wrapper.unmount();
  cache.clear();
});
