import type { LayoutDocument } from './contracts';
import {
  cardServiceKeys,
  orderedWidgets,
  uniqueWidgetId,
  widgetLayoutIds,
  widgetFields,
  type CardLayoutVariant,
  type CardRow,
  type LayoutTab,
  type LayoutWidget,
} from './widget-contracts';

export type CardVariant = 'standard' | 'full';
export const CARD_WIDTH_UNIT = 160;
export const cardCapacity = (variant: CardVariant) => (variant === 'full' ? 8 : 4);
export const cardWidgetMinimum = (widget: LayoutWidget) =>
  widget.kind === 'group' ? 3 : widget.kind === 'relation' ? 4 : 1;
export function cardWidgetUnits(widget: LayoutWidget): number {
  return Math.max(
    cardWidgetMinimum(widget),
    widget.widthUnits ?? (widget.kind === 'group' || widget.kind === 'relation' ? 4 : 2),
  );
}
/** Read projections may hide widgets; never retain their field-bearing references. */
export function projectCardRows(section: LayoutTab): LayoutTab {
  const ids = new Set(section.widgets.map((widget) => widget.id));
  return {
    ...section,
    ...(section.rows
      ? {
          rows: section.rows.map((row) => ({
            ...row,
            widgetIds: row.widgetIds.filter((id) => ids.has(id)),
          })),
        }
      : {}),
  };
}
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Rows are the card placement owner. Legacy board x/y values remain exportable. */
export function reconcileCardRows(
  section: LayoutTab,
  capacity: number,
  reservedIds?: Set<string>,
): LayoutTab {
  const widgets = section.widgets.map((widget) => ({
    ...widget,
    widthUnits: Math.min(capacity, cardWidgetUnits(widget)),
    ...(widget.kind === 'field' && widget.height === 0.5 ? { height: 1 } : {}),
  }));
  const available = new Map(widgets.map((widget) => [widget.id, widget]));
  const used = new Set<string>();
  const ids =
    reservedIds ??
    new Set([
      section.id,
      ...widgets.map((widget) => widget.id),
      ...(section.rows ?? []).map((row) => row.id),
    ]);
  const rows: CardRow[] = [];
  const append = (source: CardRow) => {
    let row: CardRow = { id: source.id, widgetIds: [] };
    let occupied = 0;
    for (const id of source.widgetIds) {
      const widget = available.get(id);
      if (!widget || used.has(id)) continue;
      used.add(id);
      if (row.widgetIds.length === 4 || occupied + cardWidgetMinimum(widget) > capacity) {
        rows.push(row);
        row = { id: uniqueWidgetId(ids, `row-${section.id}-${rows.length}`), widgetIds: [] };
        occupied = 0;
      }
      widget.widthUnits = Math.min(widget.widthUnits, capacity - occupied);
      row.widgetIds.push(id);
      occupied += widget.widthUnits;
    }
    rows.push(row);
  };
  if (section.rows) section.rows.forEach(append);
  else {
    const coordinates = new Map<number, string[]>();
    for (const widget of orderedWidgets(widgets))
      coordinates.set(widget.y, [...(coordinates.get(widget.y) ?? []), widget.id]);
    for (const list of coordinates.values())
      append({ id: uniqueWidgetId(ids, `row-${section.id}-${rows.length}`), widgetIds: list });
  }
  const missing = orderedWidgets(widgets).filter((widget) => !used.has(widget.id));
  for (const widget of missing)
    append({ id: uniqueWidgetId(ids, `row-${section.id}-${rows.length}`), widgetIds: [widget.id] });
  return { ...section, widgets, rows };
}

