import { z } from 'zod';
import { coloringSchema } from '@core/presentation/coloring';
import {
  widgetSchema,
  cardSectionSchema,
  widgetFields,
  overlaps,
  cardTabSchema,
  cardVariantSchema,
  maxCardSections,
  maxCardTabs,
  maxCardSectionFields,
  maxCardLayoutNodes,
  miniTableColumnsSchema,
  miniTablePresetSchema,
  type CardLayoutVariant,
  type LayoutWidget,
} from './widget-contracts';
export const columnSchema = z.object({
  key: z.string(),
  fields: z.array(z.string()),
  width: z.number().optional(),
});
export const rowSchema = z.object({ key: z.string(), columns: z.array(columnSchema) });
export const blockSchema = z.object({
  key: z.string(),
  title: z.string().optional(),
  titleKey: z.string().optional(),
  rows: z.array(rowSchema),
});
export const legacyLayoutSchema = z.object({
  formatVersion: z.union([z.literal(2), z.literal(3)]),
  entity: z.string(),
  kind: z.enum(['create', 'detail', 'compact', 'mobile_create', 'mobile_detail', 'list', 'kanban']),
  blocks: z.array(blockSchema).optional(),
  fields: z.array(z.string()).optional(),
  sidebar: z.array(z.string()).optional(),
  revision: z.string().optional(),
  policyRevision: z.number().optional(),
});
export const layoutSchema = legacyLayoutSchema
  .extend({
    formatVersion: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
    left: z.array(z.string()).max(500).optional(),
    tableColoring: coloringSchema.nullable().optional(),
    main: widgetSchema.optional(),
    leftWidgets: z.array(widgetSchema).max(500).optional(),
    tabs: z.array(cardSectionSchema).min(1).max(maxCardSections).optional(),
    taskFieldScopes: z.record(z.string(), z.string()).optional(),
    taskListTemplates: z.record(z.string(), z.array(widgetSchema).max(500)).optional(),
    startTab: z.string().optional(),
    cardTabs: z.array(cardTabSchema).min(1).max(maxCardTabs).optional(),
    startCardTab: z.string().optional(),
    fullLayout: cardVariantSchema.optional(),
    miniTableDefaults: z
      .object({
        standard: miniTableColumnsSchema.optional(),
        full: miniTableColumnsSchema.optional(),
      })
      .strict()
      .optional(),
    miniTablePresets: z.record(z.string(), miniTablePresetSchema).optional(),
    legacyLayouts: z.array(legacyLayoutSchema).max(5).optional(),
  })
  .strict()
  .superRefine((layout, context) => {
    if (layout.tableColoring !== undefined && layout.kind !== 'list')
      context.addIssue({ code: 'custom', message: 'Table coloring requires a list layout' });
    if (layout.formatVersion !== 4 && layout.formatVersion !== 5) {
      if (
        layout.tabs ||
        layout.left ||
        layout.main ||
        layout.leftWidgets ||
        layout.startTab ||
        layout.legacyLayouts ||
        layout.taskFieldScopes ||
        layout.taskListTemplates ||
        layout.cardTabs ||
        layout.fullLayout ||
        layout.startCardTab ||
        layout.miniTableDefaults ||
        layout.miniTablePresets
      )
        context.addIssue({ code: 'custom', message: 'Widget layout requires formatVersion 4' });
      return;
    }
    if (layout.formatVersion === 4 && (layout.tabs?.length ?? 0) > 50)
      context.addIssue({ code: 'custom', message: 'Record layout has too many sections' });
    if (
      layout.formatVersion === 4 &&
      layout.tabs?.some((tab) => tab.widgets.length > 500 || (tab.rows?.length ?? 0) > 500)
    )
      context.addIssue({ code: 'custom', message: 'Layout exceeds section budget' });
    if ((layout.taskFieldScopes || layout.taskListTemplates) && layout.entity !== 'Task')
      context.addIssue({
        code: 'custom',
        message: 'Only tasks support field scopes and list templates',
      });
    if (
      layout.kind !== 'detail' ||
      !(layout.main || layout.left) ||
      !layout.tabs ||
      !layout.tabs.some((tab) => tab.id === layout.startTab) ||
      layout.blocks ||
      layout.fields ||
      layout.sidebar
    )
      context.addIssue({
        code: 'custom',
        message: 'Record layout requires left, tabs and startTab',
      });
    if (
      layout.main &&
      (layout.left ||
        layout.main.kind !== 'group' ||
        layout.main.children?.some((child) => child.kind !== 'field'))
    )
      context.addIssue({
        code: 'custom',
        message: 'Fixed main must contain field placements; historical left cannot coexist',
      });
    if (layout.leftWidgets && !layout.main)
      context.addIssue({ code: 'custom', message: 'Left widgets require a main group' });
    const ids = new Set<string>();
    const fields = new Set<string>();
    const fieldLimit = layout.formatVersion === 5 ? maxCardSectionFields : 500;
    const nodeLimit = layout.formatVersion === 5 ? maxCardLayoutNodes : 2000;
    function identity(id: string) {
      if (ids.has(id)) context.addIssue({ code: 'custom', message: 'Duplicate widget/tab ID' });
      ids.add(id);
    }
    function field(key: string) {
      if (fields.has(key))
        context.addIssue({ code: 'custom', message: 'Duplicate field placement' });
      fields.add(key);
    }
    function widgets(items: readonly LayoutWidget[], depth = 0) {
      if (depth > 8) {
        context.addIssue({ code: 'custom', message: 'Too many nested groups' });
        return;
      }
      items.forEach((widget, index) => {
        if (depth > 0 && widget.kind === 'relation')
          context.addIssue({ code: 'custom', message: 'Related views require a separate tab' });
        identity(widget.id);
        if (widget.field && widget.kind !== 'relation') field(widget.field);
        if (
          (layout.formatVersion !== 5 || depth > 0) &&
          items.slice(0, index).some((other) => overlaps(widget, other))
        )
          context.addIssue({ code: 'custom', message: 'Overlapping widgets' });
        widgets(widget.children ?? [], depth + 1);
      });
    }
    layout.left?.forEach(field);
    if (layout.main) widgets([layout.main]);
    if (layout.main) fields.clear();
    if (layout.leftWidgets?.some((item) => item.kind === 'relation'))
      context.addIssue({ code: 'custom', message: 'Related views require a tab' });
    widgets(layout.leftWidgets ?? []);
    layout.tabs?.forEach((tab) => {
      if (layout.formatVersion === 5) fields.clear();
      identity(tab.id);
      widgets(tab.widgets);
      if (fields.size > fieldLimit)
        context.addIssue({ code: 'custom', message: 'Layout exceeds field budget' });
    });
    if (ids.size > nodeLimit || fields.size > fieldLimit)
      context.addIssue({ code: 'custom', message: 'Layout exceeds budget' });
    if (layout.formatVersion === 5) {
      validateCardVariant(layout, 4, (message) => context.addIssue({ code: 'custom', message }));
      if (layout.fullLayout) {
        validateCardVariant(layout.fullLayout, 8, (message) =>
          context.addIssue({ code: 'custom', message }),
        );
        // Validate full-variant fields and identities with their own namespace.
        ids.clear();
        fields.clear();
        widgets([layout.fullLayout.main]);
        fields.clear();
        widgets(layout.fullLayout.leftWidgets ?? []);
        layout.fullLayout.tabs.forEach((tab) => {
          fields.clear();
          identity(tab.id);
          widgets(tab.widgets);
          if (fields.size > fieldLimit)
            context.addIssue({ code: 'custom', message: 'Layout exceeds field budget' });
        });
      }
    } else if (layout.cardTabs || layout.fullLayout || layout.startCardTab)
      context.addIssue({ code: 'custom', message: 'Card variants require formatVersion 5' });
    if (ids.size > nodeLimit || fields.size > fieldLimit)
      context.addIssue({ code: 'custom', message: 'Layout exceeds budget' });
  });
