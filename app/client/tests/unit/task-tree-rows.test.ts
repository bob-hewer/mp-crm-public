// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createPinia } from 'pinia';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import type { RecordEnvelope } from '@core/records/contracts';
import TaskRows from '@core/records/views/TaskRows.vue';
import { useTaskDrag } from '@core/shell/ui-state';
import {
  rebaseRejectedTreeMoves,
  projectedTaskRows,
  type TaskTreeMove,
} from '@core/records/task-tree-move';
import { relationsPort } from '@core/runtime/ports';
import type { RelationDescriptor } from '@core/metadata/contracts';
import { field, object } from './fixtures';

vi.mock('@core/records/use-record-actions', () => ({
  useRecordActions: () => ({ busy: ref(false) }),
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({ values: ref({ taskDayStart: '00:00' }) }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ locale: ref('ru'), timeZone: ref('UTC'), t: (key: string) => key }),
}));

const subtasks: RelationDescriptor = {
  sourceObject: 'Task',
  key: 'parent',
  field: 'subtasks',
  kind: 'belongs_to',
  direction: 'reverse',
  cardinality: 'many',
  relatedObjects: ['Task'],
};
const tags: RelationDescriptor = {
  sourceObject: 'Task',
  key: 'tags',
  field: 'tags',
  kind: 'many_to_many',
  direction: 'forward',
  cardinality: 'many',
  relatedObjects: ['Tag'],
  sharedTags: true,
};
function task(id: string, total: number) {
  return {
    id,
    version: 1,
    objectKey: 'Task',
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    values: { name: id, completed: false },
    subtaskCounts: { total, completed: total ? 1 : 0 },
  };
}

it('opens children on demand and respects depth while keeping tags editable on descendants', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const query = vi.fn(async () => ({ items: [task('child', 2)], total: 1 }));
  const wrapper = mount(TaskRows, {
    props: {
      metadata: {
        ...object([field(), field('tags', 'relation_many')]),
        key: 'Task',
        relations: [subtasks, tags],
      },
      records: [task('parent', 1), task('leaf', 0)],
      maxDepth: 1,
    },
    global: {
      plugins: [createPinia(), [VueQueryPlugin, { queryClient: cache }]],
      provide: { [relationsPort as symbol]: { query } },
      stubs: {
        RecordActionMenu: true,
        TaskCompletionControl: true,
        AppIcon: true,
        RecordTagRow: true,
      },
    },
  });
  try {
    expect(query).not.toHaveBeenCalled();
    expect(wrapper.findAll('[aria-expanded]')).toHaveLength(1);
    await wrapper.get('[aria-expanded="false"]').trigger('click');
    await flushPromises();
    expect(query).toHaveBeenCalledTimes(1);
    const branch = wrapper.get('[data-hierarchy-children="parent"]');
    expect(branch.text()).toContain('child');
    expect(branch.text()).toContain('1/2');
    expect(branch.find('record-tag-row-stub').exists()).toBe(true);
    expect(branch.find('[aria-expanded]').exists()).toBe(false);
    await wrapper.get('[aria-expanded="true"]').trigger('click');
    expect(wrapper.find('[data-hierarchy-children]').exists()).toBe(false);
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});

