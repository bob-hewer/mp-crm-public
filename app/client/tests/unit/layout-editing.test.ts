import { describe, expect, it } from 'vitest';
import { reactive } from 'vue';
import { field } from './fixtures';
import {
  tableColumnWidths,
  layoutFields,
  normalizeLayout,
  type LayoutDocument,
} from '@core/layouts/contracts';
import {
  defaultCardLayout,
  reconcileLayout,
  documentFieldLayout,
} from '@core/layouts/record-layout';
import {
  tableGeometry,
  moveLayoutNode,
  placeField,
} from '../../src/platform/configuration/application/layout-editing';

function layout(): LayoutDocument {
  return {
    formatVersion: 3,
    entity: 'Item',
    kind: 'detail',
    blocks: [
      {
        key: 'main',
        rows: [
          {
            key: 'first',
            columns: [
              { key: 'a', fields: ['name'] },
              { key: 'b', fields: ['status'] },
            ],
          },
          { key: 'second', columns: [{ key: 'c', fields: ['notes'] }] },
        ],
      },
    ],
    sidebar: ['owner'],
  };
}
const required = new Set(['name']);
const cell = (column: number) => ({ kind: 'card' as const, block: 0, row: 0, column });
const columns = (document: LayoutDocument) =>
  document.blocks![0]!.rows[0]!.columns.map((column) => column.fields);

describe('layout reconciliation and movement', () => {
  it('keeps document fields in separate main blocks without losing configured fields', () => {
    const source = { ...layout(), sidebar: ['owner', 'extraDocument'] };
    const original = structuredClone(source);
    const resolved = documentFieldLayout(source, ['status', 'notes', 'extraDocument', 'hidden']);
    expect(new Set(layoutFields(resolved))).toEqual(new Set(layoutFields(source)));
    expect(resolved.sidebar).toEqual(['owner']);
    for (const key of ['status', 'notes', 'extraDocument']) {
      const block = resolved.blocks?.find((item) =>
        item.rows.some((row) => row.columns.some((column) => column.fields.includes(key))),
      );
      expect(block?.rows).toHaveLength(1);
      expect(block?.rows[0]?.columns).toHaveLength(1);
      expect(block?.rows[0]?.columns[0]?.fields).toEqual([key]);
    }
    expect(source).toEqual(original);
    expect(documentFieldLayout(resolved, ['status', 'notes', 'extraDocument'])).toEqual(resolved);
  });
  it('preserves flat and mobile layouts while expanding only card documents', () => {
    const flat: LayoutDocument = {
      formatVersion: 3,
      entity: 'Item',
      kind: 'create',
      fields: ['name', 'body'],
    };
    expect(layoutFields(documentFieldLayout(flat, ['body']))).toEqual(['name', 'body']);
    const mobile: LayoutDocument = { ...flat, kind: 'mobile_detail' };
    const list: LayoutDocument = { ...flat, kind: 'list' };
    expect(documentFieldLayout(mobile, ['body'])).toBe(mobile);
    expect(documentFieldLayout(list, ['body'])).toBe(list);
  });
  it('normalizes reactive legacy cells losslessly for compact and mobile layouts', () => {
    const legacy = reactive<LayoutDocument>({
      formatVersion: 2,
      entity: 'Item',
      kind: 'compact',
      blocks: [
        {
          key: 'main',
          rows: [
            {
              key: 'old',
              columns: [{ key: 'oldCell', fields: ['name', 'status', 'notes', 'owner', 'code'] }],
            },
          ],
        },
      ],
    });
    const compact = normalizeLayout(legacy);
    expect(compact.blocks![0]!.rows.map((row) => row.columns.length)).toEqual([2, 2, 1]);
    expect(layoutFields(compact)).toEqual(['name', 'status', 'notes', 'owner', 'code']);
    const create = normalizeLayout({ ...legacy, kind: 'create', formatVersion: 3 });
    expect(create.blocks![0]!.rows.map((row) => row.columns.length)).toEqual([2, 2, 1]);
    expect(normalizeLayout(create)).toEqual(create);
    expect(normalizeLayout({ ...legacy, kind: 'mobile_create' }).fields).toEqual([
      'name',
      'status',
      'notes',
      'owner',
      'code',
    ]);
    expect(
      reconcileLayout(
        { formatVersion: 3, entity: 'Item', kind: 'mobile_detail', fields: ['status'] },
        ['name'],
      ).fields,
    ).toEqual(['status', 'name']);
    expect(legacy.blocks![0]!.rows).toHaveLength(1);
  });
  it('appends newly required fields once, leaving existing placement intact', () => {
    const result = reconcileLayout(layout(), ['name', 'code']);
    expect(result.sidebar).toEqual(['owner', 'code']);
    expect(reconcileLayout(result, ['name', 'code'])).toEqual(result);
    const generated = defaultCardLayout('Item', 'detail', [field('name'), field('owner')], 'owner');
    expect(generated.sidebar).toEqual(['owner']);
    expect(generated.blocks?.at(-1)?.titleKey).toBe('taskRecordInfo');
  });
  it('swaps occupied cells, including required fields and sidebar origins', () => {
    expect(columns(placeField(layout(), 'name', cell(1), required))).toEqual([
      ['status'],
      ['name'],
    ]);
    const result = placeField(layout(), 'owner', cell(0), required);
    expect(columns(result)).toEqual([['owner'], ['status']]);
    expect(result.sidebar).toEqual(['name']);
  });
  it('replaces optional fields from the backlog but never evicts a required field', () => {
    expect(columns(placeField(layout(), 'unused', cell(1), required))).toEqual([
      ['name'],
      ['unused'],
    ]);
    expect(placeField(layout(), 'unused', cell(0), required)).toEqual(layout());
    expect(placeField(layout(), 'name', { kind: 'remove' }, required)).toEqual(layout());
    const moved = placeField(layout(), 'name', { kind: 'sidebar', before: 'owner' }, required);
    expect(moved.sidebar).toEqual(['name', 'owner']);
    expect(columns(moved)).toEqual([[], ['status']]);
  });
  it('reorders rows and blocks without changing their fields', () => {
    const result = moveLayoutNode(layout(), '@row:first', '@row:second');
    expect(result.blocks![0]!.rows.map((row) => row.key)).toEqual(['second', 'first']);
    const two = { ...layout(), blocks: [...layout().blocks!, { key: 'other', rows: [] }] };
    expect(
      moveLayoutNode(two, '@block:main', '@block:other').blocks!.map((block) => block.key),
    ).toEqual(['other', 'main']);
    expect(layoutFields(result).sort()).toEqual(layoutFields(layout()).sort());
  });
});

it('keeps hidden table column slots and their widths across edits', () => {
  const source: LayoutDocument = {
    entity: 'Task',
    kind: 'list',
    formatVersion: 3,
    blocks: [
      {
        key: 'table',
        rows: [
          {
            key: 'row',
            columns: [
              { key: 'one', fields: ['a', 'secret'], width: 100 },
              { key: 'two', fields: ['b'], width: 250 },
            ],
          },
        ],
      },
    ],
  };
  const moved = tableGeometry(source, ['b', 'a']);
  expect(layoutFields(moved)).toEqual(['b', 'secret', 'a']);
  const sized = tableGeometry(moved, ['b', 'a'], { key: 'a', width: 320 });
  expect(tableColumnWidths(sized)).toEqual({ b: 250, secret: 100, a: 320 });
  expect(tableColumnWidths(source)).toEqual({ a: 100, secret: 100, b: 250 });
});
