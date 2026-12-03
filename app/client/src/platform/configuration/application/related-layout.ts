import { cloneJson, type ConfigurationBundle } from './contracts';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import {
  uniqueWidgetId,
  widgetLayoutIds,
  type RelationView,
  type LayoutWidget,
  type MiniTableColumns,
} from '@core/layouts/widget-contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import { selectCardVariant, updateCardVariant, type CardVariant } from '@core/layouts/card-layout';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { translateUi } from '@core/i18n/ui-text';

/** Mini-table controls and table gestures edit the same target-owned layout source. */
export function setMiniTableColumns(
  bundle: ConfigurationBundle,
  metadata: ObjectDescriptor,
  widget: LayoutWidget,
  variant: CardVariant,
  value: MiniTableColumns,
  create?: { id: string; name: string },
): { bundle: ConfigurationBundle; widget: LayoutWidget } | undefined {
  const source =
    bundle.layouts.find((item) => item.entity === metadata.key && item.kind === 'detail') ??
    metadata.detailLayout;
  if (!source) return;
  const id = create?.id ?? widget.miniTable?.presets?.[metadata.key];
  if (id && !create && !source.miniTablePresets?.[id]) return;
  const layout = cloneJson(migrateRecordLayout(source, [], metadata.fields));
  delete layout.revision;
  delete layout.policyRevision;
  for (const legacy of layout.legacyLayouts ?? []) {
    delete legacy.revision;
    delete legacy.policyRevision;
  }
  if (id) {
    layout.miniTablePresets = {
      ...layout.miniTablePresets,
      [id]: { ...value, name: create?.name ?? source.miniTablePresets![id]!.name },
    };
  } else layout.miniTableDefaults = { ...layout.miniTableDefaults, [variant]: value };
  return {
    bundle: {
      ...bundle,
      layouts: [
        ...bundle.layouts.filter((item) => item.entity !== metadata.key || item.kind !== 'detail'),
        layout,
      ],
    },
    widget: create
      ? {
          ...widget,
          miniTable: {
            ...widget.miniTable,
            presets: { ...widget.miniTable?.presets, [metadata.key]: create.id },
          },
        }
      : widget,
  };
}

/** Both relation settings and widget authoring publish the same layout source. */
export function setRelatedView(
  bundle: ConfigurationBundle,
  objectKey: string,
  field: string,
  view: RelationView | undefined,
  title: string,
  sectionId?: string,
): ConfigurationBundle {
  const next = { ...bundle };
  const existing = next.layouts.find((item) => item.entity === objectKey && item.kind === 'detail');
  if (!existing && !view) return next;
  let layout: LayoutDocument = existing
    ? migrateRecordLayout(
        cloneJson(existing),
        next.layouts.filter((item) => item.entity === objectKey),
        [],
      )
    : {
        formatVersion: 4,
        entity: objectKey,
        kind: 'detail',
        main: { id: 'main', kind: 'group', x: 0, y: 0, width: 12, height: 4, children: [] },
        tabs: [{ id: 'details', title: translateUi('recordsData'), widgets: [] }],
        startTab: 'details',
      };
  layout = migrateRecordLayout(layout, [], []);
  for (const variant of ['standard', 'full'] as const) {
    const projection = selectCardVariant(layout, variant);
    setVariantView(projection, field, view, title, sectionId);
    layout = updateCardVariant(layout, projection, variant);
  }
  next.layouts = [
    ...next.layouts.filter((item) => item.entity !== objectKey || item.kind !== 'detail'),
    layout,
  ];
  return next;
}
function setVariantView(
  layout: LayoutDocument,
  field: string,
  view: RelationView | undefined,
  title: string,
  sectionId?: string,
) {
  const current = layout.tabs?.find((tab) =>
    tab.widgets.some((widget) => widget.kind === 'relation' && widget.field === field),
  );
  if (current) {
    current.widgets = current.widgets.flatMap((widget) => {
      if (widget.kind !== 'relation' || widget.field !== field) return [widget];
      return view ? [{ ...widget, view }] : [];
    });
    if (!current.widgets.length && current.id.startsWith(`related-${field}`))
      layout.tabs = layout.tabs?.filter((tab) => tab.id !== current.id);
  } else if (view) {
    const used = widgetLayoutIds(layout);
    const section = layout.tabs?.find((tab) => tab.id === sectionId);
    const widget: LayoutWidget = {
      id: uniqueWidgetId(used, `view-${field}`),
      kind: 'relation',
      field,
      x: 0,
      y: Math.max(0, ...(section?.widgets ?? []).map((item) => item.y + item.height)),
      width: 12,
      height: 4,
      widthUnits: 4,
      hideTitle: true,
      view,
    };
    if (section) section.widgets.push(widget);
    else
      layout.tabs = [
        ...(layout.tabs ?? []),
        { id: uniqueWidgetId(used, `related-${field}`), title, widgets: [widget] },
      ];
  }
  if (!layout.tabs?.length)
    layout.tabs = [{ id: 'details', title: translateUi('recordsData'), widgets: [] }];
  if (!layout.tabs.some((tab) => tab.id === layout.startTab)) layout.startTab = layout.tabs[0]!.id;
}
export function relatedView(bundle: ConfigurationBundle, objectKey: string, field: string) {
  return bundle.layouts
    .find((item) => item.entity === objectKey && item.kind === 'detail')
    ?.tabs?.flatMap((tab) => tab.widgets)
    .find((widget) => widget.kind === 'relation' && widget.field === field)?.view;
}