function variant(source: LayoutDocument | CardLayoutVariant, capacity: number): CardLayoutVariant {
  if (!source.main) throw new Error('A card layout requires its main group');
  const ids = widgetLayoutIds(source);
  for (const section of source.tabs ?? []) for (const row of section.rows ?? []) ids.add(row.id);
  const extra = source.leftWidgets?.length
    ? [
        {
          id: uniqueWidgetId(ids, 'additional-section'),
          titleKey: 'details',
          widgets: source.leftWidgets,
        },
      ]
    : [];
  const sections = [...extra, ...(source.tabs ?? [])].map((section) =>
    reconcileCardRows(section, capacity, ids),
  );
  if (!sections.length)
    sections.push({ id: uniqueWidgetId(ids, 'details'), widgets: [], rows: [] });
  const known = new Set(sections.map((section) => section.id));
  const used = new Set<string>();
  const cardTabs = source.cardTabs?.length
    ? source.cardTabs.map((tab) => ({
        ...tab,
        sectionIds: tab.sectionIds.filter((id) => {
          if (!known.has(id) || used.has(id)) return false;
          used.add(id);
          return true;
        }),
      }))
    : [
        {
          id: uniqueWidgetId(ids, 'main-tab'),
          titleKey: 'main',
          sectionIds: [],
          services: [...cardServiceKeys],
        },
      ];
  cardTabs[0]!.sectionIds.push(
    ...sections.filter((section) => !used.has(section.id)).map((section) => section.id),
  );
  return {
    main: copy(source.main),
    leftWidgets: [],
    tabs: sections,
    startTab: known.has(source.startTab ?? '') ? source.startTab! : sections[0]!.id,
    cardTabs,
    startCardTab: cardTabs.some((tab) => tab.id === source.startCardTab)
      ? source.startCardTab!
      : cardTabs[0]!.id,
    ...(source.taskListTemplates ? { taskListTemplates: copy(source.taskListTemplates) } : {}),
  };
}

/** Upgrade both variants once; later edits never copy one variant over the other. */
export function migrateCardVariants(source: LayoutDocument): LayoutDocument {
  const standard = variant(copy(source), 4);
  const full = source.fullLayout ? variant(copy(source.fullLayout), 8) : copy(standard);
  return { ...copy(source), ...standard, formatVersion: 5, fullLayout: full };
}

export function selectCardVariant(source: LayoutDocument, selected: CardVariant): LayoutDocument {
  if (source.formatVersion !== 5) return source;
  const { fullLayout, ...standard } = source;
  if (selected !== 'full' || !fullLayout) return copy(standard);
  const { taskListTemplates: _standardTemplates, ...common } = standard;
  return { ...copy(common), ...copy(fullLayout) };
}

function directKeys(section: LayoutTab): string[] {
  const widgets = new Map(section.widgets.map((item) => [item.id, item]));
  const ordered = new Set([
    ...(section.rows ?? []).flatMap((row) => row.widgetIds),
    ...widgets.keys(),
  ]);
  return [...ordered].flatMap((id) => {
    const widget = widgets.get(id);
    return widget?.kind === 'field' ? [widget.field!] : [];
  });
}

function setSectionFields<T extends LayoutDocument | CardLayoutVariant>(
  layout: T,
  id: string,
  capacity: number,
  selected: readonly string[],
  source?: LayoutTab,
): T {
  const section = layout.tabs?.find((item) => item.id === id);
  if (!section) return layout;
  const keys = new Set(selected);
  const widgets = section.widgets.filter(
    (widget) => widget.kind !== 'field' || keys.has(widget.field!),
  );
  const present = new Set(widgetFields(widgets));
  const byId = new Map(widgets.map((widget) => [widget.id, widget]));
  const rows = (section.rows ?? reconcileCardRows(section, capacity).rows ?? []).map((row) => ({
    ...row,
    widgetIds: row.widgetIds.filter((key) => byId.has(key)),
  }));
  const ids = widgetLayoutIds(layout);
  for (const tab of layout.tabs ?? []) for (const row of tab.rows ?? []) ids.add(row.id);
  for (const tab of layout.cardTabs ?? []) ids.add(tab.id);
  for (const field of keys) {
    if (present.has(field)) continue;
    const widget: LayoutWidget = {
      id: uniqueWidgetId(
        ids,
        source?.widgets.find((item) => item.kind === 'field' && item.field === field)?.id ??
          'field-' + field.replace(/[^a-zA-Z0-9-]/g, '-'),
      ),
      kind: 'field',
      field,
      x: 0,
      y: 0,
      width: 6,
      height: 1,
      widthUnits: 2,
    };
    let row = rows.find(
      (item) =>
        item.widgetIds.length < 4 &&
        item.widgetIds.reduce((total, key) => total + cardWidgetUnits(byId.get(key)!), 0) + 2 <=
          capacity,
    );
    if (!row) {
      row = { id: uniqueWidgetId(ids, `row-${id}-${rows.length}`), widgetIds: [] };
      rows.push(row);
    }
    row.widgetIds.push(widget.id);
    byId.set(widget.id, widget);
    widgets.push(widget);
    present.add(field);
  }
  return {
    ...layout,
    tabs: layout.tabs!.map((item) => (item === section ? { ...section, widgets, rows } : item)),
  };
}

