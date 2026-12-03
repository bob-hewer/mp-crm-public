import { z } from 'zod';
export const relatedTablePreferencesSchema = z
  .object({
    columns: z.array(z.string().max(127)).max(200).optional(),
    columnOrder: z.array(z.string().max(127)).max(200).optional(),
    widths: z.record(z.string().max(127), z.number().int().min(80).max(1600)).optional(),
  })
  .strict();

export type RelatedTablePreferences = z.infer<typeof relatedTablePreferencesSchema>;

export const recordPreferencesSchema = z.object({
  relatedTables: z
    .record(
      z.string().regex(/^[a-z][A-Za-z0-9-]{0,62}:[A-Z][A-Za-z0-9]{0,62}$/),
      relatedTablePreferencesSchema,
    )
    .refine((value) => Object.keys(value).length <= 200)
    .optional(),
  hideTaskStageHint: z.boolean().optional(),
  favoriteOverdue: z.boolean().optional(),
  metricPresets: z
    .partialRecord(
      z.enum(['overdue', 'blocked', 'waiting', 'arrived', 'completed']),
      z.uuid().nullable(),
    )
    .optional(),
  view: z.enum(['table', 'kanban', 'calendar']).optional(),
  kanbanFields: z.array(z.string().max(127)).max(200).optional(),
  cardRelatedFields: z.array(z.string().max(127)).max(200).optional(),
  columns: z.array(z.string().max(127)).max(200).optional(),
  columnOrder: z.array(z.string().max(127)).max(200).optional(),
  widths: z.record(z.string().max(127), z.number().int().min(80).max(1600)).optional(),
  rowHeight: z.enum(['small', 'medium', 'large']).optional(),
  sort: z.object({ field: z.string().max(63), direction: z.enum(['asc', 'desc']) }).optional(),
  hiddenKanbanColumns: z.array(z.string().max(120)).max(1000).optional(),
  allDayHeight: z.number().int().min(24).max(600).optional(),
  paneWidth: z.number().int().min(240).max(1600).optional(),
});
export type RecordPreferences = z.infer<typeof recordPreferencesSchema>;
