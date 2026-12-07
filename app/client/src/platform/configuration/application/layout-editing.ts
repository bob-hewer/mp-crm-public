import { cloneJson } from './contracts';
import {
  layoutFields,
  tableColumnWidths,
  type LayoutDocument,
  type LayoutBlock,
  type LayoutKind,
} from '@core/layouts/contracts';
export function nodeKey(prefix: string): string {
  return prefix + crypto.randomUUID().replaceAll('-', '').slice(0, 12);
}
export function emptyLayout(entity: string, kind: LayoutKind): LayoutDocument {
  return kind === 'kanban'
    ? { formatVersion: 2, entity, kind, fields: [] }
    : { formatVersion: 2, entity, kind, blocks: [] };
}
export function moveItem<T>(items: readonly T[], index: number, delta: number): T[] {
  const copy = [...items];
  const target = index + delta;
  if (target < 0 || target >= copy.length) return copy;
  const [item] = copy.splice(index, 1);
  if (item === undefined) return copy;
  copy.splice(target, 0, item);
  return copy;
}
export function replaceBlocks(
  layout: LayoutDocument,
  edit: (blocks: LayoutBlock[]) => void,
): LayoutDocument {
  const copy = cloneJson(layout);
  copy.blocks ??= [];
  edit(copy.blocks);
  return copy;
}
export function chosenFields(layout: LayoutDocument): Set<string> {
  return new Set(layoutFields(layout));
}
export type FieldDestination =
  | { kind: 'card'; block: number; row: number; column: number }
  | { kind: 'sidebar'; before?: string }
  | { kind: 'remove' };
export function placeField(
  layout: LayoutDocument,
  field: string,
  target: FieldDestination,
  required: ReadonlySet<string>,
): LayoutDocument {
  const copy = cloneJson(layout);
  const columns = (copy.blocks ?? []).flatMap((block) => block.rows.flatMap((row) => row.columns));
  const source = columns.find((column) => column.fields.includes(field));
  const sidebarIndex = (copy.sidebar ?? []).indexOf(field);
  const destination =
    target.kind === 'card'
      ? copy.blocks?.[target.block]?.rows[target.row]?.columns[target.column]
      : undefined;
  if (target.kind === 'remove' && required.has(field)) return copy;
  if (target.kind === 'card' && !destination) return copy;
  if (source === destination && destination) return copy;
  const displaced = destination?.fields[0];
  if (displaced && required.has(displaced) && !source && sidebarIndex < 0) return copy;
  if (source) source.fields = [];
  copy.sidebar = (copy.sidebar ?? []).filter((key) => key !== field);
  if (destination) {
    destination.fields = [field];
    if (displaced && source) source.fields = [displaced];
    else if (displaced && sidebarIndex >= 0) copy.sidebar.splice(sidebarIndex, 0, displaced);
  } else if (target.kind === 'sidebar') {
    const index = target.before ? copy.sidebar.indexOf(target.before) : -1;
    copy.sidebar.splice(index < 0 ? copy.sidebar.length : index, 0, field);
  }
  return copy;
}
export function moveLayoutNode(
  layout: LayoutDocument,
  source: string,
  target: string,
): LayoutDocument {
  const copy = cloneJson(layout);
  const [sourceKind, sourceKey] = source.split(':');
  const [targetKind, targetKey] = target.split(':');
  if (source === target || sourceKind !== targetKind) return copy;
  if (sourceKind === '@block') {
    const blocks = copy.blocks ?? [];
    const from = blocks.findIndex((block) => block.key === sourceKey);
    const to = blocks.findIndex((block) => block.key === targetKey);
    if (from >= 0 && to >= 0) {
      const [block] = blocks.splice(from, 1);
      if (block) blocks.splice(to, 0, block);
    }
  } else if (sourceKind === '@row') {
    const fromBlock = copy.blocks?.find((block) => block.rows.some((row) => row.key === sourceKey));
    const toBlock = copy.blocks?.find((block) => block.rows.some((row) => row.key === targetKey));
    if (fromBlock && toBlock) {
      const from = fromBlock.rows.findIndex((row) => row.key === sourceKey);
      const to = toBlock.rows.findIndex((row) => row.key === targetKey);
      const [row] = fromBlock.rows.splice(from, 1);
      if (row) toBlock.rows.splice(to, 0, row);
    }
  }
  return copy;
}

export function hasOnlyTableColoring(layout: LayoutDocument): boolean {
  return (
    layout.kind === 'list' &&
    layout.tableColoring !== undefined &&
    layout.fields === undefined &&
    layout.blocks === undefined
  );
}

/** Keep row/column identities and widths while replacing their ordered field selection. */
export function displayFieldLayout(source: LayoutDocument, keys: string[]): LayoutDocument {
  const layout = cloneJson(source);
  delete layout.revision;
  delete layout.policyRevision;
  if (layout.kind === 'kanban') {
    layout.fields = keys;
    return layout;
  }
  delete layout.fields;
  const blocks = (layout.blocks ??= []);
  let columns = blocks.flatMap((block) => block.rows.flatMap((row) => row.columns));
  if (!columns.length) {
    const column = { key: nodeKey('column'), fields: [] as string[] };
    const row = { key: nodeKey('row'), columns: [column] };
    if (blocks.length) blocks[0]!.rows.push(row);
    else blocks.push({ key: nodeKey('block'), rows: [row] });
    columns = [column];
  }
  const selected = new Set(keys);
  let offset = 0;
  for (const column of columns) {
    const count = column.fields.filter((key) => selected.has(key)).length;
    column.fields = keys.slice(offset, offset + count);
    offset += count;
  }
  columns.at(-1)!.fields.push(...keys.slice(offset));
  if (layout.kind === 'list') applyTableWidths(layout, tableColumnWidths(source));
  return layout;
}

/** Preserve hidden fields and their widths while moving the visible column slots. */
export function tableGeometry(
  source: LayoutDocument,
  keys: string[],
  size?: { key: string; width: number },
): LayoutDocument {
  const ordered = keys.filter((key) => key !== '__record');
  const selected = new Set(ordered);
  const original = layoutFields(source);
  const missing = ordered.filter((key) => !original.includes(key));
  let index = 0;
  const order = [...missing, ...original].map((key) =>
    selected.has(key) ? ordered[index++]! : key,
  );
  const widths = tableColumnWidths(source);
  if (size) widths[size.key] = Math.round(Math.max(60, Math.min(1600, size.width)));
  const result = displayFieldLayout(source, order);
  applyTableWidths(result, widths);
  return result;
}

function applyTableWidths(result: LayoutDocument, widths: Readonly<Record<string, number>>) {
  for (const block of result.blocks ?? []) {
    block.rows = block.rows.flatMap((row) => {
      const cells = row.columns.flatMap((column) =>
        column.fields.length
          ? column.fields.map((key, index) => ({
              key: index === 0 ? column.key : nodeKey('column'),
              fields: [key],
              width: widths[key],
            }))
          : [column],
      );
      const rows = [];
      for (let i = 0; i < cells.length; i += 100)
        rows.push({ key: i === 0 ? row.key : nodeKey('row'), columns: cells.slice(i, i + 100) });
      return rows;
    });
  }
}