function ensureSection<T extends LayoutDocument | CardLayoutVariant>(
  layout: T,
  source: CardLayoutVariant,
  section: LayoutTab,
): T {
  if (layout.tabs?.some((item) => item.id === section.id)) return layout;
  const owner = source.cardTabs.find((tab) => tab.sectionIds.includes(section.id));
  if (!owner) return layout;
  const cardTabs = [...(layout.cardTabs ?? [])];
  const ids = widgetLayoutIds(layout);
  for (const tab of layout.tabs ?? []) for (const row of tab.rows ?? []) ids.add(row.id);
  if (ids.has(section.id) || ids.has(owner.id)) {
    const reserved = new Set([section.id, owner.id]);
    for (const tab of cardTabs) ids.add(tab.id);
    for (const id of reserved) ids.add(id);
    const renamed = new Map<string, string>();
    const remap = (widget: LayoutWidget): LayoutWidget => {
      const id = reserved.has(widget.id) ? uniqueWidgetId(ids, widget.id) : widget.id;
      if (id !== widget.id) renamed.set(widget.id, id);
      return {
        ...widget,
        id,
        ...(widget.children ? { children: widget.children.map(remap) } : {}),
      };
    };
    layout = {
      ...layout,
      ...(layout.main ? { main: remap(layout.main) } : {}),
      leftWidgets: layout.leftWidgets?.map(remap),
      tabs: layout.tabs?.map((tab) => {
        const widgets = tab.widgets.map(remap);
        const rows = tab.rows?.map((row) => ({
          id: reserved.has(row.id) ? uniqueWidgetId(ids, row.id) : row.id,
          widgetIds: row.widgetIds.map((id) => renamed.get(id) ?? id),
        }));
        return { ...tab, widgets, rows };
      }),
    };
  }
  const index = cardTabs.findIndex((tab) => tab.id === owner.id);
  if (index >= 0)
    cardTabs[index] = {
      ...cardTabs[index]!,
      sectionIds: [...cardTabs[index]!.sectionIds, section.id],
    };
  else
    cardTabs.push({
      id: owner.id,
      title: owner.title,
      titleKey: owner.titleKey,
      sectionIds: [section.id],
      services: [],
    });
  return {
    ...layout,
    cardTabs,
    tabs: [...(layout.tabs ?? []), { ...section, widgets: [], rows: [] }],
  };
}

export function updateSectionFields(
  layout: LayoutDocument,
  sectionId: string,
  selected: CardVariant,
  orderedSelectedKeys: readonly string[],
): LayoutDocument {
  const projection = selectCardVariant(layout, selected);
  const edited = setSectionFields(
    projection,
    sectionId,
    cardCapacity(selected),
    orderedSelectedKeys,
  );
  return updateCardVariant(layout, edited, selected);
}

