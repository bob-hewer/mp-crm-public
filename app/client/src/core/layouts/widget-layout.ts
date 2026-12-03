import type { FieldDescriptor } from '@core/metadata/contracts';
import { layoutFields, normalizeLayout, type LayoutDocument } from './contracts';
import { defaultLayoutFields } from './record-layout';
import {
  migrateCardVariants,
  projectCardRows,
  selectCardVariant,
  type CardVariant,
} from './card-layout';
import {
  uniqueWidgetId,
  widgetLayoutIds,
  widgetFields,
  type LayoutWidget,
  type LayoutTab,
} from './widget-contracts';

/** Structural card visibility; record-dependent field rules remain owned by LayoutRenderer. */
export function activeRecordLayoutFields(
  layout: LayoutDocument,
  fields: readonly FieldDescriptor[],
  options: {
    /** Sections start collapsed; mounted layouts publish every expanded container. */
    visibleSections?: readonly string[];
    /** Related views normally own their query; CRM inline summaries share record hydration. */
    includeRelations?: boolean;
    variant?: CardVariant;
  } = {},
): string[] {
  const source = selectCardVariant(
    migrateRecordLayout(layout, [], fields),
    options.variant ?? 'standard',
  );
  const supported = new Set(fields.map((field) => field.key));
  return [
    ...new Set([
      ...widgetFields(
        [...(source.main ? [source.main] : []), ...(source.leftWidgets ?? [])],
        options.includeRelations,
      ),
      ...(source.tabs ?? [])
        .filter((tab) => options.visibleSections?.includes(tab.id))
        .flatMap((tab) => widgetFields(tab.widgets, options.includeRelations)),
    ]),
  ].filter((key) => supported.has(key));
}

export function sectionHasTitle(
  layout: LayoutDocument | undefined,
  title: string | null | undefined,
  variant: CardVariant = 'standard',
): boolean {
  if (!title || layout?.formatVersion !== 5) return false;
  const source = selectCardVariant(layout, variant);
  return widgetFields([
    ...(source.leftWidgets ?? []),
    ...(source.tabs ?? []).flatMap((tab) => tab.widgets),
  ]).includes(title);
}

/** The fixed header owns the main title. Section placements in row layouts are explicit. */
export function cardTitleLayout(
  layout: LayoutDocument,
  title?: string | null,
  previous?: string,
): LayoutDocument {
  if (!title || ['list', 'kanban'].includes(layout.kind)) return layout;
  const keys = (items: string[]) =>
    items.flatMap((key) =>
      key === title ? (previous ? [previous] : []) : key === previous ? [] : [key],
    );
  const widgets = (items: LayoutWidget[]): LayoutWidget[] =>
    items.flatMap((item) => {
      if (item.kind === 'field' && item.field === previous) return [];
      if (item.kind === 'field' && item.field === title)
        return previous ? [{ ...item, field: previous }] : [];
      return [{ ...item, ...(item.children ? { children: widgets(item.children) } : {}) }];
    });
  const sectionWidgets = (items: LayoutWidget[]) =>
    layout.formatVersion === 5 ? items : widgets(items);
  return {
    ...layout,
    ...(layout.fields ? { fields: keys(layout.fields) } : {}),
    ...(layout.sidebar ? { sidebar: keys(layout.sidebar) } : {}),
    ...(layout.left ? { left: keys(layout.left) } : {}),
    ...(layout.blocks
      ? {
          blocks: layout.blocks.map((block) => ({
            ...block,
            rows: block.rows.map((row) => ({
              ...row,
              columns: row.columns.map((column) => ({ ...column, fields: keys(column.fields) })),
            })),
          })),
        }
      : {}),
    ...(layout.main ? { main: widgets([layout.main])[0] } : {}),
    ...(layout.leftWidgets ? { leftWidgets: sectionWidgets(layout.leftWidgets) } : {}),
    ...(layout.tabs
      ? {
          tabs: layout.tabs.map((tab) =>
            projectCardRows({ ...tab, widgets: sectionWidgets(tab.widgets) }),
          ),
        }
      : {}),
    ...(layout.taskListTemplates
      ? {
          taskListTemplates: Object.fromEntries(
            Object.entries(layout.taskListTemplates).map(([key, value]) => [key, widgets(value)]),
          ),
        }
      : {}),
    ...(layout.fullLayout
      ? {
          fullLayout: {
            ...layout.fullLayout,
            main: {
              ...layout.fullLayout.main,
              children: widgets(layout.fullLayout.main.children ?? []),
            },
            leftWidgets: sectionWidgets(layout.fullLayout.leftWidgets ?? []),
            tabs: layout.fullLayout.tabs.map((tab) =>
              projectCardRows({ ...tab, widgets: sectionWidgets(tab.widgets) }),
            ),
            ...(layout.fullLayout.taskListTemplates
              ? {
                  taskListTemplates: Object.fromEntries(
                    Object.entries(layout.fullLayout.taskListTemplates).map(([key, value]) => [
                      key,
                      widgets(value),
                    ]),
                  ),
                }
              : {}),
          },
        }
      : {}),
    ...(layout.legacyLayouts
      ? {
          legacyLayouts: layout.legacyLayouts.map(
            (item) => cardTitleLayout(item, title, previous) as typeof item,
          ),
        }
      : {}),
  };
}

