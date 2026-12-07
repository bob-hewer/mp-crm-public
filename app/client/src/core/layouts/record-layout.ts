import type { FieldDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { uniqueWidgetId, widgetLayoutIds, widgetFields } from './widget-contracts';
import {
  type LayoutDocument,
  type LayoutKind,
  type LayoutBlock,
  normalizeLayout,
  layoutFields,
  isCardLayout,
} from './contracts';

export const auditKeys = ['$createdAt', '$createdBy', '$updatedAt', '$updatedBy'] as const;
export function auditProperty(
  key: string,
): 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy' | undefined {
  switch (key.startsWith('$') ? key.slice(1) : key) {
    case 'createdAt':
      return 'createdAt';
    case 'createdBy':
      return 'createdBy';
    case 'updatedAt':
      return 'updatedAt';
    case 'updatedBy':
      return 'updatedBy';
    default:
      return undefined;
  }
}
export function recordFieldValue(
  field: FieldDescriptor,
  record?: RecordEnvelope,
  draftRecordId?: string,
): unknown {
  if (field.storage === 'envelope' && field.key === 'recordId')
    return (record ? record.recordId : draftRecordId) ?? null;
  const property =
    field.storage === 'envelope' || field.key.startsWith('$')
      ? auditProperty(field.key)
      : undefined;
  return property ? (record?.[property] ?? null) : record?.values[field.key];
}
/** Read context only; mutation serializers continue to use the physical draft values. */
export function recordFieldValues(
  fields: readonly FieldDescriptor[],
  record?: RecordEnvelope,
  values: RecordValues = record?.values ?? {},
  draftRecordId?: string,
): RecordValues {
  return {
    ...values,
    ...Object.fromEntries(
      fields
        .filter((field) => field.storage === 'envelope' && field.api.read)
        .map((field) => [field.key, recordFieldValue(field, record, draftRecordId)]),
    ),
  };
}
export function layoutDescriptors(fields: readonly FieldDescriptor[]): FieldDescriptor[] {
  return [
    ...fields,
    ...fields.flatMap((field) =>
      field.storage === 'envelope' &&
      field.api.read &&
      auditProperty(field.key) === field.key &&
      !fields.some((candidate) => candidate.key === `$${field.key}`)
        ? [{ ...field, key: `$${field.key}` }]
        : [],
    ),
  ];
}
/** Pipeline entry time is runtime-required but only placed by an explicit layout. */
export function defaultLayoutFields(fields: readonly FieldDescriptor[]): FieldDescriptor[] {
  return fields.filter((field) => field.config.pipelineRole !== 'enteredAt');
}
export function reconcileLayout(
  layout: LayoutDocument,
  required: readonly string[],
): LayoutDocument {
  const result = normalizeLayout(layout);
  if (result.formatVersion === 4 || result.formatVersion === 5) {
    const used = new Set([
      ...widgetFields([...(result.main ? [result.main] : []), ...(result.leftWidgets ?? [])]),
      ...(result.left ?? []),
      ...(result.tabs ?? []).flatMap((tab) => widgetFields(tab.widgets)),
    ]);
    const missing = required.filter((key) => !used.has(key));
    if (result.main) {
      const ids = widgetLayoutIds(result);
      const children = result.main.children ?? [];
      let y = Math.max(0, ...children.map((child) => child.y + child.height));
      result.main = {
        ...result.main,
        children: [
          ...children,
          ...missing.map((field) => ({
            id: uniqueWidgetId(ids, `required-${field}`),
            kind: 'field' as const,
            field,
            x: 0,
            y: y++,
            width: 12,
            height: 1,
          })),
        ],
      };
    } else result.left = [...(result.left ?? []), ...missing];
    if (result.fullLayout) {
      const full = result.fullLayout;
      const fullUsed = new Set(
        widgetFields([
          full.main,
          ...(full.leftWidgets ?? []),
          ...full.tabs.flatMap((tab) => tab.widgets),
        ]),
      );
      const fullIds = widgetLayoutIds(full);
      const children = full.main.children ?? [];
      let y = Math.max(0, ...children.map((child) => child.y + child.height));
      result.fullLayout = {
        ...full,
        main: {
          ...full.main,
          children: [
            ...children,
            ...required
              .filter((key) => !fullUsed.has(key))
              .map((field) => ({
                id: uniqueWidgetId(fullIds, `required-${field}`),
                kind: 'field' as const,
                field,
                x: 0,
                y: y++,
                width: 12,
                height: 1,
              })),
          ],
        },
      };
    }
    return normalizeLayout(result);
  }
  if (result.kind.startsWith('mobile_')) {
    const used = new Set(result.fields);
    result.fields = [...(result.fields ?? []), ...required.filter((key) => !used.has(key))];
    return result;
  }
  if (!isCardLayout(result.kind)) return result;
  const used = new Set(layoutFields(result));
  result.sidebar = [...(result.sidebar ?? []), ...required.filter((key) => !used.has(key))];
  return result;
}
export function defaultCardLayout(
  entity: string,
  kind: LayoutKind,
  fields: readonly FieldDescriptor[],
  owner?: string,
): LayoutDocument {
  const sidebar = owner && fields.some((field) => field.key === owner) ? [owner] : [];
  return normalizeLayout({
    formatVersion: 2,
    entity,
    kind,
    sidebar,
    blocks: [
      {
        key: 'main',
        titleKey: 'details',
        rows: [
          {
            key: 'mainRow',
            columns: [
              {
                key: 'mainColumn',
                fields: fields
                  .filter(
                    (field) =>
                      !sidebar.includes(field.key) &&
                      field.storage !== 'envelope' &&
                      !field.key.startsWith('$'),
                  )
                  .map((field) => field.key),
              },
            ],
          },
        ],
      },
      {
        key: 'audit',
        titleKey: 'taskRecordInfo',
        rows: [{ key: 'auditRow', columns: [{ key: 'auditColumn', fields: [...auditKeys] }] }],
      },
    ],
  });
}