function removeLinkedSections<T extends LayoutDocument | CardLayoutVariant>(
  layout: T,
  removed: ReadonlySet<string>,
): T {
  const tabs = (layout.tabs ?? []).filter(
    (section) => section.independentFields || !removed.has(section.id),
  );
  if (tabs.length === layout.tabs?.length) return layout;
  const kept = new Set(tabs.map((item) => item.id));
  const cardTabs = (layout.cardTabs ?? []).map((tab) => ({
    ...tab,
    sectionIds: tab.sectionIds.filter((id) => kept.has(id)),
  }));
  if (!tabs.length) {
    const ids = widgetLayoutIds(layout);
    for (const tab of cardTabs) ids.add(tab.id);
    const id = uniqueWidgetId(ids, 'details');
    tabs.push({ id, independentFields: true, widgets: [], rows: [] });
    cardTabs[0]?.sectionIds.push(id);
  }
  return {
    ...layout,
    tabs,
    cardTabs,
    startTab: tabs.some((item) => item.id === layout.startTab) ? layout.startTab : tabs[0]!.id,
  };
}

function materializeFull(layout: LayoutDocument): LayoutDocument {
  return layout.formatVersion === 5 && !layout.fullLayout
    ? { ...layout, fullLayout: variant(copy(layout), cardCapacity('standard')) }
    : layout;
}

/** Older formats allowed a tab and a section to use the same ID. */
function separateTabIds(layout: LayoutDocument): LayoutDocument {
  if (!layout.fullLayout) return layout;
  const variants = [layout, layout.fullLayout];
  const conflicts = new Set<string>();
  const used = new Set<string>();
  for (const side of variants) {
    const sections = new Set(side.tabs?.map((item) => item.id));
    for (const id of widgetLayoutIds(side)) used.add(id);
    for (const section of side.tabs ?? []) for (const row of section.rows ?? []) used.add(row.id);
    for (const tab of side.cardTabs ?? []) {
      used.add(tab.id);
      if (sections.has(tab.id)) conflicts.add(tab.id);
    }
  }
  if (!conflicts.size) return layout;
  const remap = new Map([...conflicts].sort().map((id) => [id, uniqueWidgetId(used, 'tab-' + id)]));
  const rename = <T extends LayoutDocument | CardLayoutVariant>(side: T): T => ({
    ...side,
    startCardTab: remap.get(side.startCardTab ?? '') ?? side.startCardTab,
    cardTabs: side.cardTabs?.map((tab) => ({ ...tab, id: remap.get(tab.id) ?? tab.id })),
  });
  return { ...rename(layout), fullLayout: rename(layout.fullLayout) };
}

export function updateCardVariant(
  source: LayoutDocument,
  projection: LayoutDocument,
  selected: CardVariant,
): LayoutDocument {
  source = materializeFull(source);
  const next = variant(copy(projection), cardCapacity(selected));
  const common = {
    ...source,
    ...(projection.taskFieldScopes ? { taskFieldScopes: projection.taskFieldScopes } : {}),
  };
  let merged: LayoutDocument =
    selected === 'full'
      ? { ...common, formatVersion: 5, fullLayout: next }
      : { ...common, ...next, formatVersion: 5 };
  const before = selected === 'full' ? source.fullLayout : source;
  const peer = selected === 'full' ? 'standard' : 'full';
  const remaining = new Set(next.tabs.map((section) => section.id));
  const removed = new Set(
    before?.tabs
      ?.filter((section) => !section.independentFields && !remaining.has(section.id))
      .map((section) => section.id),
  );
  for (const section of next.tabs) {
    const original = before?.tabs?.find((item) => item.id === section.id);
    const opposite = peer === 'full' ? merged.fullLayout : merged;
    if (!opposite || section.independentFields) continue;
    const existed = opposite.tabs?.some((item) => item.id === section.id);
    const paired = ensureSection(opposite, next, section);
    if (!existed) {
      if (peer === 'full') merged = { ...merged, fullLayout: paired as CardLayoutVariant };
      else merged = paired as LayoutDocument;
    }
    const target = paired.tabs?.find((item) => item.id === section.id);
    if (!target || target.independentFields) continue;
    const previous = new Set(original && existed ? directKeys(original) : []);
    const after = new Set(directKeys(section));
    const added = [...after].filter((key) => !previous.has(key));
    if (!added.length && previous.size === after.size) continue;
    const desired = [
      ...directKeys(target).filter((key) => !previous.has(key) || after.has(key)),
      ...added,
    ];
    if (peer === 'full' && merged.fullLayout)
      merged = {
        ...merged,
        fullLayout: setSectionFields(merged.fullLayout, section.id, 8, desired, section),
      };
    else merged = setSectionFields(merged, section.id, 4, desired, section);
  }
  if (removed.size) {
    if (peer === 'full' && merged.fullLayout)
      merged = { ...merged, fullLayout: removeLinkedSections(merged.fullLayout, removed) };
    if (peer === 'standard') merged = removeLinkedSections(merged, removed);
  }
  return separateTabIds(merged);
}

