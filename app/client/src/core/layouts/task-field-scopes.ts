import { type LayoutDocument } from './contracts';
import { projectCardRows } from './card-layout';
import { findWidget } from './widget-authoring';
import {
  uniqueWidgetId,
  widgetLayoutIds,
  widgetFields,
  type LayoutWidget,
} from './widget-contracts';

export const taskFixedFields = new Set([
  'tags',
  'description',
  'descriptionMarkdown',
  'rollUpDueDate',
]);

export function taskScopeMatches(scope: string, list?: string, board?: string): boolean {
  return scope === 'all' || scope === list || (!!board && scope === `board:${board}`);
}

export function taskCreationList(lists: unknown, crm?: string): string | undefined {
  if (crm) return `crm:${crm}`;
  if (!Array.isArray(lists) || lists.length === 0) return 'inbox';
  return lists.length === 1 && typeof lists[0] === 'string' ? `list:${lists[0]}` : undefined;
}

/** Legacy list templates select placements. Explicit field scopes apply across templates. */
export function taskScopedLayout(
  layout: LayoutDocument,
  list?: string,
  board?: string,
): LayoutDocument {
  const scopes = layout.taskFieldScopes;
  if (!layout.main) return layout;
  const visible = (key: string) =>
    key !== 'rollUpDueDate' && (!scopes?.[key] || taskScopeMatches(scopes[key], list, board));
  const filter = (items: LayoutWidget[]): LayoutWidget[] =>
    items
      .filter((item) => !item.field || visible(item.field))
      .map((item) => (item.children ? { ...item, children: filter(item.children) } : item));
  const children = filter(layout.main.children ?? []);
  const extra = filter(layout.leftWidgets ?? []);
  return {
    ...layout,
    main: { ...layout.main, children },
    leftWidgets: extra,
    tabs: layout.tabs?.map((tab) => projectCardRows({ ...tab, widgets: filter(tab.widgets) })),
    ...(layout.fullLayout
      ? {
          fullLayout: {
            ...layout.fullLayout,
            main: {
              ...layout.fullLayout.main,
              children: filter(layout.fullLayout.main.children ?? []),
            },
            leftWidgets: filter(layout.fullLayout.leftWidgets ?? []),
            tabs: layout.fullLayout.tabs.map((tab) =>
              projectCardRows({ ...tab, widgets: filter(tab.widgets) }),
            ),
          },
        }
      : {}),
  };
}

function appendPlacements(
  items: LayoutWidget[],
  extra: LayoutWidget[],
  layout: LayoutDocument,
): LayoutWidget[] {
  const result = [...items];
  const ids = widgetLayoutIds({
    ...layout,
    main: layout.main && { ...layout.main, children: items },
  });
  const keys = new Set([
    ...items.map((item) => item.field),
    ...(layout.formatVersion === 5
      ? []
      : widgetFields([
          ...(layout.leftWidgets ?? []),
          ...(layout.tabs ?? []).flatMap((tab) => tab.widgets),
        ])),
  ]);
  let nextY = Math.max(0, ...items.map((item) => item.y + item.height));
  for (const item of extra) {
    if (!item.field || keys.has(item.field)) continue;
    keys.add(item.field);
    result.push({ ...item, id: uniqueWidgetId(ids, item.id), y: nextY });
    nextY += item.height;
  }
  return result;
}

/** An explicit scope never creates a placement. Inherit only fields actually placed by an author. */
export function taskTemplateChildren(layout: LayoutDocument, template?: string): LayoutWidget[] {
  const main = layout.main?.children ?? [];
  const current = layout.taskListTemplates?.[template ?? ''] ?? main;
  const scopes = layout.taskFieldScopes;
  if (!scopes) return current;
  const inherited = [...main, ...Object.values(layout.taskListTemplates ?? {}).flat()].filter(
    (item) => item.field && scopes[item.field],
  );
  return appendPlacements(current, inherited, layout);
}