export type LayoutDocument = z.infer<typeof layoutSchema>;
export type LayoutBlock = z.infer<typeof blockSchema>;
export type LayoutKind = LayoutDocument['kind'];
function validateCardVariant(
  variant: Partial<CardLayoutVariant>,
  capacity: number,
  issue: (message: string) => void,
): void {
  if (
    !variant.main ||
    variant.main.kind !== 'group' ||
    variant.main.children?.some((widget) => widget.kind !== 'field') ||
    !variant.cardTabs?.length ||
    !variant.cardTabs.some((tab) => tab.id === variant.startCardTab)
  ) {
    issue('Card variant requires main, cardTabs and a valid starting card tab');
    return;
  }
  const sections = new Set(variant.tabs?.map((section) => section.id));
  const usedSections = new Set<string>();
  const usedTabs = new Set<string>();
  const usedServices = new Set<string>();
  for (const tab of variant.cardTabs) {
    if (usedTabs.has(tab.id)) issue('Duplicate card tab');
    usedTabs.add(tab.id);
    for (const section of tab.sectionIds) {
      if (!sections.has(section) || usedSections.has(section))
        issue('Invalid card tab section reference');
      usedSections.add(section);
    }
    for (const service of tab.services ?? []) {
      if (usedServices.has(service)) issue('Duplicate service section');
      usedServices.add(service);
    }
  }
  if (usedSections.size !== sections.size) issue('Every section must belong to a card tab');
  const rowIds = new Set<string>();
  for (const section of variant.tabs ?? []) {
    const widgets = new Map(section.widgets.map((widget) => [widget.id, widget]));
    const placed = new Set<string>();
    if (!section.rows) issue('Card sections require explicit rows');
    for (const row of section.rows ?? []) {
      if (rowIds.has(row.id)) issue('Duplicate card row');
      rowIds.add(row.id);
      let used = 0;
      for (const id of row.widgetIds) {
        const widget = widgets.get(id);
        if (!widget || placed.has(id)) {
          issue('Invalid card row widget reference');
          continue;
        }
        placed.add(id);
        const width =
          widget.widthUnits ?? (widget.kind === 'group' || widget.kind === 'relation' ? 4 : 2);
        if (widget.kind === 'group' && width < 3) issue('Field groups require 480 pixels');
        if (widget.kind === 'relation' && width < 4) issue('Mini tables require 640 pixels');
        if (widget.kind === 'field' && widget.height === 0.5)
          issue('Linear fields require a field group');
        used += width;
      }
      if (used > capacity) issue('Card row exceeds its layout width');
    }
    if (placed.size !== widgets.size) issue('Every widget must belong to a row');
  }
}
export function tableColumnWidths(layout: LayoutDocument): Record<string, number> {
  return Object.fromEntries(
    (layout.blocks ?? []).flatMap((block) =>
      block.rows.flatMap((row) =>
        row.columns.flatMap((column) =>
          column.width === undefined
            ? []
            : column.fields.map((key) => [key, column.width!] as const),
        ),
      ),
    ),
  );
}
export function layoutFields(layout: LayoutDocument): string[] {
  if (layout.formatVersion === 4 || layout.formatVersion === 5)
    return [
      ...new Set([
        ...(layout.main
          ? widgetFields([layout.main, ...(layout.leftWidgets ?? [])])
          : (layout.left ?? [])),
        ...(layout.tabs ?? []).flatMap((tab) => widgetFields(tab.widgets)),
        ...(layout.fullLayout
          ? [
              ...widgetFields([layout.fullLayout.main, ...(layout.fullLayout.leftWidgets ?? [])]),
              ...layout.fullLayout.tabs.flatMap((tab) => widgetFields(tab.widgets)),
            ]
          : []),
      ]),
    ];
  return [
    ...(layout.fields ??
      (layout.blocks ?? []).flatMap((block) =>
        block.rows.flatMap((row) => row.columns.flatMap((column) => column.fields)),
      )),
    ...(layout.sidebar ?? []),
  ];
}
export function isCardLayout(kind: LayoutKind): boolean {
  return kind === 'create' || kind === 'detail' || kind === 'compact';
}
export function columnLimit(kind: LayoutKind): number {
  return kind.startsWith('mobile_') ? 1 : kind === 'compact' || kind === 'create' ? 2 : 4;
}
export function normalizeLayout(layout: LayoutDocument): LayoutDocument {
  const result = layoutSchema.parse(layout);
  if (result.formatVersion === 4 || result.formatVersion === 5) return result;
  result.formatVersion = 3;
  if (result.kind.startsWith('mobile_')) {
    result.fields = layoutFields(result);
    delete result.blocks;
    delete result.sidebar;
    return result;
  }
  if (!isCardLayout(result.kind)) return result;
  const limit = columnLimit(result.kind);
  result.blocks = (result.blocks ?? []).map((block) => ({
    ...block,
    rows: block.rows.flatMap((row) => {
      const cells = row.columns.flatMap((column) =>
        column.fields.length <= 1
          ? [column]
          : column.fields.map((field, index) => ({
              ...column,
              key: `${column.key}Part${index}`,
              fields: [field],
            })),
      );
      return Array.from({ length: Math.ceil(cells.length / limit) }, (_, index) => ({
        key: index === 0 ? row.key : `${row.key}Part${index}`,
        columns: cells.slice(index * limit, (index + 1) * limit),
      }));
    }),
  }));
  return result;
}
