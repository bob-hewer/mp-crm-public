// @vitest-environment happy-dom
import { effectScope, nextTick, shallowRef } from 'vue';
import { expect, it, vi } from 'vitest';
import type { RecordEnvelope } from '@core/records/contracts';
import { useTaskAssignmentSeen } from '@core/records/use-task-assignment-seen';

const seen = vi.hoisted(() => vi.fn().mockResolvedValue({ changed: false }));
vi.mock('@core/runtime/injection', () => ({
  requireInjection: () => ({ markTaskAssignmentSeen: seen }),
}));
vi.mock('@tanstack/vue-query', () => ({ useQueryClient: () => ({}) }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

it('acknowledges each displayed version once across hydration updates and again on reopening', async () => {
  const task: RecordEnvelope = {
    objectKey: 'Task',
    id: 'task',
    version: 1,
    modelRevision: 'model',
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    values: {},
  };
  const current = shallowRef<RecordEnvelope>();
  const scope = effectScope();
  try {
    scope.run(() => useTaskAssignmentSeen(() => current.value));
    current.value = task;
    await nextTick();
    expect(seen).toHaveBeenCalledTimes(1);
    current.value = { ...task, relationPreviews: {} };
    await nextTick();
    expect(seen).toHaveBeenCalledTimes(1);
    current.value = { ...task, version: 2 };
    await nextTick();
    expect(seen).toHaveBeenCalledTimes(2);
    current.value = undefined;
    await nextTick();
    current.value = task;
    await nextTick();
    expect(seen).toHaveBeenCalledTimes(3);
    seen.mockRejectedValueOnce(new Error('temporary failure'));
    current.value = { ...task, version: 3 };
    await nextTick();
    expect(seen).toHaveBeenCalledTimes(4);
    current.value = { ...current.value, relationPreviews: {} };
    await nextTick();
    expect(seen).toHaveBeenCalledTimes(5);
  } finally {
    scope.stop();
  }
});
