import { z } from 'zod';
import { dynamicValueSchema } from '@core/filters/dynamic-value';
import { pipelineMetricSpecSchema } from '@core/analytics/pipeline-metric-contracts';
import type { Filter } from '@core/records/contracts';
// One extra section preserves the old left column at the fifty-section migration limit.
// A migrated v5 variant can contain the union of both historical variants.
export const maxCardSections = 102;
export const maxCardTabs = 100;
export const maxCardSectionFields = 1000;
export const maxCardLayoutNodes = 5002;
export const viewFilter: z.ZodType<Filter> = z.lazy(() =>
  z.union([
    z
      .object({
        field: z.string(),
        op: z.literal('eq'),
        value: z.unknown(),
        relatedGroup: z.literal(true),
      })
      .strict(),
    z
      .object({ field: z.string(), op: z.literal('is_null'), relatedGroup: z.literal(true) })
      .strict(),
    z.object({ logic: z.enum(['and', 'or']), filters: z.array(viewFilter).max(20) }).strict(),
    z.object({ field: z.string(), op: z.enum(['is_null', 'is_not_null']) }).strict(),
    z
      .object({
        field: z.string(),
        op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']),
        value: z.unknown(),
      })
      .strict(),
    z
      .object({
        field: z.string(),
        op: z.enum([
          'contains',
          'not_contains',
          'starts_with',
          'not_starts_with',
          'ends_with',
          'not_ends_with',
        ]),
        value: z.union([z.string(), dynamicValueSchema]),
      })
      .strict(),
    z
      .object({
        field: z.string(),
        op: z.enum(['in', 'not_in']),
        value: z.union([z.array(z.unknown()), dynamicValueSchema]),
      })
      .strict(),
    z
      .object({
        field: z.string(),
        op: z.enum(['has', 'not_has', 'has_task_resource', 'not_has_task_resource']),
        value: z.union([
          z.object({ objectKey: z.string(), recordId: z.string() }).strict(),
          dynamicValueSchema,
        ]),
      })
      .strict(),
  ]),
);
export const relationViewSchema = z
  .object({
    views: z
      .array(z.enum(['table', 'kanban', 'calendar']))
      .min(1)
      .max(3),
    columns: z.array(z.string()).max(100).optional(),
    widths: z.record(z.string(), z.number().int().min(60).max(1600)).optional(),
    cardFields: z.array(z.string()).max(30).optional(),
    calendarFields: z.array(z.string()).max(30).optional(),
    filters: z.array(viewFilter).max(20).optional(),
    sort: z.object({ field: z.string(), direction: z.enum(['asc', 'desc']) }).optional(),
    colors: z.record(z.string(), z.string().regex(/^#[a-f0-9]{6}$/i)).optional(),
    allowAdd: z.boolean().optional(),
  })
  .strict();
export type RelationView = z.infer<typeof relationViewSchema>;
export const miniTableColumnsSchema = z
  .object({
    columns: z.array(z.string()).max(100),
    widths: z.record(z.string(), z.number().int().min(60).max(1600)).optional(),
  })
  .strict();
export type MiniTableColumns = z.infer<typeof miniTableColumnsSchema>;
export const miniTablePresetSchema = miniTableColumnsSchema.extend({
  name: z.string().min(1).max(120),
});
export const miniTableWidgetSchema = z
  .object({
    display: z.enum(['table', 'list', 'tags']).optional(),
    presets: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const analyticsWidgetSchema = z
  .object({
    type: z.enum(['metric', 'chart', 'records', 'activity']),
    objectKey: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/),
    aggregate: z.enum(['count', 'sum', 'avg', 'min', 'max']).optional(),
    field: z.string().optional(),
    groupBy: z.string().optional(),
    chart: z.enum(['bar', 'column', 'donut', 'line']).optional(),
    legend: z.enum(['hover', 'below']).optional(),
    presetId: z.uuid().optional(),
    filters: z.array(viewFilter).max(20).optional(),
    columns: z.array(z.string()).max(100).optional(),
    relationField: z.string().optional(),
    pipelineMetric: pipelineMetricSpecSchema.optional(),
    alignment: z.enum(['left', 'center', 'right']).optional(),
    textColor: z
      .string()
      .regex(/^#[a-f0-9]{6}$/i)
      .optional(),
  })
  .strict();
export type AnalyticsWidgetConfig = z.infer<typeof analyticsWidgetSchema>;

export interface LayoutWidget {
  id: string;
  kind: 'field' | 'group' | 'actions' | 'relation' | 'analytics';
  x: number;
  y: number;
  width: number;
  height: number;
  /** Card-row width in 160 CSS-pixel units; board geometry stays independent. */
  widthUnits?: number;
  field?: string;
  title?: string;
  hideTitle?: boolean;
  labelPosition?: 'left' | 'top';
  collectionStyle?: 'chips';
  labelWidth?: number;
  children?: LayoutWidget[];
  view?: RelationView;
  analytics?: AnalyticsWidgetConfig;
  miniTable?: z.infer<typeof miniTableWidgetSchema>;
}
const id = z.string().regex(/^[a-z][a-zA-Z0-9-]{0,62}$/);
export const widgetSchema: z.ZodType<LayoutWidget> = z.lazy(() =>
  z
    .object({
      id,
      kind: z.enum(['field', 'group', 'actions', 'relation', 'analytics']),
      x: z.number().int().min(0).max(11),
      y: z.number().multipleOf(0.5).min(0).max(9999),
      width: z.number().int().min(1).max(12),
      height: z.number().min(0.5).max(100).multipleOf(0.5),
      widthUnits: z.number().int().min(1).max(8).optional(),
      field: z.string().optional(),
      title: z.string().max(200).optional(),
      hideTitle: z.boolean().optional(),
      labelPosition: z.enum(['left', 'top']).optional(),
      collectionStyle: z.literal('chips').optional(),
      labelWidth: z.number().int().min(1).max(400).optional(),
      children: z.array(widgetSchema).max(500).optional(),
      view: relationViewSchema.optional(),
      analytics: analyticsWidgetSchema.optional(),
      miniTable: miniTableWidgetSchema.optional(),
    })
    .strict()
    .superRefine((widget, context) => {
      if (widget.kind !== 'analytics' && widget.height !== 0.5 && !Number.isInteger(widget.height))
        context.addIssue({
          code: 'custom',
          message: 'Only analytics widgets use fractional heights above half a unit',
        });
      if (widget.x + widget.width > 12)
        context.addIssue({ code: 'custom', message: 'Widget exceeds 12 columns' });
      if ((widget.kind === 'field' || widget.kind === 'relation') !== Boolean(widget.field))
        context.addIssue({ code: 'custom', message: 'Only field widgets have a field' });
      if ((widget.kind === 'group') !== Boolean(widget.children))
        context.addIssue({ code: 'custom', message: 'Only groups have children' });
      if (
        (widget.kind === 'relation' && !widget.view) ||
        (widget.view && !['field', 'relation'].includes(widget.kind))
      )
        context.addIssue({ code: 'custom', message: 'Related views require view settings' });
      if ((widget.kind === 'analytics') !== Boolean(widget.analytics))
        context.addIssue({ code: 'custom', message: 'Analytics widgets require settings' });
      if (widget.kind === 'group' && widget.height < 1)
        context.addIssue({ code: 'custom', message: 'Groups require at least one unit' });
      if (widget.labelWidth !== undefined && widget.kind === 'actions')
        context.addIssue({
          code: 'custom',
          message: 'Only fields and groups configure label columns',
        });
      if (widget.miniTable && widget.kind !== 'relation')
        context.addIssue({ code: 'custom', message: 'Mini tables require a relation widget' });
    }),
);
function sectionSchema(limit: number) {
  return z
    .object({
      id,
      title: z.string().max(200).optional(),
      titleKey: z.string().optional(),
      expandedOnOpen: z.boolean().optional(),
      independentFields: z.boolean().optional(),
      widgets: z.array(widgetSchema).max(limit),
      rows: z
        .array(z.object({ id, widgetIds: z.array(id).max(4) }).strict())
        .max(limit)
        .optional(),
    })
    .strict();
}
export const widgetTabSchema = sectionSchema(500);
export const cardSectionSchema = sectionSchema(maxCardSectionFields);
export type LayoutTab = z.infer<typeof widgetTabSchema>;
export type CardRow = NonNullable<LayoutTab['rows']>[number];
export const cardServiceKeys = [
  'tasks',
  'subtasks',
  'dependencies',
  'bookingAccess',
  'resourceLoad',
  'resources',
  'files',
  'history',
] as const;
export const cardTabSchema = z
  .object({
    id,
    title: z.string().max(200).optional(),
    titleKey: z.string().optional(),
    sectionIds: z.array(id).max(maxCardSections),
    services: z.array(z.enum(cardServiceKeys)).max(cardServiceKeys.length).optional(),
  })
  .strict();
export type CardTab = z.infer<typeof cardTabSchema>;
export const cardVariantSchema = z
  .object({
    main: widgetSchema,
    leftWidgets: z.array(widgetSchema).max(500).optional(),
    tabs: z.array(cardSectionSchema).min(1).max(maxCardSections),
    startTab: id,
    cardTabs: z.array(cardTabSchema).min(1).max(maxCardTabs),
    startCardTab: id,
    taskListTemplates: z.record(z.string(), z.array(widgetSchema).max(500)).optional(),
  })
  .strict();
export type CardLayoutVariant = z.infer<typeof cardVariantSchema>;
export function widgetLayoutIds(layout: {
  main?: LayoutWidget;
  leftWidgets?: LayoutWidget[];
  tabs?: LayoutTab[];
}): Set<string> {
  const ids = new Set(layout.tabs?.map((tab) => tab.id));
  function collect(widgets: readonly LayoutWidget[]) {
    for (const widget of widgets) {
      ids.add(widget.id);
      collect(widget.children ?? []);
    }
  }
  collect([
    ...(layout.main ? [layout.main] : []),
    ...(layout.leftWidgets ?? []),
    ...(layout.tabs ?? []).flatMap((tab) => tab.widgets),
  ]);
  return ids;
}
/** Deterministic bounded identities, shared by migration and required placements. */
export function uniqueWidgetId(used: Set<string>, hint: string): string {
  const base = hint.slice(0, 63);
  let candidate = base;
  for (let suffix = 1; used.has(candidate); suffix++) {
    const ending = `-${suffix}`;
    candidate = `${base.slice(0, 63 - ending.length)}${ending}`;
  }
  used.add(candidate);
  return candidate;
}
export function widgetFields(widgets: readonly LayoutWidget[], includeRelations = false): string[] {
  return widgets.flatMap((widget) =>
    widget.kind === 'field' || (includeRelations && widget.kind === 'relation')
      ? [widget.field!]
      : widgetFields(widget.children ?? [], includeRelations),
  );
}
export function orderedWidgets(widgets: readonly LayoutWidget[]): LayoutWidget[] {
  return [...widgets].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id, 'en'));
}
export function overlaps(a: LayoutWidget, b: LayoutWidget): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

export function relationWidgetTitleHidden(
  widget: Pick<LayoutWidget, 'id' | 'kind' | 'hideTitle'>,
): boolean {
  return widget.hideTitle ?? (widget.kind === 'relation' && widget.id.startsWith('view-'));
}