export function saveTaskTemplateLayout(
  base: LayoutDocument,
  edited: LayoutDocument,
  template: string,
  board: string | undefined,
  readable: Set<string>,
): LayoutDocument {
  const current = edited.main?.children ?? [];
  const fields = new Set(current.map((item) => item.field));
  const scopes = { ...base.taskFieldScopes, ...edited.taskFieldScopes };
  const unavailable = (key: string) =>
    !readable.has(key) || Boolean(scopes[key] && !taskScopeMatches(scopes[key]!, template, board));
  const previous = taskTemplateChildren(base, template);
  const removed = new Set(
    previous
      .filter(
        (item) =>
          item.field && scopes[item.field] && !fields.has(item.field) && !unavailable(item.field),
      )
      .map((item) => item.field),
  );
  const preserved = preserveUnavailablePlacements(
    { ...base, main: base.main && { ...base.main, children: previous } },
    edited,
    unavailable,
  );
  const globalWidgets = [
    ...(preserved.leftWidgets ?? []),
    ...(preserved.tabs ?? []).flatMap((tab) => tab.widgets),
  ];
  const globalFields = new Set(base.formatVersion === 5 ? [] : widgetFields(globalWidgets, true));
  const globalIds = widgetLayoutIds({ leftWidgets: globalWidgets });
  const keep = (items: LayoutWidget[]): LayoutWidget[] =>
    items.filter(
      (item) =>
        !globalIds.has(item.id) &&
        (!item.field || (!removed.has(item.field) && !globalFields.has(item.field))),
    );
  const templates = Object.fromEntries(
    Object.entries(base.taskListTemplates ?? {}).map(([key, items]) => [key, keep(items)]),
  );
  templates[template] = keep(preserved.main?.children ?? []);
  const canonical = appendPlacements(
    keep(base.main?.children ?? []),
    current.filter((item) => item.field && scopes[item.field]),
    preserved,
  );
  return {
    ...base,
    ...preserved,
    main: base.main && { ...base.main, labelWidth: edited.main?.labelWidth, children: canonical },
    taskFieldScopes: scopes,
    taskListTemplates: templates,
  };
}

/** A scoped editor can change global structure without deleting unseen placements. */
function preserveUnavailablePlacements(
  before: LayoutDocument,
  edited: LayoutDocument,
  unavailable: (key: string) => boolean,
): LayoutDocument {
  const editedIds = widgetLayoutIds(edited);
  function preserve(previous: LayoutWidget[], current: LayoutWidget[]): LayoutWidget[] {
    const result = current.map((item) =>
      item.children
        ? {
            ...item,
            children: preserve(findWidget(before, item.id)?.children ?? [], item.children),
          }
        : item,
    );
    let nextY = Math.max(0, ...result.map((item) => item.y + item.height));
    for (const item of previous) {
      // A moved group owns its hidden children at the new location, too.
      if (editedIds.has(item.id)) continue;
      const children = item.children && preserve(item.children, []);
      if (!(item.field && unavailable(item.field)) && !children?.length) continue;
      result.push({ ...item, ...(children ? { children } : {}), y: nextY });
      nextY += item.height;
    }
    return result;
  }
  return {
    ...edited,
    main: edited.main && {
      ...edited.main,
      children: preserve(before.main?.children ?? [], edited.main.children ?? []),
    },
    leftWidgets: preserve(before.leftWidgets ?? [], edited.leftWidgets ?? []),
    tabs: [
      ...(edited.tabs ?? []).map((tab) => ({
        ...tab,
        widgets: preserve(
          before.tabs?.find((previous) => previous.id === tab.id)?.widgets ?? [],
          tab.widgets,
        ),
      })),
      ...(before.tabs ?? []).flatMap((tab) => {
        if (edited.tabs?.some((current) => current.id === tab.id)) return [];
        const widgets = preserve(tab.widgets, []);
        return widgets.length ? [{ ...tab, widgets }] : [];
      }),
    ],
  };
}