/** Section IDs identify the same section across independently arranged card variants. */
export function updateCardSectionSettings(
  layout: LayoutDocument,
  id: string,
  settings: Pick<LayoutTab, 'title' | 'titleKey' | 'expandedOnOpen' | 'independentFields'>,
): LayoutDocument {
  layout = separateTabIds(materializeFull(layout));
  const update = (sections: LayoutTab[] | undefined) =>
    sections?.map((section) => (section.id === id ? { ...section, ...settings } : section));
  let result: LayoutDocument = {
    ...layout,
    tabs: update(layout.tabs),
    ...(layout.fullLayout
      ? { fullLayout: { ...layout.fullLayout, tabs: update(layout.fullLayout.tabs) ?? [] } }
      : {}),
  };
  if (settings.independentFields !== false || !result.fullLayout) return result;
  let standard = result.tabs?.find((item) => item.id === id);
  let full = result.fullLayout.tabs.find((item) => item.id === id);
  if (!standard && full) result = ensureSection(result, result.fullLayout, full);
  if (!full && standard && result.fullLayout)
    result = {
      ...result,
      fullLayout: ensureSection(result.fullLayout, variant(result, 4), standard),
    };
  standard = result.tabs?.find((item) => item.id === id);
  full = result.fullLayout?.tabs.find((item) => item.id === id);
  if (!standard || !full || !result.fullLayout) return result;
  const union = [...new Set([...directKeys(standard), ...directKeys(full)])];
  return separateTabIds({
    ...setSectionFields(result, id, 4, union, full),
    fullLayout: setSectionFields(result.fullLayout, id, 8, union, standard),
  });
}

export function appendCardRow(
  source: LayoutDocument,
  sectionId: string,
  before?: string,
): LayoutDocument {
  const ids = widgetLayoutIds(source);
  for (const section of source.tabs ?? []) for (const row of section.rows ?? []) ids.add(row.id);
  return {
    ...source,
    tabs: source.tabs?.map((section) => {
      if (section.id !== sectionId) return section;
      const rows = [...(section.rows ?? [])];
      const at = before ? rows.findIndex((row) => row.id === before) : -1;
      rows.splice(at < 0 ? rows.length : at, 0, { id: uniqueWidgetId(ids, 'row'), widgetIds: [] });
      return { ...section, rows };
    }),
  };
}

export function moveCardRow(
  source: LayoutDocument,
  sectionId: string,
  rowId: string,
  before?: string,
): LayoutDocument {
  if (rowId === before) return source;
  return {
    ...source,
    tabs: source.tabs?.map((section) => {
      if (section.id !== sectionId) return section;
      const moved = section.rows?.find((row) => row.id === rowId);
      if (!moved) return section;
      const rows = section.rows!.filter((row) => row.id !== rowId);
      const at = before ? rows.findIndex((row) => row.id === before) : -1;
      rows.splice(at < 0 ? rows.length : at, 0, moved);
      return { ...section, rows };
    }),
  };
}

/** An implicit empty legacy container is structural, not an authored section. */
export function authoredCardSection(section: LayoutTab): boolean {
  return Boolean(section.widgets.length || section.rows?.length || section.title);
}

