import { describe, expect, it } from 'vitest';
import cases from '../fixtures/widget-layout-cases.json';
import identities from '../fixtures/widget-identity-cases.json';
import { layoutSchema, layoutFields, type LayoutDocument } from '@core/layouts/contracts';
import { activeRecordLayoutFields, migrateRecordLayout } from '@core/layouts/widget-layout';
import { orderedWidgets, uniqueWidgetId } from '@core/layouts/widget-contracts';
import { reconcileLayout } from '@core/layouts/record-layout';
import { field } from './fixtures';
describe('widget contract shared with Python', () => {
  it.each(identities)('allocates bounded unique identity $hint', ({ hint, used, expected }) => {
    expect(uniqueWidgetId(new Set(used), hint)).toBe(expected);
    expect(expected.length).toBeLessThanOrEqual(63);
  });
  it('upgrades historical left without colliding with tab and nested widget IDs', () => {
    const source: LayoutDocument = {
      formatVersion: 4,
      entity: 'WorkItem',
      kind: 'detail',
      left: ['name'],
      startTab: 'main-fixed',
      tabs: [
        {
          id: 'main-fixed',
          widgets: [
            {
              id: 'main-field-0',
              kind: 'actions',
              x: 0,
              y: 0,
              width: 12,
              height: 1,
            },
          ],
        },
      ],
    };
    const result = migrateRecordLayout(source, [], []);
    expect(result.main?.id).toBe('main-fixed-1');
    expect(result.main?.children?.[0]?.id).toBe('main-field-0-1');
    expect(layoutSchema.safeParse(result).success).toBe(true);
  });
  it('bounds appended required IDs and rejects exhausted placement capacity', () => {
    const key = `a${'b'.repeat(62)}`;
    const source: LayoutDocument = {
      formatVersion: 4,
      entity: 'WorkItem',
      kind: 'detail',
      main: { id: 'main-fixed', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [] },
      tabs: [{ id: `required-${key}`.slice(0, 63), widgets: [] }],
      startTab: `required-${key}`.slice(0, 63),
    };
    const result = reconcileLayout(source, [key]);
    expect(result.main?.children?.[0]?.id).toBe(`${`required-${key}`.slice(0, 61)}-1`);
    expect(layoutSchema.safeParse(result).success).toBe(true);
    source.main!.children = [
      { id: 'last', kind: 'field', field: 'name', x: 0, y: 9999, width: 12, height: 1 },
    ];
    expect(() => reconcileLayout(source, [key])).toThrow();
  });
  it.each(cases)('$name', ({ layout, valid }) =>
    expect(layoutSchema.safeParse(layout).success).toBe(valid),
  );
  it('migrates widths, required fields and independent compact/mobile placements reversibly', () => {
    const detail: LayoutDocument = {
      formatVersion: 3,
      entity: 'WorkItem',
      kind: 'detail',
      sidebar: ['$updatedBy'],
      blocks: [
        {
          key: 'main',
          title: 'Original',
          rows: [
            {
              key: 'row',
              columns: [
                { key: 'a', width: 120, fields: ['name'] },
                { key: 'b', width: 240, fields: ['body'] },
              ],
            },
          ],
        },
      ],
    };
    const compact: LayoutDocument = {
      formatVersion: 2,
      entity: 'WorkItem',
      kind: 'compact',
      blocks: [
        {
          key: 'compact',
          rows: [
            { key: 'compactRow', columns: [{ key: 'compactColumn', fields: ['onlyCompact'] }] },
          ],
        },
      ],
    };
    const result = migrateRecordLayout(
      detail,
      [detail, compact],
      [field('body', 'rich_text'), field('required', 'short_text', { required: true })],
    );
    expect(
      result.tabs?.[0]?.widgets.map((widget) => [widget.x, widget.y, widget.width, widget.height]),
    ).toEqual([
      [0, 0, 4, 1],
      [4, 0, 8, 3],
    ]);
    expect(result.main?.children?.map((widget) => widget.field)).toEqual([
      '$updatedBy',
      'onlyCompact',
      'required',
    ]);
    expect(result.leftWidgets).toEqual([]);
    expect(result.legacyLayouts).toEqual([detail, compact]);
    expect(layoutFields(result)).toEqual(['$updatedBy', 'onlyCompact', 'required', 'name', 'body']);
    expect(migrateRecordLayout(result, [], [])).toEqual(result);
    const widgets = result.tabs![0]!.widgets;
    expect(orderedWidgets([...widgets].reverse()).map((widget) => widget.field)).toEqual([
      'name',
      'body',
    ]);
  });
});

describe('structural card field selection', () => {
  const source: LayoutDocument = {
    formatVersion: 4,
    entity: 'WorkItem',
    kind: 'detail',
    main: {
      id: 'main',
      kind: 'group',
      x: 0,
      y: 0,
      width: 12,
      height: 1,
      children: [{ id: 'root', kind: 'field', field: 'root', x: 0, y: 0, width: 12, height: 1 }],
    },
    leftWidgets: [
      {
        id: 'extra',
        kind: 'group',
        x: 0,
        y: 1,
        width: 12,
        height: 1,
        children: [
          { id: 'nested', kind: 'field', field: 'nested', x: 0, y: 0, width: 12, height: 1 },
        ],
      },
    ],
    startTab: 'first',
    tabs: [
      {
        id: 'first',
        widgets: [
          { id: 'one', kind: 'field', field: 'one', x: 0, y: 0, width: 12, height: 1 },
          { id: 'unknown', kind: 'field', field: 'unknown', x: 0, y: 1, width: 12, height: 1 },
        ],
      },
      {
        id: 'second',
        widgets: [{ id: 'two', kind: 'field', field: 'two', x: 0, y: 0, width: 12, height: 1 }],
      },
      {
        id: 'related',
        widgets: [
          {
            id: 'view',
            kind: 'relation',
            field: 'related',
            view: { views: ['table'] },
            x: 0,
            y: 0,
            width: 12,
            height: 1,
          },
        ],
      },
    ],
  };
  const fields = ['root', 'nested', 'one', 'two', 'related'].map((key) => field(key));

  it('starts with main fields and defers migrated sidebar widgets until their section opens', () => {
    expect(activeRecordLayoutFields(source, fields)).toEqual(['root']);
    expect(activeRecordLayoutFields({ ...source, startTab: 'second' }, fields)).toEqual(['root']);
    expect(
      activeRecordLayoutFields(source, fields, { visibleSections: ['additional-section'] }),
    ).toEqual(['root', 'nested']);
  });

  it('selects every expanded section and drops collapsed, unknown and unconfigured fields', () => {
    expect(
      activeRecordLayoutFields(source, fields, {
        visibleSections: ['additional-section', 'second', 'first', 'removed'],
      }),
    ).toEqual(['root', 'nested', 'one', 'two']);
    expect(
      activeRecordLayoutFields(source, fields, {
        visibleSections: ['additional-section', 'first'],
      }),
    ).toEqual(['root', 'nested', 'one']);
    expect(activeRecordLayoutFields(source, fields, { visibleSections: [] })).toEqual(['root']);
  });

  it('includes inline related-view consumers only when requested by their hydration owner', () => {
    expect(
      activeRecordLayoutFields(source, fields, {
        visibleSections: ['additional-section', 'related'],
      }),
    ).toEqual(['root', 'nested']);
    expect(
      activeRecordLayoutFields(source, fields, {
        visibleSections: ['additional-section', 'first', 'related', 'removed'],
        includeRelations: true,
      }),
    ).toEqual(['root', 'nested', 'one', 'related']);
  });
});
