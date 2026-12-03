import { describe, expect, it } from 'vitest';
import { moveField, moveWidget } from '@core/layouts/widget-authoring';
import { field } from './fixtures';
import { layoutFields, layoutSchema, type LayoutDocument } from '@core/layouts/contracts';
import { cardTitleLayout, migrateRecordLayout } from '@core/layouts/widget-layout';
import {
  appendCardRow,
  placeCardWidget,
  reconcileCardRows,
  resizeCardWidget,
  selectCardVariant,
  updateCardVariant,
  updateSectionFields,
  updateCardSectionSettings,
  authoredCardSection,
  swapCardRows,
  swapCardWidgets,
} from '@core/layouts/card-layout';

function source(): LayoutDocument {
  return {
    formatVersion: 4,
    entity: 'Contact',
    kind: 'detail',
    main: {
      id: 'main',
      kind: 'group',
      x: 0,
      y: 0,
      width: 12,
      height: 1,
      children: [{ id: 'owner', kind: 'field', field: 'owner', x: 0, y: 0, width: 12, height: 1 }],
    },
    leftWidgets: [],
    tabs: [
      {
        id: 'details',
        title: 'Details',
        widgets: [
          { id: 'name', kind: 'field', field: 'name', x: 0, y: 0, width: 6, height: 1 },
          { id: 'phone', kind: 'field', field: 'phone', x: 6, y: 0, width: 6, height: 1 },
        ],
      },
    ],
    startTab: 'details',
  };
}