/** Drag previews and menu moves obey the same per-section field budget as publication. */
export function uniqueCardPlacement(layout: LayoutDocument): LayoutDocument | undefined {
  const regions = [
    layout.main ? [layout.main] : [],
    layout.leftWidgets ?? [],
    ...(layout.tabs ?? []).map((section) => section.widgets),
  ];
  for (const widgets of regions) {
    const keys = widgetFields(widgets);
    if (new Set(keys).size !== keys.length) return;
  }
  return layout;
}

/** Swap complete rows, including their widgets when crossing section boundaries. */
export function swapCardRows(
  source: LayoutDocument,
  rowId: string,
  targetId: string,
): LayoutDocument | undefined {
  const origin = source.tabs?.find((section) => section.rows?.some((row) => row.id === rowId));
  const destination = source.tabs?.find((section) =>
    section.rows?.some((row) => row.id === targetId),
  );
  const row = origin?.rows?.find((item) => item.id === rowId);
  const target = destination?.rows?.find((item) => item.id === targetId);
  if (!origin || !destination || !row || !target) return;
  if (rowId === targetId) return source;
  const moved = origin.widgets.filter((widget) => row.widgetIds.includes(widget.id));
  const displaced = destination.widgets.filter((widget) => target.widgetIds.includes(widget.id));
  return uniqueCardPlacement({
    ...source,
    tabs: source.tabs?.map((section) => ({
      ...section,
      rows: section.rows?.map((item) =>
        item.id === rowId ? target : item.id === targetId ? row : item,
      ),
      widgets:
        origin.id === destination.id
          ? section.widgets
          : section.id === origin.id
            ? [
                ...section.widgets.filter((widget) => !row.widgetIds.includes(widget.id)),
                ...displaced,
              ]
            : section.id === destination.id
              ? [
                  ...section.widgets.filter((widget) => !target.widgetIds.includes(widget.id)),
                  ...moved,
                ]
              : section.widgets,
    })),
  });
}

/** Keep placement IDs and field drafts stable while previewing a direct exchange. */
export function swapCardWidgets(
  source: LayoutDocument,
  widgetId: string,
  targetId: string,
  capacity: number,
): LayoutDocument | undefined {
  type Placement = { widget: LayoutWidget; group?: string };
  function find(items: readonly LayoutWidget[], id: string, group?: string): Placement | undefined {
    for (const widget of items) {
      if (widget.id === id) return { widget, group };
      const nested = find(widget.children ?? [], id, widget.id);
      if (nested) return nested;
    }
  }
  const all = [
    ...(source.main ? [source.main] : []),
    ...(source.leftWidgets ?? []),
    ...(source.tabs ?? []).flatMap((section) => section.widgets),
  ];
  const from = find(all, widgetId);
  const to = find(all, targetId);
  if (!from || !to || widgetId === source.main?.id || targetId === source.main?.id) return;
  if (widgetId === targetId) return source;
  if (
    (from.group && to.widget.kind !== 'field') ||
    (to.group && from.widget.kind !== 'field') ||
    find(from.widget.children ?? [], targetId) ||
    find(to.widget.children ?? [], widgetId)
  )
    return;
  const at = (incoming: LayoutWidget, slot: Placement): LayoutWidget => ({
    ...incoming,
    x: slot.widget.x,
    y: slot.widget.y,
    width: slot.widget.width,
    ...(slot.group
      ? { height: slot.widget.height }
      : incoming.kind === 'field'
        ? { height: Math.max(1, incoming.height) }
        : {}),
  });
  function exchange(items: readonly LayoutWidget[]): LayoutWidget[] {
    return items.map((widget) =>
      widget.id === widgetId
        ? at(to!.widget, from!)
        : widget.id === targetId
          ? at(from!.widget, to!)
          : widget.children
            ? { ...widget, children: exchange(widget.children) }
            : widget,
    );
  }
  const next = {
    ...source,
    ...(source.main ? { main: exchange([source.main])[0] } : {}),
    ...(source.leftWidgets ? { leftWidgets: exchange(source.leftWidgets) } : {}),
    tabs: source.tabs?.map((section) => ({
      ...section,
      widgets: exchange(section.widgets),
      rows: section.rows?.map((row) => ({
        ...row,
        widgetIds: row.widgetIds.map((id) =>
          id === widgetId ? targetId : id === targetId ? widgetId : id,
        ),
      })),
    })),
  };
  for (const section of next.tabs ?? []) {
    for (const row of section.rows ?? []) {
      const widgets = row.widgetIds.map((id) =>
        section.widgets.find((widget) => widget.id === id)!,
      );
      for (const widget of widgets) {
        if (widget.id !== widgetId && widget.id !== targetId) continue;
        const available =
          capacity -
          widgets
            .filter((item) => item !== widget)
            .reduce((sum, item) => sum + cardWidgetUnits(item), 0);
        if (available < cardWidgetMinimum(widget)) return;
        widget.widthUnits = Math.min(available, cardWidgetUnits(widget));
      }
    }
  }
  return uniqueCardPlacement(next);
}

