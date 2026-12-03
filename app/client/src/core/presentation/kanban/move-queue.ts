import { shallowRef } from 'vue';
import type { OptimisticKanbanMove } from './optimistic-move';

export interface QueuedKanbanMove extends OptimisticKanbanMove {
  objectKey: string;
  modelRevision: string;
  boardRevision: number;
}

/** Accept gestures immediately; serialize versioned writes independently of the drag session. */
export function kanbanMoveQueue<T extends QueuedKanbanMove = QueuedKanbanMove>(options: {
  save: (move: T) => Promise<{ version: number; boardRevision: number }>;
  refresh: (move: T) => Promise<void>;
  error: (error: unknown, move: T) => void;
}) {
  const moves = shallowRef<readonly T[]>([]);
  const completions = new Map<number, (saved: boolean) => void>();
  function settle(sequence: number, saved: boolean) {
    completions.get(sequence)?.(saved);
    completions.delete(sequence);
  }
  let running = false;
  let disposed = false;
  const revisions = new Map<string, number>();
  const versions = new Map<string, Map<number, number>>();
  function remove(sequence: number) {
    moves.value = moves.value.filter((move) => move.sequence !== sequence);
  }
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (!disposed && moves.value.length) {
        const move = moves.value[0]!;
        const revision = Math.max(move.boardRevision, revisions.get(move.objectKey) ?? 0);
        const recordKey = `${move.objectKey}:${move.record.id}`;
        const lineage = versions.get(recordKey) ?? new Map<number, number>();
        let version = move.record.version;
        while ((lineage.get(version) ?? version) > version) version = lineage.get(version)!;
        let saved = false;
        try {
          const result = await options.save({
            ...move,
            record: { ...move.record, version },
            boardRevision: revision,
          });
          saved = true;
          revisions.set(move.objectKey, result.boardRevision);
          if (result.version > version) lineage.set(version, result.version);
          versions.set(recordKey, lineage);
          moves.value = moves.value.map((pending) => {
            if (pending.sequence === move.sequence)
              return {
                ...pending,
                confirmedBoardRevision: result.boardRevision,
                record: { ...pending.record, version: result.version },
              };
            // Only advance our own predecessor's version, never an unrelated live edit.
            return pending.objectKey === move.objectKey &&
              pending.record.id === move.record.id &&
              pending.record.version === move.record.version
              ? { ...pending, record: { ...pending.record, version: result.version } }
              : pending;
          });
        } catch (error) {
          // Dependent moves of this record cannot safely use the failed predecessor.
          // Independent cards remain queued and keep their optimistic positions.
          moves.value = moves.value.filter((pending) => {
            if (pending.objectKey !== move.objectKey || pending.record.id !== move.record.id)
              return true;
            settle(pending.sequence, false);
            return false;
          });
          revisions.delete(move.objectKey);
          options.error(error, move);
        }
        try {
          await options.refresh(move);
        } catch (error) {
          options.error(error, move);
        } finally {
          settle(move.sequence, saved);
          remove(move.sequence);
        }
      }
    } finally {
      running = false;
    }
  }
  return {
    moves,
    enqueue(move: T) {
      if (disposed) return Promise.resolve(false);
      const result = new Promise<boolean>((resolve) => completions.set(move.sequence, resolve));
      moves.value = [...moves.value, move];
      void drain();
      return result;
    },
    dispose() {
      disposed = true;
      for (const sequence of completions.keys()) settle(sequence, false);
      moves.value = [];
    },
  };
}
