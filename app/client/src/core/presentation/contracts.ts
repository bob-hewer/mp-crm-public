import { z } from 'zod';
import { liveColorRuleSchema } from '@core/filters/live-condition';
import { aggregateOperationSchema } from './aggregate';
import { recordSchema } from '@core/records/contracts';
export const columnSchema = z.object({
  kind: z.enum(['option', 'unassigned', 'obsolete']),
  optionKey: z.string().nullable(),
  label: z.string(),
  labelKey: z.string().optional(),
  color: z.string().nullable().optional(),
  count: z.number().int(),
  canCreate: z.boolean(),
  canDrop: z.boolean(),
  aggregate: z
    .object({
      operation: aggregateOperationSchema,
      field: z.string(),
      value: z.union([z.string(), z.number()]).nullable(),
    })
    .optional(),
});
export const columnsSchema = z.object({
  objectKey: z.string(),
  statusField: z.string(),
  boardRevision: z.number().int().positive(),
  columns: z.array(columnSchema),
  policyRevision: z.number().int(),
  modelRevision: z.string().optional(),
  payloadRevision: z.string().optional(),
  selectionDependencies: z.array(z.string()).nullable().optional(),
});
export const cardsSchema = z.object({
  items: z.array(recordSchema),
  hasMore: z.boolean(),
  offset: z.number().int(),
  policyRevision: z.number().int(),
  modelRevision: z.string().optional(),
  payloadRevision: z.string().optional(),
  selectionDependencies: z.array(z.string()).nullable().optional(),
  boardRevision: z.number().int().positive(),
});
export const boardSchema = columnsSchema.extend({
  pages: z.array(cardsSchema.extend({ optionKey: z.string().nullable() })),
});
export const movedSchema = z.object({
  id: z.string().uuid(),
  version: z.number().int(),
  boardRevision: z.number().int().positive(),
  changed: z.boolean(),
});
export const calendarEventSchema = z.object({
  recordId: z.string().uuid(),
  recordVersion: z.number().int(),
  title: z.string(),
  start: z.string(),
  endExclusive: z.string().optional(),
  allDay: z.boolean(),
  color: z.string().optional(),
  values: z.record(z.string(), z.unknown()).optional(),
  presentationRules: z.array(liveColorRuleSchema).max(16).optional(),
});
export const calendarFeedSchema = z.object({
  events: z.array(calendarEventSchema),
  timeZone: z.string(),
  defaultView: z.string(),
  policyRevision: z.number().int(),
  modelRevision: z.string().optional(),
  payloadRevision: z.string().optional(),
});
export type KanbanColumn = z.infer<typeof columnSchema>;
export type CalendarEvent = z.infer<typeof calendarEventSchema>;
export type Placement =
  | {
      kind: 'start' | 'end';
    }
  | {
      kind: 'before' | 'after';
      recordId: string;
    };
export interface CalendarRange {
  start: string;
  endExclusive: string;
  timeZone: string;
}
