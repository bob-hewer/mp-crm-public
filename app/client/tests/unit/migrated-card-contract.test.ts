import { expect, it } from 'vitest';
import { layoutSchema } from '@core/layouts/contracts';
import {
  widgetTabSchema,
  type CardLayoutVariant,
  type LayoutTab,
} from '@core/layouts/widget-contracts';

function migratedVariant(): CardLayoutVariant {
  const tabs: LayoutTab[] = Array.from({ length: 102 }, (_, index) => {
    const id = `section-${index}`;
    const widgets = Array.from({ length: index < 2 ? 1000 : 0 }, (_, field) => ({
      id: `widget-${index}-${field}`,
      kind: 'field' as const,
      field: `field${field}`,
      x: 0,
      y: 0,
      width: 6,
      height: 1,
    }));
    return {
      id,
      widgets,
      rows: widgets.map((widget) => ({ id: 'row-' + widget.id, widgetIds: [widget.id] })),
    };
  });
  const cardTabs = Array.from({ length: 100 }, (_, index) => ({
    id: 'tab-' + index,
    sectionIds: (index === 0 ? tabs : []).map((section) => section.id),
  }));
  return {
    main: { id: 'main', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [] },
    tabs,
    startTab: tabs[0]!.id,
    cardTabs,
    startCardTab: cardTabs[0]!.id,
  };
}

it('reads merged v5 fields, rows, sections and card tabs in both variants', () => {
  const variant = migratedVariant();
  const document = {
    entity: 'Order',
    kind: 'detail',
    formatVersion: 5,
    ...variant,
    fullLayout: variant,
  };
  expect(layoutSchema.safeParse(document).success).toBe(true);
  expect(
    layoutSchema.safeParse({
      ...document,
      cardTabs: [...variant.cardTabs, { id: 'extra-tab', sectionIds: [] }],
    }).success,
  ).toBe(false);
  expect(
    layoutSchema.safeParse({
      ...document,
      tabs: [...variant.tabs, { id: 'extra-section', widgets: [], rows: [] }],
    }).success,
  ).toBe(false);
});

it('retains the original section budget for v4 authoring and dashboards', () => {
  const { main, tabs } = migratedVariant();
  const section = tabs[0]!;
  expect(widgetTabSchema.safeParse(section).success).toBe(false);
  const fields = section.widgets.slice(0, 501).map((widget, index) => ({ ...widget, y: index }));
  const document = {
    formatVersion: 4,
    entity: 'Order',
    kind: 'detail',
    main,
    startTab: section.id,
  };
  expect(
    layoutSchema.safeParse({
      ...document,
      tabs: [{ id: section.id, widgets: fields.slice(0, 500) }],
    }).success,
  ).toBe(true);
  expect(
    layoutSchema.safeParse({ ...document, tabs: [{ id: section.id, widgets: fields }] }).success,
  ).toBe(false);
});