export function resizeCardWidget(
  source: LayoutDocument,
  id: string,
  units: number,
  capacity: number,
): LayoutDocument {
  return {
    ...source,
    tabs: source.tabs?.map((section) => {
      const row = section.rows?.find((item) => item.widgetIds.includes(id));
      const widget = section.widgets.find((item) => item.id === id);
      if (!row || !widget) return section;
      const others = section.widgets.filter(
        (item) => item.id !== id && row.widgetIds.includes(item.id),
      );
      const available = capacity - others.reduce((sum, item) => sum + cardWidgetUnits(item), 0);
      const widthUnits = Math.max(
        cardWidgetMinimum(widget),
        Math.min(available, Math.round(units)),
      );
      return {
        ...section,
        widgets: section.widgets.map((item) => (item.id === id ? { ...item, widthUnits } : item)),
      };
    }),
  };
}

export function placeCardWidget(
  source: LayoutDocument,
  widgetId: string,
  sectionId: string,
  rowId: string,
  capacity: number,
  before?: string,
): LayoutDocument | undefined {
  function find(items: readonly LayoutWidget[]): LayoutWidget | undefined {
    for (const item of items) {
      if (item.id === widgetId) return item;
      const child = find(item.children ?? []);
      if (child) return child;
    }
  }
  function remove(items: readonly LayoutWidget[]): LayoutWidget[] {
    return items
      .filter((item) => item.id !== widgetId)
      .map((item) => (item.children ? { ...item, children: remove(item.children) } : item));
  }
  const destination = source.tabs?.find((section) => section.id === sectionId);
  const target = destination?.rows?.find((row) => row.id === rowId);
  const widget = find([
    ...(source.main?.children ?? []),
    ...(source.leftWidgets ?? []),
    ...(source.tabs ?? []).flatMap((section) => section.widgets),
  ]);
  if (!destination || !target || !widget) return;
  const remaining = target.widgetIds.filter((id) => id !== widgetId);
  const available =
    capacity -
    destination.widgets
      .filter((item) => remaining.includes(item.id))
      .reduce((sum, item) => sum + cardWidgetUnits(item), 0);
  if (remaining.length >= 4 || available < cardWidgetMinimum(widget)) return;
  const at = before ? remaining.indexOf(before) : -1;
  remaining.splice(at < 0 ? remaining.length : at, 0, widgetId);
  const placed = {
    ...widget,
    widthUnits: Math.min(available, cardWidgetUnits(widget)),
    ...(widget.kind === 'field' ? { height: Math.max(1, widget.height) } : {}),
  };
  return uniqueCardPlacement({
    ...source,
    ...(source.main
      ? { main: { ...source.main, children: remove(source.main.children ?? []) } }
      : {}),
    ...(source.leftWidgets ? { leftWidgets: remove(source.leftWidgets) } : {}),
    tabs: source.tabs?.map((section) => ({
      ...section,
      widgets: [...remove(section.widgets), ...(section.id === sectionId ? [placed] : [])],
      rows: section.rows?.map((row) => ({
        ...row,
        widgetIds:
          row.id === rowId && section.id === sectionId
            ? remaining
            : row.widgetIds.filter((id) => id !== widgetId),
      })),
    })),
  });
}