it('projects a dropped task into an unopened branch while its child request is still pending, then restores the root on refusal', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pinia = createPinia();
  const source = task('source', 0),
    target = task('target', 0);
  let finish!: (ok: boolean) => void;
  const persistMove = vi.fn(
    (_move: TaskTreeMove) =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const wrapper = mount(TaskRows, {
    props: {
      metadata: {
        ...object([field(), field('parent', 'relation')]),
        key: 'Task',
        relations: [subtasks],
      },
      records: [source, target],
      draggable: true,
      manualOrder: true,
      persistMove,
    },
    global: {
      plugins: [pinia, [VueQueryPlugin, { queryClient: cache }]],
      provide: { [relationsPort as symbol]: { query: () => new Promise(() => {}) } },
      stubs: { RecordActionMenu: true, TaskCompletionControl: true, AppIcon: true },
    },
  });
  try {
    const closed = { ...target, values: { ...target.values, completed: true } };
    await wrapper.setProps({ records: [source, closed] });
    expect(wrapper.get('[data-task-drop="target"]').attributes('data-task-parent')).toBe('false');
    useTaskDrag(pinia).dropped = {
      source: { record: source, modelRevision: 'r' },
      target: { kind: 'row', id: target.id, placement: 'inside' },
    };
    await flushPromises();
    expect(persistMove).not.toHaveBeenCalled();
    await wrapper.setProps({ records: [source, target] });
    useTaskDrag(pinia).dropped = {
      source: { record: source, modelRevision: 'r' },
      target: { kind: 'row', id: target.id, placement: 'inside' },
    };
    await flushPromises();
    const [move] = persistMove.mock.calls[0]!;
    await wrapper.setProps({ pendingMoves: [move] });
    const branch = wrapper.get('[data-hierarchy-children="target"]');
    expect(branch.findAll('[data-task-title]').map((row) => row.text())).toEqual(['source']);
    expect(wrapper.get('[data-task-drop="target"]').text()).toContain('0/1');
    expect(wrapper.findAll(':scope > .task-row')).toHaveLength(1);
    finish(false);
    await wrapper.setProps({ pendingMoves: [] });
    await flushPromises();
    expect(
      wrapper.findAll(':scope > .task-row [data-task-title]').map((row) => row.text()),
    ).toEqual(['source', 'target']);
    expect(wrapper.find('[data-hierarchy-children]').exists()).toBe(false);
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});

it('moves a sibling across branches and applies completed and total deltas exactly once while revalidating', () => {
  const origin = task('origin', 1),
    dest = task('dest', 2),
    sibling = task('sibling', 0),
    moved = task('moved', 0);
  moved.values.completed = true;
  const move: TaskTreeMove = {
    source: { record: moved, modelRevision: 'r', treeParent: origin },
    anchor: sibling,
    parent: dest,
    placement: 'before',
  };
  expect(projectedTaskRows([moved], origin.id, move)).toEqual([]);
  expect(projectedTaskRows([sibling], dest.id, move).map((row) => row.id)).toEqual([
    'moved',
    'sibling',
  ]);
  expect(projectedTaskRows([moved, sibling], dest.id, move).map((row) => row.id)).toEqual([
    'moved',
    'sibling',
  ]);
  const projected = projectedTaskRows([origin, dest], undefined, move);
  expect(projected.map((row) => row.subtaskCounts)).toEqual([
    { total: 0, completed: 0 },
    { total: 3, completed: 2 },
  ]);
  expect(projectedTaskRows(projected, undefined, move)).toEqual(projected);
  expect(origin.subtaskCounts).toEqual({ total: 1, completed: 1 });
});

it('retains later nesting and sorting on rollback, including a second drag of the failed source', () => {
  const a = task('a', 1),
    b = task('b', 0),
    c = task('c', 0),
    child = task('child', 0),
    other = task('other', 0);
  const move = (row: typeof child, old: typeof a | undefined, anchor: typeof a): TaskTreeMove => ({
    source: { record: row, modelRevision: 'r', treeParent: old },
    anchor,
    placement: 'inside',
  });
  const failed = move(child, a, b);
  const [next, again] = rebaseRejectedTreeMoves(failed, [
    move(other, undefined, b),
    move(child, b, c),
  ]);
  expect(next!.anchor.subtaskCounts?.total).toBe(0);
  expect(again!.source.treeParent?.id).toBe('a');
  const projected = [next!, again!].reduce<readonly RecordEnvelope[]>(
    (rows, m) => [...projectedTaskRows(rows, undefined, m)],
    [a, b, c, other],
  );
  expect(projected.map((row) => [row.id, row.subtaskCounts?.total])).toEqual([
    ['a', 0],
    ['b', 1],
    ['c', 1],
  ]);
  expect(projectedTaskRows([child], a.id, again!)).toHaveLength(0);
  expect(projectedTaskRows([], c.id, again!).map((row) => row.id)).toEqual(['child']);
});
