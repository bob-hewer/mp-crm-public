import { taskTemplateChildren } from '@core/layouts/task-field-scopes';
import type { LayoutDocument } from '@core/layouts/contracts';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import type { KanbanColumn } from '@core/presentation/contracts';
import { sourceFieldDescriptor } from './source-field-descriptor';
import { entityUiSchema, type ObjectDescriptor } from '@core/metadata/contracts';
import type { LayoutWidget, MiniTableColumns } from '@core/layouts/widget-contracts';
import { hasOnlyTableColoring, tableGeometry } from './layout-editing';
import { sameConfiguration } from './configuration-snapshot';
import type { ConfigurationDraftState } from './configuration-draft-state';
import { layoutDescriptors } from '@core/layouts/record-layout';
import { projectCardRows, selectCardVariant, type CardVariant } from '@core/layouts/card-layout';
import { setMiniTableColumns } from './related-layout';

/** Overlay pending presentation edits on the actor's published descriptor and layout. */
export class LayoutDraftPreview {
  constructor(private readonly state: ConfigurationDraftState) {}

  table(source: LayoutDocument, keys: string[], size?: { key: string; width: number }) {
    const session = this.state.session.value;
    if (!session || !this.state.layoutEditing.value || this.state.busy.value) return;
    const layouts = session.snapshot.layouts;
    const original = layouts.find((item) => item.entity === source.entity && item.kind === 'list');
    const geometry =
      original && hasOnlyTableColoring(original)
        ? { ...source, tableColoring: original.tableColoring }
        : (original ?? source);
    const edited = tableGeometry(geometry, keys, size);
    this.state.change({
      ...session.snapshot,
      layouts: [...layouts.filter((item) => item !== original), edited],
    });
  }

  miniTable(
    metadata: ObjectDescriptor,
    widget: LayoutWidget,
    variant: CardVariant,
    value: MiniTableColumns,
  ) {
    const session = this.state.session.value;
    if (!session || !this.state.layoutEditing.value || this.state.busy.value) return;
    const next = setMiniTableColumns(session.snapshot, metadata, widget, variant, value);
    if (next) this.state.change(next.bundle);
  }

  kanban(
    source: KanbanColumn[],
    metadata: ObjectDescriptor,
  ): (KanbanColumn & { draftOnly?: boolean })[] {
    const session = this.state.session.value;
    const spec = metadata.ui.recordViews.kanban;
    if (!this.state.layoutEditing.value || !session?.dirty || !spec.enabled || !spec.columnOptions)
      return source;
    const current = session.snapshot.entities.find((item) => item.key === metadata.key);
    const original = session.published.entities.find((item) => item.key === metadata.key);
    if (sameConfiguration(current?.ui?.recordViews?.kanban, original?.ui?.recordViews?.kanban))
      return source;
    const field = current?.fields[spec.statusField];
    const prior = original?.fields[spec.statusField];
    const publicField = metadata.fields.find(
      (item) => item.key === spec.statusField && item.api.read,
    );
    if (!field || !prior || !publicField) return source;
    const known = new Set(enumOptions(publicField.config).map((item) => item.key));
    const existing = new Set(
      enumOptions(
        sourceFieldDescriptor(spec.statusField, prior, session.published.catalogs).config,
      ).map((item) => item.key),
    );
    const options = enumOptions(
      sourceFieldDescriptor(spec.statusField, field, session.snapshot.catalogs).config,
    );
    const byKey = new Map(source.map((col) => [col.optionKey, col]));
    const ordered: (KanbanColumn & { draftOnly?: boolean })[] = [];
    for (const key of spec.columnOptions) {
      const column = byKey.get(key);
      if (column) ordered.push(column);
      else {
        const option = options.find((item) => item.key === key);
        if (option && (known.has(key) || !existing.has(key)))
          ordered.push({
            kind: 'option',
            optionKey: key,
            label: option.label,
            color: option.color,
            count: 0,
            canCreate: false,
            canDrop: false,
            draftOnly: true,
          });
      }
    }
    return [...ordered, ...source.filter((col) => col.kind !== 'option')];
  }

