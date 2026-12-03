import type { RecordEnvelope } from './contracts';
import type { DraggedTask } from './task-drag';
import type { HierarchicalPlacement } from '@core/ui/hierarchical-drop';

export interface TaskTreeMove {
  source: DraggedTask;
  anchor: RecordEnvelope;
  promote?: boolean;
  parent?: RecordEnvelope;
  placement: HierarchicalPlacement;
}

function updateSubtaskCounts(
  row: RecordEnvelope,
  oldParent: RecordEnvelope | undefined,
  parent: RecordEnvelope | undefined,
  completed: boolean,
): RecordEnvelope {
  if (oldParent?.id === parent?.id) return row;
  const delta = row.id === parent?.id ? 1 : row.id === oldParent?.id ? -1 : 0;
  const counts = (delta > 0 ? parent : oldParent)?.subtaskCounts;
  if (!delta || !counts) return row;
  return {
    ...row,
    subtaskCounts: {
      total: Math.max(0, counts.total + delta),
      completed: Math.max(0, counts.completed + (completed ? delta : 0)),
    },
  };
}

/** Project an in-flight write over immutable server pages; rollback drops the projection. */
export function projectedTaskRows(
  records: readonly RecordEnvelope[],
  branch: string | undefined,
  move?: TaskTreeMove,
): readonly RecordEnvelope[] {
  if (!move) return records;
  const source = move.source.record;
  const oldParent = move.source.treeParent;
  const parent = move.placement === 'inside' ? move.anchor : move.parent;
  const movedBetweenParents = oldParent?.id !== parent?.id;
  const rows = records.map((row) =>
    updateSubtaskCounts(row, oldParent, parent, source.values.completed === true),
  );
  if (branch !== parent?.id)
    return branch === oldParent?.id ? rows.filter((row) => row.id !== source.id) : rows;
  if (move.placement === 'inside' && !movedBetweenParents) return rows;
  const peers = rows.filter((row) => row.id !== source.id);
  if (move.placement === 'inside') return [...peers, source];
  const index = peers.findIndex((row) => row.id === move.anchor.id);
  if (index < 0) return rows;
  peers.splice(index + Number(move.placement === 'after'), 0, source);
  return peers;
}

/** Replay later gestures against the tree with one rejected gesture removed. */
export function rebaseRejectedTreeMoves(
  rejected: TaskTreeMove,
  later: TaskTreeMove[],
): TaskTreeMove[] {
  const parentOf = (move: TaskTreeMove) =>
    move.placement === 'inside' ? move.anchor : move.parent;
  const parents = new Map<string, RecordEnvelope | undefined>();
  const currentRows = new Map<string, RecordEnvelope>();
  const remember = (row?: RecordEnvelope) => {
    if (row && !currentRows.has(row.id)) currentRows.set(row.id, row);
  };
  remember(rejected.source.treeParent);
  remember(parentOf(rejected));
  parents.set(rejected.source.record.id, rejected.source.treeParent);
  return later.map((move) => {
    const id = move.source.record.id;
    const current = (row: RecordEnvelope) => currentRows.get(row.id) ?? row;
    const originalParent = parents.has(id) ? parents.get(id) : move.source.treeParent;
    const targetParent =
      !move.promote && parents.has(move.anchor.id) ? parents.get(move.anchor.id) : move.parent;
    const sourceParent = originalParent && current(originalParent);
    const rebased = {
      ...move,
      source: { ...move.source, record: current(move.source.record), treeParent: sourceParent },
      parent: targetParent && current(targetParent),
      anchor: current(move.anchor),
    };
    const target = parentOf(rebased);
    parents.set(id, target);
    if (sourceParent?.id !== target?.id) {
      const affected = [sourceParent, target].filter((row): row is RecordEnvelope => !!row);
      for (const row of affected) {
        currentRows.set(
          row.id,
          updateSubtaskCounts(
            row,
            sourceParent,
            target,
            rebased.source.record.values.completed === true,
          ),
        );
      }
    }
    return rebased;
  });
}