/** Document fields occupy their own main-panel block, including in saved grids. */
export function documentFieldLayout(
  layout: LayoutDocument,
  documentFields: readonly string[],
): LayoutDocument {
  if (layout.formatVersion === 4 || layout.formatVersion === 5) return layout;
  if (!isCardLayout(layout.kind) || !documentFields.length) return layout;
  const documents = new Set(documentFields);
  const blocks: LayoutBlock[] = [];
  function documentBlock(field: string): LayoutBlock {
    return {
      key: `document-${field}`,
      rows: [
        {
          key: `document-row-${field}`,
          columns: [{ key: `document-column-${field}`, fields: [field] }],
        },
      ],
    };
  }
  const source: LayoutBlock[] = layout.blocks ?? [
    {
      key: 'flat',
      rows: (layout.fields ?? []).map((field) => ({
        key: field,
        columns: [{ key: field, fields: [field] }],
      })),
    },
  ];
  for (const block of source) {
    const inBlock = block.rows.flatMap((row) =>
      row.columns.flatMap((column) => column.fields.filter((field) => documents.has(field))),
    );
    const rows = block.rows
      .map((row) => ({
        ...row,
        columns: row.columns
          .map((column) => ({
            ...column,
            fields: column.fields.filter((field) => !documents.has(field)),
          }))
          .filter((column) => column.fields.length),
      }))
      .filter((row) => row.columns.length);
    if (rows.length) blocks.push({ ...block, rows });
    for (const [index, field] of inBlock.entries()) {
      const document = documentBlock(field);
      if (!rows.length && index === 0) {
        if (block.title !== undefined) document.title = block.title;
        if (block.titleKey !== undefined) document.titleKey = block.titleKey;
      }
      blocks.push(document);
    }
  }
  for (const field of layout.sidebar ?? [])
    if (documents.has(field)) blocks.push(documentBlock(field));
  return {
    ...layout,
    blocks,
    sidebar: layout.sidebar?.filter((field) => !documents.has(field)),
  };
}
