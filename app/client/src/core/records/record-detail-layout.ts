import { layoutFields, type LayoutDocument } from '@core/layouts/contracts';
import { projectCardRows, selectCardVariant, type CardVariant } from '@core/layouts/card-layout';
import { uniqueWidgetId, widgetLayoutIds, type LayoutWidget } from '@core/layouts/widget-contracts';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import { groupedScheduleField, scheduleColumn } from './record-schedule';

export function recordCardHeaderField(
  field: FieldDescriptor,
  kind: 'task' | 'crm',
  metadata?: ObjectDescriptor,
) {
  return (
    (field.schedulePart && groupedScheduleField(metadata, field.key)) ||
    (field.key === 'completed' && field.resultType === 'boolean') ||
    (field.key === 'priority' && field.resultType === 'enum') ||
    (kind === 'task' &&
      ['dueAt', 'allDay', 'startAt', 'scheduledEndAt', 'duration'].includes(field.key))
  );
}

export function recordCardKind(metadata?: ObjectDescriptor): 'task' | 'crm' | undefined {
  if (metadata?.key === 'Task') return 'task';
  if (
    metadata?.persistence === 'physical' &&
    !['TaskList', 'TaskListFolder', 'Tag'].includes(metadata.key)
  )
    return 'crm';
}

/** Record actions belong to the header; keep saved widget documents intact. */
export function recordDetailPresentationLayout(
  layout: LayoutDocument,
  omitted?: ReadonlySet<string>,
): LayoutDocument {
  return projectFields(
    layout,
    (widget) => widget.kind !== 'actions' && !(widget.field && omitted?.has(widget.field)),
    !!omitted,
    true,
  );
}

/** Legacy personal selections appear in the fixed group until the layout places them. */
export function placeLegacyRelatedFields(
  layout: LayoutDocument,
  selected: CardVariant,
  keys: readonly string[],
): LayoutDocument {
  const active = selectCardVariant(layout, selected);
  if (!active.main || !keys.length) return layout;
  const placed = new Set(layoutFields(active));
  const fields = [...new Set(keys)].filter((key) => !placed.has(key));
  if (!fields.length) return layout;
  const children = active.main.children ?? [];
  const used = widgetLayoutIds(active);
  const y = Math.max(0, ...children.map((child) => child.y + child.height));
  const main = {
    ...active.main,
    children: [
      ...children,
      ...fields.map((field, index): LayoutWidget => ({
        id: uniqueWidgetId(used, `legacy-field-${field.replaceAll('.', '-')}`),
        kind: 'field',
        field,
        x: 0,
        y: y + index,
        width: 12,
        height: 1,
      })),
    ],
  };
  return selected === 'full' && layout.fullLayout
    ? { ...layout, fullLayout: { ...layout.fullLayout, main } }
    : { ...layout, main };
}

export function schedulePlacementLayout(
  layout: LayoutDocument,
  metadata: ObjectDescriptor,
): LayoutDocument {
  const start = scheduleColumn(metadata);
  if (!start) return layout;
  return projectFields(
    layout,
    (widget) =>
      widget.kind !== 'field' ||
      !widget.field ||
      widget.field === start ||
      !groupedScheduleField(metadata, widget.field),
    true,
  );
}

function projectFields(
  layout: LayoutDocument,
  include: (widget: LayoutWidget) => boolean,
  preserveMain: boolean,
  omitEmptyGroups = false,
): LayoutDocument {
  function widgets(source: readonly LayoutWidget[]): LayoutWidget[] {
    return source.flatMap((widget) => {
      if (!include(widget)) return [];
      if (!widget.children) return [widget];
      const children = widgets(widget.children);
      return omitEmptyGroups && widget.children.length && !children.length
        ? []
        : [{ ...widget, children }];
    });
  }
  function project<T extends Pick<LayoutDocument, 'main' | 'leftWidgets' | 'tabs'>>(source: T): T {
    return {
      ...source,
      ...(source.main
        ? {
            main:
              widgets([source.main])[0] ??
              (preserveMain ? { ...source.main, children: [] } : undefined),
          }
        : {}),
      ...(source.leftWidgets ? { leftWidgets: widgets(source.leftWidgets) } : {}),
      ...(source.tabs
        ? {
            tabs: source.tabs.map((tab) =>
              projectCardRows({ ...tab, widgets: widgets(tab.widgets) }),
            ),
          }
        : {}),
    };
  }
  return {
    ...project(layout),
    ...(layout.fullLayout ? { fullLayout: project(layout.fullLayout) } : {}),
  };
}