  metadata(source: ObjectDescriptor): ObjectDescriptor {
    const session = this.state.session.value;
    if (!this.state.layoutEditing.value || !session?.dirty) return source;
    const entity = session.snapshot.entities.find((item) => item.key === source.key);
    const draft = entity?.ui?.recordViews;
    const baseline = session.published.entities.find((item) => item.key === source.key)?.ui
      ?.recordViews;
    const added = this.state.layoutFields.flatMap(([objectKey, key]) => {
      const definition = objectKey === source.key && entity?.fields[key];
      if (!definition || source.fields.some((field) => field.key === key)) return [];
      const field = sourceFieldDescriptor(key, definition, session.snapshot.catalogs);
      return [
        {
          ...field,
          required: false,
          writable: false,
          uiEditable: false,
          api: { read: true, write: false },
        },
      ];
    });
    let result = added.length ? { ...source, fields: [...source.fields, ...added] } : source;
    // Preset references and their target catalog must come from one draft snapshot.
    // Keep the published Query untouched so cancellation restores its exact source.
    if (source.detailLayout) {
      const detailLayout = this.layout(source.detailLayout, result);
      if (detailLayout !== source.detailLayout) result = { ...result, detailLayout };
    }
    if (!draft || sameConfiguration(draft, baseline)) return result;
    const views = { ...source.ui.recordViews };
    for (const view of ['kanban', 'calendar', 'table'] as const) {
      if (!sameConfiguration(draft[view], baseline?.[view])) {
        const next = draft[view];
        if (next && typeof next === 'object')
          Object.assign(views, { [view]: { ...source.ui.recordViews[view], ...next } });
      }
    }
    const parsed = entityUiSchema.safeParse({ ...source.ui, recordViews: views });
    return parsed.success ? { ...result, ui: parsed.data } : result;
  }

  layout(source: LayoutDocument, metadata: ObjectDescriptor, template?: string): LayoutDocument {
    const session = this.state.session.value;
    if (!this.state.layoutEditing.value || !session || (!session.dirty && !template)) return source;
    const matches = (item: LayoutDocument) =>
      item.entity === source.entity && item.kind === source.kind;
    const draft = session.snapshot.layouts.find(matches);
    if (
      !draft ||
      hasOnlyTableColoring(draft) ||
      (!template && sameConfiguration(draft, session.published.layouts.find(matches)))
    )
      return source;
    const readable = new Set(
      layoutDescriptors(metadata.fields)
        .filter((field) => field.api.read)
        .map((field) => field.key),
    );
    for (const [entity, key] of this.state.layoutFields)
      if (entity === source.entity) readable.add(key);
    const visible = (key: string) => readable.has(key);
    const widgets = (items: LayoutWidget[]): LayoutWidget[] =>
      items
        .filter((item) => !item.field || visible(item.field))
        .map((item) => (item.children ? { ...item, children: widgets(item.children) } : item));
    const {
      taskListTemplates: _templates,
      legacyLayouts: _legacy,
      tableColoring: _coloring,
      ...result
    } = draft;
    const miniTable = <T extends MiniTableColumns>(item: T): T => ({
      ...item,
      columns: item.columns.filter(visible),
      ...(item.widths
        ? {
            widths: Object.fromEntries(Object.entries(item.widths).filter(([key]) => visible(key))),
          }
        : {}),
    });
    if (result.miniTableDefaults)
      result.miniTableDefaults = Object.fromEntries(
        Object.entries(result.miniTableDefaults).map(([key, item]) => [key, miniTable(item)]),
      );
    if (result.miniTablePresets)
      result.miniTablePresets = Object.fromEntries(
        Object.entries(result.miniTablePresets).map(([key, item]) => [key, miniTable(item)]),
      );
    if (result.taskFieldScopes)
      result.taskFieldScopes = Object.fromEntries(
        Object.entries(result.taskFieldScopes).filter(([key]) => visible(key)),
      );
    if (result.main)
      result.main = {
        ...result.main,
        children: widgets(taskTemplateChildren(draft, template)),
      };
    if (result.leftWidgets) result.leftWidgets = widgets(result.leftWidgets);
    if (result.tabs)
      result.tabs = result.tabs.map((tab) =>
        projectCardRows({ ...tab, widgets: widgets(tab.widgets) }),
      );
    if (draft.fullLayout) {
      const { taskListTemplates: _fullTemplates, ...full } = draft.fullLayout;
      result.fullLayout = {
        ...full,
        main: {
          ...full.main,
          children: widgets(taskTemplateChildren(selectCardVariant(draft, 'full'), template)),
        },
        leftWidgets: widgets(full.leftWidgets ?? []),
        tabs: full.tabs.map((tab) => projectCardRows({ ...tab, widgets: widgets(tab.widgets) })),
      };
    }
    if (result.fields) result.fields = result.fields.filter(visible);
    if (result.left) result.left = result.left.filter(visible);
    if (result.sidebar) result.sidebar = result.sidebar.filter(visible);
    if (result.blocks)
      result.blocks = result.blocks.map((block) => ({
        ...block,
        rows: block.rows.map((row) => ({
          ...row,
          columns: row.columns.map((column) => ({
            ...column,
            fields: column.fields.filter(visible),
          })),
        })),
      }));
    return result;
  }
}
