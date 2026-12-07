import { layoutSchema, type LayoutDocument } from './contracts';
import { overlaps, orderedWidgets, type LayoutWidget } from './widget-contracts';
import { projectCardRows, reconcileCardRows, uniqueCardPlacement } from './card-layout';

export type WidgetPlacement = typeof placeWidget;

export function vacatedWidgetPosition(original: LayoutWidget, displaced: LayoutWidget) {
  return { ...displaced, x: Math.min(original.x, 12 - displaced.width), y: original.y };
}

/** Only explicit authoring invokes this placement solver. Data changes never do. */
export function placeWidget(
  source: readonly LayoutWidget[],
  moved: LayoutWidget,
  resizing = false,
): LayoutWidget[] | undefined {
  const original = source.find((item) => item.id === moved.id);
  if (!original || moved.x < 0 || moved.x + moved.width > 12 || moved.y > 9999) return;
  const displaced = source.filter((item) => item.id !== moved.id && overlaps(item, moved));
  const placed = [
    moved,
    ...source.filter((item) => item.id !== moved.id && !displaced.includes(item)),
  ];
  for (const [index, item] of displaced.entries()) {
    const swap = vacatedWidgetPosition(original, item);
    if (!resizing && index === 0 && !placed.some((other) => overlaps(swap, other))) {
      placed.push(swap);
      continue;
    }
    let candidate = { ...item, y: resizing ? moved.y + moved.height : item.y };
    while (candidate.y <= 9999 && placed.some((other) => overlaps(candidate, other))) {
      const blockers = placed.filter((other) => overlaps(candidate, other));
      candidate = { ...candidate, y: Math.max(...blockers.map((other) => other.y + other.height)) };
    }
    if (candidate.y > 9999) return;
    placed.push(candidate);
  }
  return source.map((item) => placed.find((other) => other.id === item.id)!);
}

export function findWidget(layout: LayoutDocument, id?: string): LayoutWidget | undefined {
  function find(widgets: readonly LayoutWidget[]): LayoutWidget | undefined {
    for (const widget of widgets) {
      if (widget.id === id) return widget;
      const child = find(widget.children ?? []);
      if (child) return child;
    }
  }
  return find([
    ...(layout.main ? [layout.main] : []),
    ...(layout.leftWidgets ?? []),
    ...(layout.tabs ?? []).flatMap((tab) => tab.widgets),
  ]);
}

export function modifyWidgets(
  widgets: readonly LayoutWidget[],
  id: string,
  replacement?: LayoutWidget,
): LayoutWidget[] {
  return widgets.flatMap((widget) =>
    widget.id === id
      ? replacement
        ? [replacement]
        : []
      : [
          {
            ...widget,
            ...(widget.children
              ? { children: modifyWidgets(widget.children, id, replacement) }
              : {}),
          },
        ],
  );
}

export function changeWidget(
  layout: LayoutDocument,
  id: string,
  replacement?: LayoutWidget,
): LayoutDocument {
  return {
    ...layout,
    main:
      layout.main && layout.main.id === id
        ? (replacement ?? layout.main)
        : layout.main && {
            ...layout.main,
            children: modifyWidgets(layout.main.children ?? [], id, replacement),
          },
    leftWidgets: modifyWidgets(layout.leftWidgets ?? [], id, replacement),
    tabs: layout.tabs?.map((tab) =>
      projectCardRows({
        ...tab,
        widgets: modifyWidgets(tab.widgets, id, replacement),
      }),
    ),
  };
}

/** One authoring transaction moves a widget between flow and grid regions. */
export function moveWidget(
  layout: LayoutDocument,
  id: string,
  region: string,
  position: { x: number; y: number },
  beforeId?: string,
  placement: WidgetPlacement = placeWidget,
): LayoutDocument | undefined {
  const widget = findWidget(layout, id);
  if (!widget || widget.id === layout.main?.id) return;
  const next = changeWidget(layout, id);
  if (region === 'left') {
    const items = orderedWidgets(next.leftWidgets ?? []);
    const index = items.findIndex((item) => item.id === beforeId);
    items.splice(index < 0 ? items.length : index, 0, widget);
    let y = 0;
    next.leftWidgets = items.map((item) => {
      const placed = { ...item, x: 0, y };
      y += item.height;
      return placed;
    });
  } else {
    const tab = next.tabs?.find((tab) => tab.id === region);
    if (!tab) return;
    const placed = placement([...tab.widgets, widget], { ...widget, ...position });
    if (!placed) return;
    tab.widgets = placed;
  }
  if (next.formatVersion === 5) {
    next.tabs = next.tabs?.map((tab) => reconcileCardRows(tab, 8));
    return uniqueCardPlacement(next);
  }
  return layoutSchema.safeParse(next).success ? next : undefined;
}

/** Field placement IDs survive moving between groups. Values are outside this document. */
export function moveField(
  layout: LayoutDocument,
  id: string,
  groupId: string,
  beforeId?: string,
): LayoutDocument | undefined {
  const field = findWidget(layout, id);
  const group = findWidget(layout, groupId);
  if (field?.kind !== 'field' || group?.kind !== 'group' || id === beforeId) return;
  const changed = changeWidget(layout, id);
  const target = findWidget(changed, groupId);
  if (!target) return;
  const children = [...(target.children ?? [])];
  const index = beforeId ? children.findIndex((item) => item.id === beforeId) : -1;
  children.splice(index < 0 ? children.length : index, 0, field);
  let y = 0;
  const ordered = children.map((child) => {
    const placed = { ...child, x: 0, y, width: 12 };
    y += child.height;
    return placed;
  });
  const next = changeWidget(changed, groupId, { ...target, children: ordered });
  if (next.formatVersion === 5) return uniqueCardPlacement(next);
  return layoutSchema.safeParse(next).success ? next : undefined;
}
