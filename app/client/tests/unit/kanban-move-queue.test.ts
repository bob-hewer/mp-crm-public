import { expect, it, vi } from 'vitest';
import { kanbanMoveQueue, type QueuedKanbanMove } from '@core/presentation/kanban/move-queue';
import { queuedKanbanCount } from '@core/presentation/kanban/optimistic-move';

const command = (sequence: number, id = 'a'): QueuedKanbanMove => ({
  sequence,
  objectKey: 'Test',
  modelRevision: 'model',
  boardRevision: 1,
  sourceOption: 'todo',
  targetOption: 'done',
  placement: { kind: 'end' },
  record: {
    objectKey: 'Test',
    id,
    version: 1,
    values: { status: 'done' },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const tick = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

it('accepts another gesture during save and refresh, serializing own record and board versions', async () => {
  const first = deferred<{ version: number; boardRevision: number }>();
  const refresh = deferred<void>();
  const save = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ version: 3, boardRevision: 3 });
  const queue = kanbanMoveQueue({
    save,
    refresh: vi.fn().mockReturnValueOnce(refresh.promise).mockResolvedValue(undefined),
    error: vi.fn(),
  });
  queue.enqueue(command(1));
  queue.enqueue(command(2));
  queue.enqueue(command(3, 'b'));
  expect(queue.moves.value).toHaveLength(3);
  expect(save).toHaveBeenCalledTimes(1);
  first.resolve({ version: 2, boardRevision: 2 });
  await tick();
  expect(queue.moves.value[1]?.record.version).toBe(2);
  expect(save).toHaveBeenCalledTimes(1);
  refresh.resolve();
  await tick();
  expect(save.mock.calls[1]?.[0]).toMatchObject({
    boardRevision: 2,
    record: { id: 'a', version: 2 },
  });
  expect(save.mock.calls[2]?.[0]).toMatchObject({
    boardRevision: 3,
    record: { id: 'b', version: 1 },
  });
  expect(queue.moves.value).toHaveLength(0);
});

it('drops failed dependent moves but preserves independent optimistic cards and reports the conflict', async () => {
  const first = deferred<{ version: number; boardRevision: number }>();
  const error = vi.fn();
  const save = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ version: 2, boardRevision: 4 });
  const queue = kanbanMoveQueue({ save, refresh: async () => {}, error });
  queue.enqueue(command(1));
  queue.enqueue(command(2));
  queue.enqueue(command(3, 'b'));
  first.reject(new Error('conflict'));
  await tick();
  expect(error).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1]?.[0].record.id).toBe('b');
  expect(queue.moves.value).toHaveLength(0);
});

it('does not send queued gestures after the board is destroyed', async () => {
  const first = deferred<{ version: number; boardRevision: number }>();
  const save = vi.fn().mockReturnValue(first.promise);
  const queue = kanbanMoveQueue({ save, refresh: async () => {}, error: vi.fn() });
  queue.enqueue(command(1));
  queue.enqueue(command(2, 'b'));
  queue.dispose();
  first.resolve({ version: 2, boardRevision: 2 });
  await tick();
  expect(save).toHaveBeenCalledTimes(1);
});

it('advances only its own versions when a pickup predates completion of the preceding save', async () => {
  const save = vi
    .fn()
    .mockResolvedValueOnce({ version: 2, boardRevision: 2 })
    .mockResolvedValueOnce({ version: 3, boardRevision: 3 })
    .mockResolvedValue({ version: 8, boardRevision: 4 });
  const queue = kanbanMoveQueue({ save, refresh: async () => {}, error: vi.fn() });
  queue.enqueue(command(1));
  await tick();
  queue.enqueue(command(2));
  await tick();
  expect(save.mock.calls[1]?.[0].record.version).toBe(2);
  const external = command(3);
  external.record.version = 7;
  queue.enqueue(external);
  await tick();
  expect(save.mock.calls[2]?.[0].record.version).toBe(7);
});

it('counts multiple optimistic moves without double-counting a confirmed server snapshot', () => {
  const column = {
    kind: 'option' as const,
    optionKey: 'todo',
    label: 'Todo',
    count: 10,
    canDrop: true,
    canCreate: true,
  };
  const first = command(1);
  const second = { ...command(2), sourceOption: 'done', targetOption: 'todo' };
  expect(queuedKanbanCount(column, 1, [first, second])).toBe(10);
  first.confirmedBoardRevision = 2;
  expect(queuedKanbanCount({ ...column, count: 9 }, 2, [first, second])).toBe(10);
});
