import { translateUi } from '@core/i18n/ui-text';
import { z } from 'zod';

export const recordOpeningContexts = [
  'table',
  'kanban',
  'calendar',
  'relation',
  'relatedView',
  'taskList',
  'search',
  'notification',
  'direct',
] as const;
export const recordOpeningModes = [
  'standard_drawer',
  'full_drawer',
  'standard_modal',
  'full_modal',
] as const;
export const recordOpeningModeSchema = z.enum(recordOpeningModes);
export const recordOpeningSchema = z.partialRecord(
  z.enum(recordOpeningContexts),
  z
    .object({
      view: recordOpeningModeSchema.optional(),
      create: recordOpeningModeSchema.optional(),
    })
    .strict(),
);
export type RecordOpeningContext = (typeof recordOpeningContexts)[number];
export type RecordOpeningMode = (typeof recordOpeningModes)[number];
export type RecordOpeningPolicy = z.infer<typeof recordOpeningSchema>;
export const recordOpeningLabels: Record<RecordOpeningMode, string> = {
  get standard_drawer() {
    return translateUi('recordsStandardSidePanel');
  },
  get full_drawer() {
    return translateUi('recordsFullSidePanel');
  },
  get standard_modal() {
    return translateUi('recordsStandardModal');
  },
  get full_modal() {
    return translateUi('recordsFullModal');
  },
};

/** Defaults are presentation policy, not a second stored layout. */
export function recordOpeningMode(
  policy: RecordOpeningPolicy | undefined,
  context: RecordOpeningContext,
  operation: 'view' | 'create' = 'view',
): RecordOpeningMode {
  const configured = policy?.[context];
  return (
    configured?.[operation] ??
    configured?.view ??
    (['calendar', 'relation', 'relatedView'].includes(context)
      ? 'standard_modal'
      : 'standard_drawer')
  );
}
export function recordOpeningParts(mode: RecordOpeningMode) {
  return { full: mode.startsWith('full'), modal: mode.endsWith('modal') };
}
export function recordOpeningValue(full: boolean, modal: boolean): RecordOpeningMode {
  return `${full ? 'full' : 'standard'}_${modal ? 'modal' : 'drawer'}`;
}
