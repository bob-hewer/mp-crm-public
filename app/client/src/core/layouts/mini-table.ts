import type { LayoutDocument } from './contracts';
import type { LayoutWidget, MiniTableColumns } from './widget-contracts';
import type { CardVariant } from './card-layout';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { recordTableColumns, recordTableWidths } from '@core/records/record-schedule';

/** Resolve against the target object's one published layout owner. */
export function miniTableColumns(
  metadata: ObjectDescriptor,
  widget: LayoutWidget,
  variant: CardVariant,
  layout: LayoutDocument | undefined = metadata.detailLayout,
): MiniTableColumns {
  const preset = widget.miniTable?.presets?.[metadata.key];
  const definition = preset
    ? layout?.miniTablePresets?.[preset]
    : layout?.miniTableDefaults?.[variant];
  if (preset && !definition) return { columns: [], widths: {} };
  const readable = new Set(
    metadata.fields
      .filter((field) => field.api.read && field.type !== 'rich_text')
      .map((field) => field.key),
  );
  // The persisted layout has already been projected for this reader. The table
  // resolves these paths against its current readable relation catalogue.
  const paths = new Set(definition?.columns.filter((key) => key.includes('.')));
  const defaults = recordTableColumns(
    metadata,
    metadata.fields.filter((field) => readable.has(field.key)).map((field) => field.key),
  ).slice(0, variant === 'full' ? 6 : 3);
  return {
    columns: recordTableColumns(metadata, definition?.columns ?? defaults, paths).filter(
      (key) => readable.has(key) || paths.has(key),
    ),
    widths: Object.fromEntries(
      Object.entries(recordTableWidths(metadata, definition?.widths ?? {})).filter(
        ([key]) => readable.has(key) || paths.has(key),
      ),
    ),
  };
}