describe('standard and full card documents', () => {
  it('packs selected fields independently by row capacity, preserves selection order and merges on relinking', () => {
    let layout = migrateRecordLayout(source(), [], []);
    layout = updateSectionFields(layout, 'details', 'standard', [
      'name',
      'owner.email',
      'nick',
      'phone',
    ]);
    const keys = (section: NonNullable<LayoutDocument['tabs']>[number]) =>
      section.rows!.map((row) =>
        row.widgetIds.map((id) => section.widgets.find((widget) => widget.id === id)!.field),
      );
    expect(keys(layout.tabs![0]!)).toEqual([
      ['name', 'phone'],
      ['owner.email', 'nick'],
    ]);
    expect(keys(layout.fullLayout!.tabs[0]!)).toEqual([['name', 'phone', 'owner.email', 'nick']]);
    layout = updateCardSectionSettings(layout, 'details', { independentFields: true });
    layout = updateSectionFields(layout, 'details', 'full', ['name', 'phone', 'nickname']);
    expect(keys(layout.tabs![0]!).flat()).toContain('owner.email');
    expect(keys(layout.fullLayout!.tabs[0]!).flat()).not.toContain('owner.email');
    layout = updateCardSectionSettings(layout, 'details', { independentFields: false });
    expect(new Set(keys(layout.tabs![0]!).flat())).toEqual(
      new Set(keys(layout.fullLayout!.tabs[0]!).flat()),
    );
    expect(layoutSchema.safeParse(layout).success).toBe(true);
    layout = updateSectionFields(layout, 'details', 'full', ['name']);
    expect(keys(layout.tabs![0]!).flat()).toEqual(['name']);
  });
  it.each([false, true])(
    'removes a section from linked variants and retains independent sections (%s)',
    (independentFields) => {
      const layout = migrateRecordLayout(source(), [], []);
      const section = layout.tabs![0]!;
      for (const target of [layout, layout.fullLayout!]) {
        target.tabs!.push({ id: 'keep', widgets: [], rows: [] });
        target.cardTabs![0]!.sectionIds.push('keep');
        target.tabs![0]!.independentFields = independentFields;
      }
      const projection = selectCardVariant(layout, 'standard');
      projection.tabs = projection.tabs!.filter((item) => item.id !== section.id);
      const changed = updateCardVariant(layout, projection, 'standard');
      expect(changed.fullLayout!.tabs.some((item) => item.id === section.id)).toBe(
        independentFields,
      );
      expect(changed.fullLayout!.cardTabs[0]!.sectionIds.includes(section.id)).toBe(
        independentFields,
      );
      expect(layoutSchema.safeParse(changed).success).toBe(true);
    },
  );

  it('creates a matching section and tab for a linked field from a one-sided layout', () => {
    const layout = migrateRecordLayout(source(), [], []);
    const fullSection = layout.fullLayout!.tabs[0]!;
    fullSection.widgets[0]!.id = 'details';
    fullSection.rows![0]!.widgetIds[0] = 'details';
    layout.fullLayout!.tabs[0]!.id = 'full-only';
    layout.fullLayout!.startTab = 'full-only';
    layout.fullLayout!.cardTabs[0]!.id = 'full-tab';
    layout.fullLayout!.startCardTab = 'full-tab';
    layout.fullLayout!.cardTabs[0]!.sectionIds = ['full-only'];
    const changed = updateSectionFields(layout, 'details', 'standard', ['name', 'other']);
    expect(
      changed
        .fullLayout!.tabs.find((tab) => tab.id === 'details')
        ?.widgets.map((widget) => widget.field),
    ).toEqual(['name', 'other']);
    expect(
      changed.fullLayout!.cardTabs.find((tab) => tab.id === layout.cardTabs![0]!.id)?.sectionIds,
    ).toEqual(['details']);
    expect(layoutSchema.safeParse(changed).success).toBe(true);
  });

  it('materializes a legacy full layout before the first change in either variant', () => {
    const layout = migrateRecordLayout(source(), [], []);
    delete layout.fullLayout;
    expect(layoutSchema.safeParse(layout).success).toBe(true);
    const row = layout.tabs![0]!.rows![0]!;
    const reordered = updateCardVariant(
      layout,
      swapCardWidgets(layout, 'phone', 'name', 4)!,
      'standard',
    );
    expect(reordered.fullLayout!.tabs[0]!.rows![0]).toEqual(row);
    expect(reordered.tabs![0]!.rows![0]!.widgetIds).toEqual(['phone', 'name']);
    const unlinked = updateCardSectionSettings(layout, 'details', { independentFields: true });
    const edited = updateSectionFields(unlinked, 'details', 'standard', ['name', 'nick']);
    expect(edited.fullLayout!.tabs[0]!.widgets.map((item) => item.field)).toEqual([
      'name',
      'phone',
    ]);
    const firstFull = updateSectionFields(layout, 'details', 'full', ['phone']);
    expect(firstFull.tabs![0]!.widgets.map((item) => item.field)).toEqual(['phone']);
  });
  it('reserves separate tab and section identities across both variants when combining old layouts', () => {
    const layout = migrateRecordLayout(source(), [], []);
    layout.fullLayout!.tabs[0]!.id = 'foreign-section';
    layout.fullLayout!.startTab = 'foreign-section';
    layout.fullLayout!.startCardTab = 'details';
    layout.fullLayout!.cardTabs[0] = { id: 'details', sectionIds: ['foreign-section'] };
    const edited = updateSectionFields(layout, 'details', 'standard', ['phone']);
    const full = edited.fullLayout!;
    expect(full.startCardTab).toBe('tab-details');
    expect(full.cardTabs.find((tab) => tab.id === full.startCardTab)?.sectionIds).toEqual([
      'foreign-section',
    ]);
    expect(full.tabs.map((section) => section.id)).toContain('details');
    expect(layoutSchema.safeParse(edited).success).toBe(true);
  });

  it('accepts content-sized label columns while retaining legacy saved widths', () => {
    const migrated = migrateRecordLayout(source(), [], []);
    for (const labelWidth of [1, 32, 160, 240, 400]) {
      migrated.main!.labelWidth = labelWidth;
      expect(layoutSchema.safeParse(migrated).success).toBe(true);
    }
  });
  it('accepts a 480 pixel field group and stops resizing at three width units', () => {
    const migrated = migrateRecordLayout(source(), [], []);
    const section = migrated.tabs![0]!;
    section.widgets = [
      {
        id: 'group',
        kind: 'group',
        x: 0,
        y: 0,
        width: 12,
        height: 1,
        widthUnits: 3,
        children: section.widgets,
      },
    ];
    section.rows = [{ id: 'group-row', widgetIds: ['group'] }];
    expect(layoutSchema.safeParse(migrated).success).toBe(true);
    const resized = resizeCardWidget(migrated, 'group', 2, 4);
    expect(resized.tabs![0]!.widgets[0]!.widthUnits).toBe(3);
    section.widgets[0]!.widthUnits = 2;
    expect(layoutSchema.safeParse(migrated).success).toBe(false);
  });

  it('distinguishes the implicit empty container from an explicitly authored empty row', () => {
    expect(authoredCardSection({ id: 'details', widgets: [], rows: [] })).toBe(false);
    expect(authoredCardSection({ id: 'details', titleKey: 'details', widgets: [], rows: [] })).toBe(
      false,
    );
    expect(
      authoredCardSection({ id: 'details', widgets: [], rows: [{ id: 'empty', widgetIds: [] }] }),
    ).toBe(true);
    expect(authoredCardSection({ id: 'details', title: 'My section', widgets: [], rows: [] })).toBe(
      true,
    );
  });

  it('swaps occupied field slots without losing placements or mutating the saved layout', () => {
    const migrated = migrateRecordLayout(source(), [], []);
    const original = structuredClone(migrated);
    const next = swapCardWidgets(migrated, 'name', 'phone', 4)!;
    expect(next.tabs![0]!.rows![0]!.widgetIds).toEqual(['phone', 'name']);
    expect(next.tabs![0]!.widgets.map((widget) => widget.field).sort()).toEqual(['name', 'phone']);
    expect(layoutSchema.safeParse(next).success).toBe(true);
    expect(migrated).toEqual(original);
  });

  it('rejects duplicate placements in row swaps, moves and group transfers', () => {
    const layout = migrateRecordLayout(source(), [], []);
    const section = layout.tabs![0]!;
    const duplicate = { ...section.widgets[0]!, id: 'another-name' };
    layout.main!.children!.push({ ...duplicate, id: 'header-name', y: 2 });
    layout.tabs!.push({
      id: 'extra',
      widgets: [duplicate],
      rows: [
        { id: 'copy-row', widgetIds: [duplicate.id] },
        { id: 'empty-row', widgetIds: [] },
      ],
    });
    expect(placeCardWidget(layout, 'name', 'extra', 'empty-row', 4)).toBeUndefined();
    expect(moveWidget(layout, 'name', 'extra', { x: 0, y: 4 })).toBeUndefined();
    expect(moveField(layout, 'name', layout.main!.id)).toBeUndefined();
    expect(swapCardWidgets(layout, 'phone', 'another-name', 4)).toBeUndefined();
    expect(swapCardRows(layout, section.rows![0]!.id, 'empty-row')).toBeUndefined();
    expect(swapCardWidgets(layout, 'name', 'another-name', 4)).toBeDefined();
  });

  it('exchanges a main field with a row field while retaining their stable placement IDs', () => {
    const migrated = migrateRecordLayout(source(), [], []);
    migrated.main!.children![0]!.height = 0.5;
    const next = swapCardWidgets(migrated, 'owner', 'name', 4)!;
    expect(next.main!.children![0]).toMatchObject({ id: 'name', field: 'name', height: 0.5 });
    expect(next.tabs![0]!.rows![0]!.widgetIds).toEqual(['owner', 'phone']);
    expect(next.tabs![0]!.widgets.find((widget) => widget.id === 'owner')).toMatchObject({
      field: 'owner',
      height: 1,
    });
    expect(layoutSchema.safeParse(next).success).toBe(true);
  });

  it('swaps complete rows across sections and preserves explicit empty rows', () => {
    const old = source();
    old.tabs!.push({ id: 'extra', widgets: [], rows: [{ id: 'empty', widgetIds: [] }] });
    const migrated = migrateRecordLayout(old, [], []);
    const original = structuredClone(migrated);
    const firstRow = migrated.tabs![0]!.rows![0]!.id;
    const next = swapCardRows(migrated, firstRow, 'empty')!;
    expect(next.tabs![0]!.rows).toEqual([{ id: 'empty', widgetIds: [] }]);
    expect(next.tabs![0]!.widgets).toEqual([]);
    expect(next.tabs![1]!.rows![0]!.widgetIds).toEqual(['name', 'phone']);
    expect(next.tabs![1]!.widgets.map((widget) => widget.id)).toEqual(['name', 'phone']);
    expect(layoutSchema.safeParse(next).success).toBe(true);
    expect(migrated).toEqual(original);
  });

  it('rejects swaps that would nest a group inside itself or exceed a row minimum width', () => {
    const old = source();
    old.tabs!.push({
      id: 'extra',
      widgets: [
        {
          id: 'group',
          kind: 'group',
          x: 0,
          y: 0,
          width: 12,
          height: 1,
          children: [
            { id: 'nested', kind: 'field', field: 'extra', x: 0, y: 0, width: 12, height: 0.5 },
          ],
        },
      ],
    });
    const migrated = migrateRecordLayout(old, [], []);
    const original = structuredClone(migrated);
    expect(swapCardWidgets(migrated, 'group', 'nested', 4)).toBeUndefined();
    expect(swapCardWidgets(migrated, 'group', 'name', 4)).toBeUndefined();
    expect(migrated).toEqual(original);
    expect(layoutSchema.safeParse(migrated).success).toBe(true);
  });

  it('places every existing body section under Main without losing header fields', () => {
    const old = source();
    const before = structuredClone(old);
    const migrated = migrateRecordLayout(old, [], [field('owner'), field('name'), field('phone')]);
    expect(migrated.formatVersion).toBe(5);
    expect(migrated.cardTabs).toEqual([
      expect.objectContaining({ sectionIds: ['details'], titleKey: 'main' }),
    ]);
    expect(migrated.main).toEqual(before.main);
    expect(migrated.fullLayout?.main).toEqual(before.main);
    expect(new Set(layoutFields(migrated))).toEqual(new Set(['owner', 'name', 'phone']));
    expect(old).toEqual(before);
    expect(migrateRecordLayout(migrated, [], [])).toEqual(migrated);
  });

  it('keeps independent variant values and rejects references to missing sections', () => {
    const migrated = migrateRecordLayout(source(), [], []);
    expect(migrated.formatVersion).toBe(5);
    expect(migrated.fullLayout).toBeDefined();
    const full = migrated.fullLayout!;
    full.tabs[0]!.title = 'Full only';
    expect(migrated.tabs?.[0]?.title).toBe('Details');
    const invalid = {
      ...migrated,
      cardTabs: [{ id: 'tab', sectionIds: ['missing'], services: [] }],
      startCardTab: 'tab',
    };
    expect(layoutSchema.safeParse(invalid).success).toBe(false);
  });

  it('preserves all fifty legacy sections plus the separately migrated left widgets', () => {
    const old = source();
    old.leftWidgets = old.tabs![0]!.widgets;
    old.tabs = Array.from({ length: 50 }, (_, index) => ({ id: `section-${index}`, widgets: [] }));
    old.startTab = 'section-0';
    const upgraded = migrateRecordLayout(old, [], []);
    expect(upgraded.tabs).toHaveLength(51);
    expect(upgraded.fullLayout!.tabs).toHaveLength(51);
    expect(upgraded.tabs![0]!.widgets.map((widget) => widget.field)).toEqual(['name', 'phone']);
    expect(layoutSchema.safeParse(upgraded).success).toBe(true);
  });

  it('assigns unique row IDs across migrated sections and retains empty editor rows', () => {
    const old = source();
    old.tabs!.push({
      id: 'more',
      widgets: [{ id: 'extra', kind: 'field', field: 'extra', x: 0, y: 0, width: 12, height: 1 }],
    });
    const migrated = migrateRecordLayout(old, [], []);
    expect(layoutSchema.safeParse(migrated).success).toBe(true);
    const rows = migrated.tabs!.flatMap((section) => section.rows!.map((row) => row.id));
    expect(new Set(rows).size).toBe(rows.length);
    const edited = appendCardRow(selectCardVariant(migrated, 'standard'), 'details');
    const saved = updateCardVariant(migrated, edited, 'standard');
    expect(saved.tabs![0]!.rows!.at(-1)!.widgetIds).toEqual([]);
    expect(saved.fullLayout!.tabs[0]!.rows).toHaveLength(1);
  });

  it('clamps a new field to the remaining half unit and resizes within row capacity', () => {
    const section = source().tabs![0]!;
    section.widgets[1]!.widthUnits = 1;
    section.widgets.push({
      id: 'third',
      kind: 'field',
      field: 'third',
      x: 0,
      y: 1,
      width: 6,
      height: 1,
    });
    section.rows = [{ id: 'row', widgetIds: ['name', 'phone', 'third'] }];
    const normalized = reconcileCardRows(section, 4);
    expect(normalized.widgets.map((widget) => widget.widthUnits)).toEqual([2, 1, 1]);
    const resized = resizeCardWidget({ ...source(), tabs: [normalized] }, 'phone', 4, 4);
    expect(resized.tabs![0]!.widgets[1]!.widthUnits).toBe(1);
  });

  it('moves a nested linear field into a row as a two-line field without duplicates', () => {
    const old = source();
    old.tabs![0]!.widgets = [
      {
        id: 'group',
        kind: 'group',
        x: 0,
        y: 0,
        width: 12,
        height: 1,
        children: [
          { id: 'nested', kind: 'field', field: 'name', x: 0, y: 0, width: 12, height: 0.5 },
        ],
      },
    ];
    const migrated = migrateRecordLayout(old, [], []);
    const projection = appendCardRow(selectCardVariant(migrated, 'standard'), 'details');
    const row = projection.tabs![0]!.rows!.at(-1)!;
    const moved = placeCardWidget(projection, 'nested', 'details', row.id, 4);
    expect(moved).toBeDefined();
    const saved = updateCardVariant(migrated, moved!, 'standard');
    expect(saved.tabs![0]!.widgets.find((widget) => widget.id === 'group')!.children).toEqual([]);
    expect(saved.tabs![0]!.widgets.find((widget) => widget.id === 'nested')!.height).toBe(1);
    expect(layoutSchema.safeParse(saved).success).toBe(true);
  });

  it('never inherits standard task templates into a full variant without its own template', () => {
    const migrated = migrateRecordLayout(source(), [], []);
    migrated.taskListTemplates = { inbox: [migrated.main!.children![0]!] };
    delete migrated.fullLayout!.taskListTemplates;
    expect(selectCardVariant(migrated, 'full').taskListTemplates).toBeUndefined();
    expect(selectCardVariant(migrated, 'standard').taskListTemplates).toEqual(
      migrated.taskListTemplates,
    );
  });

  it('keeps section title placements while removing the fixed title from main templates', () => {
    const migrated = migrateRecordLayout(source(), [], []);
    const title = {
      id: 'template-title',
      kind: 'field' as const,
      field: 'name',
      x: 0,
      y: 0,
      width: 12,
      height: 1,
    };
    migrated.taskListTemplates = { inbox: [title] };
    migrated.fullLayout!.taskListTemplates = { inbox: [{ ...title, id: 'full-template-title' }] };
    const projected = cardTitleLayout(migrated, 'name');
    expect(projected.taskListTemplates!.inbox).toEqual([]);
    expect(projected.fullLayout!.taskListTemplates!.inbox).toEqual([]);
    expect(layoutFields(projected)).toContain('name');
    for (const variant of [projected, projected.fullLayout!]) {
      expect(variant.main!.children?.some((child) => child.field === 'name')).toBe(false);
      expect(variant.tabs![0]!.widgets.some((child) => child.field === 'name')).toBe(true);
    }
  });
});
