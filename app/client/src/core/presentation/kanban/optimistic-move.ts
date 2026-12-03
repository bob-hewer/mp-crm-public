import type { RecordEnvelope } from '@core/records/contracts';
import type { KanbanColumn, Placement } from '../contracts';

export interface OptimisticKanbanMove {
  record: RecordEnvelope;
  sourceOption: string | null;
  targetOption: string;
  placement: Placement;
  sequence: number;
  counts?: Record<string, number>;
  confirmedBoardRevision?: number;
}

export function optimisticKanbanRows(
  rows: readonly RecordEnvelope[],
  option: string | null,
  move: OptimisticKanbanMove | undefined,
): RecordEnvelope[] {
  if (!move) return [...rows];
  const result = rows.filter((record) => record.id !== move.record.id);
  if (move.targetOption !== option) return result;

  const placement = move.placement;
  let index = result.length;
  if (placement.kind === 'start') index = 0;
  else if ('recordId' in placement) {
    const anchor = result.findIndex((record) => record.id === placement.recordId);
    if (anchor >= 0) index = anchor + (placement.kind === 'after' ? 1 : 0);
  }
  result.splice(index, 0, move.record);
  return result;
}

export function queuedKanbanCount(
  column: KanbanColumn,
  revision: number,
  moves: readonly OptimisticKanbanMove[],
): number {
  return moves.reduce((count, move) => {
    if (move.confirmedBoardRevision !== undefined && revision >= move.confirmedBoardRevision)
      return count;
    return (
      count +
      Number(column.optionKey === move.targetOption) -
      Number(column.optionKey === move.sourceOption)
    );
  }, column.count);
}

/** Render the local count once, until the server snapshot includes this move. */
export function optimisticKanbanCount(
  column: KanbanColumn,
  revision: number,
  move?: OptimisticKanbanMove,
): number {
  if (
    !move?.counts ||
    move.sourceOption === move.targetOption ||
    (move.confirmedBoardRevision !== undefined && revision >= move.confirmedBoardRevision)
  )
    return column.count;
  const count = move.counts[column.optionKey ?? '__null'] ?? column.count;
  return (
    count +
    (column.optionKey === move.targetOption ? 1 : column.optionKey === move.sourceOption ? -1 : 0)
  );
}

/** Only a readable enum driver is projected by the backend; conditions stay authoritative there. */
export function optimisticCardColor(
  record: RecordEnvelope,
  statusField: string,
  colorField: string | undefined,
  target: Pick<KanbanColumn, 'color'> | undefined,
): string | undefined {
  if (colorField !== statusField) return record.presentationColor;
  return target?.color && /^#[a-f0-9]{6}$/i.test(target.color) ? target.color : undefined;
}