export function defaultWidgetHeight(field?: Pick<FieldDescriptor, 'type'>): number {
  if (
    [
      'string_array',
      'multi_url',
      'multi_email',
      'multi_phone',
      'multi_enum',
      'relation_many',
      'attachments',
      'rich_text',
      'long_text',
    ].includes(field?.type ?? '')
  )
    return 3;
  return field?.type === 'relation' ? 2 : 1;
}
/** Pure deterministic migration; publication is explicit and preserves original documents. */
export function migrateRecordLayout(
  detail: LayoutDocument,
  sources: readonly LayoutDocument[],
  fields: readonly FieldDescriptor[],
): LayoutDocument {
  if (detail.formatVersion === 5) return normalizeLayout(detail);
  if (detail.formatVersion === 4) return migrateCardVariants(mainGroup(normalizeLayout(detail)));
  const normalized = normalizeLayout(detail);
  const byKey = new Map(fields.map((field) => [field.key, field]));
  let nextId = 0;
  const tabs: LayoutTab[] = (
    normalized.blocks ?? [
      {
        key: 'main',
        rows: [{ key: 'row', columns: [{ key: 'column', fields: normalized.fields ?? [] }] }],
      },
    ]
  ).map((block, index) => {
    const widgets: LayoutWidget[] = [];
    let y = 0;
    for (const row of block.rows) {
      const total = row.columns.reduce((sum, column) => sum + (column.width ?? 1), 0);
      let weight = 0;
      let x = 0;
      let rowHeight = 1;
      for (const [columnIndex, column] of row.columns.entries()) {
        weight += column.width ?? 1;
        const end =
          columnIndex === row.columns.length - 1
            ? 12
            : Math.max(
                x + 1,
                Math.min(
                  12 - row.columns.length + columnIndex + 1,
                  Math.floor((weight / total) * 12),
                ),
              );
        let columnY = y;
        for (const field of column.fields) {
          const height = defaultWidgetHeight(byKey.get(field));
          widgets.push({
            id: `widget-${nextId++}`,
            kind: 'field',
            field,
            x,
            y: columnY,
            width: Math.max(1, end - x),
            height,
          });
          columnY += height;
        }
        rowHeight = Math.max(rowHeight, columnY - y);
        x = end;
      }
      y += rowHeight;
    }
    return {
      id: `tab-${index}`,
      ...(block.title !== undefined ? { title: block.title } : {}),
      ...(block.titleKey ? { titleKey: block.titleKey } : {}),
      widgets,
    };
  });
  if (!tabs.length) tabs.push({ id: 'tab-0', widgets: [] });
  const left = [...(normalized.sidebar ?? [])];
  const used = new Set([...left, ...widgetsFields(tabs)]);
  const legacyLayouts = sources.filter(
    (source) =>
      source.formatVersion !== 4 &&
      source.formatVersion !== 5 &&
      ['create', 'detail', 'compact', 'mobile_create', 'mobile_detail'].includes(source.kind),
  );
  for (const key of legacyLayouts.flatMap(layoutFields))
    if (!used.has(key)) {
      left.push(key);
      used.add(key);
    }
  for (const field of defaultLayoutFields(fields))
    if (field.required && !used.has(field.key)) {
      left.push(field.key);
      used.add(field.key);
    }
  return migrateCardVariants(
    mainGroup({
      formatVersion: 4,
      entity: detail.entity,
      kind: 'detail',
      left,
      tabs,
      startTab: tabs[0]!.id,
      legacyLayouts: legacyLayouts.map(
        (source) => JSON.parse(JSON.stringify(source)) as LayoutDocument & { formatVersion: 2 | 3 },
      ),
    }),
  );
}
function mainGroup(source: LayoutDocument): LayoutDocument {
  if (source.main) return source;
  const left = source.left ?? [];
  const ids = widgetLayoutIds(source);
  delete source.left;
  source.main = {
    id: uniqueWidgetId(ids, 'main-fixed'),
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    children: left.map((field, y) => ({
      id: uniqueWidgetId(ids, `main-field-${y}`),
      kind: 'field',
      field,
      x: 0,
      y,
      width: 12,
      height: 1,
    })),
  };
  source.leftWidgets = [];
  return normalizeLayout(source);
}
function widgetsFields(tabs: readonly LayoutTab[]): string[] {
  return tabs.flatMap((tab) =>
    tab.widgets.flatMap((widget) => (widget.field ? [widget.field] : [])),
  );
}
export function widgetStyle(widget: LayoutWidget) {
  return {
    gridColumn: `${widget.x + 1} / span ${widget.width}`,
    gridRow: `${widget.y * 2 + 1} / span ${widget.height * 2}`,
  };
}
