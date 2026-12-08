import type { ExpressionSource } from '@core/formulas/expression-source';
import { z } from 'zod';
import { liveColorRuleSchema } from '@core/filters/live-condition';
import type { DynamicValue } from '@core/filters/dynamic-value';
import { imageSchema } from '@core/fields/image';

const baseRecordSchema = z.object({
  referenceLabel: z.string().nullable().optional(),
  administrativePermissions: z.array(z.string()).optional(),
  referenceReadable: z.boolean().optional(),
  objectKey: z.string(),
  id: z.string().uuid(),
  recordId: z.string().uuid().optional(),
  version: z.number().int().positive(),
  createdBy: z.string().uuid().nullable().optional(),
  updatedBy: z.string().uuid().nullable().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  deletedAt: z.string().nullable(),
  values: z.record(z.string(), z.unknown()),
  pendingCalculations: z.array(z.string()).optional(),
  expressionNumbers: z.record(z.string(), z.string().regex(/^\d+$/).nullable()).optional(),
  presentationRules: z.array(liveColorRuleSchema).max(16).optional(),
  presentationColor: z
    .string()
    .regex(/^#[a-f0-9]{6}$/i)
    .optional(),
});
export const relationHydrationFieldsSchema = z
  .array(z.string().regex(/^[a-z][A-Za-z0-9]{0,62}$/))
  .max(50)
  .refine((fields) => new Set(fields).size === fields.length, 'Fields must be distinct');
export const relationHydrationSchema = z.object({
  fields: relationHydrationFieldsSchema.optional(),
  limit: z.number().int().min(1).max(50).default(50),
});
export const explicitRelationHydrationSchema = relationHydrationSchema.extend({
  fields: relationHydrationFieldsSchema,
});
export type RelationHydration = z.infer<typeof relationHydrationSchema>;
export const referencePresentationSchema = z.object({
  open: z.enum(['record', 'user']).nullable(),
  hasImage: z.boolean(),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .optional(),
});
// A reference prefix is deliberately not a complete target record or an editing baseline.
export const relationReferenceSchema = baseRecordSchema.extend({
  referenceLabel: z.string(),
  referenceReadable: z.boolean(),
  referencePresentation: referencePresentationSchema,
  values: z.object({ recordImage: imageSchema.nullable().optional() }).strict(),
  relationPreviews: z.never().optional(),
});
export const relationPreviewSchema = z
  .object({
    items: z.array(relationReferenceSchema).max(50),
    total: z.number().int().nonnegative(),
    complete: z.boolean(),
    atVersion: z.number().int().positive(),
    policyRevision: z.number().int().nonnegative(),
    modelRevision: z.string(),
    dependencies: z.array(z.string()),
  })
  .refine(
    (preview) =>
      preview.items.length <= preview.total &&
      preview.complete === (preview.items.length === preview.total),
    'Preview coverage must match its total',
  );
export type RelationPreview = z.infer<typeof relationPreviewSchema>;
export const hydratedRecordSchema = baseRecordSchema.extend({
  subtaskCounts: z
    .object({
      total: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
    })
    .optional(),
  modelRevision: z.string().optional(),
  payloadRevision: z.string().optional(),
  referencePresentation: referencePresentationSchema.optional(),
  relationPreviews: z
    .record(z.string(), relationPreviewSchema.nullable())
    .refine((previews) => Object.keys(previews).length <= 50, 'Too many hydrated fields')
    .optional(),
});
export const recordSchema = hydratedRecordSchema;
const recordColorProjectionSchema = recordSchema
  .pick({ id: true, version: true, presentationColor: true, presentationRules: true })
  .required({ presentationColor: true })
  .extend({ presentationColor: recordSchema.shape.presentationColor.unwrap().nullable() });
export const recordColorsSchema = z.object({
  items: z.array(recordColorProjectionSchema).max(100),
});
export type RecordColorProjection = z.infer<typeof recordColorProjectionSchema>;
export type RecordEnvelope = z.infer<typeof recordSchema>;
export type RecordValues = RecordEnvelope['values'];
export interface RelatedDraftInput {
  fieldKey: string;
  objectKey: string;
  recordId: string;
  modelRevision: string;
  values: RecordValues;
}
export interface RelatedDraftPreview {
  parentDraft?: RelatedDraftInput;
  relatedDrafts?: RelatedDraftInput[];
}
export type HydratedRecordEnvelope = z.infer<typeof hydratedRecordSchema>;
export const recordChangesSchema = z.object({
  record: recordSchema,
  fields: z.array(
    z.object({
      field: z.string(),
      actorId: z.string().nullable(),
      at: z.string(),
      origin: z.string(),
    }),
  ),
});
export type RecordChanges = z.infer<typeof recordChangesSchema>;
export const pageSchema = z.object({
  items: z.array(recordSchema),
  total: z.number().int().nonnegative(),
  policyRevision: z.number().int(),
  modelRevision: z.string().optional(),
  payloadRevision: z.string().optional(),
  selectionDependencies: z.array(z.string()).nullable().optional(),
});
export const trashRecordSchema = recordSchema.safeExtend({
  deletedAt: z.iso.datetime({ offset: true }),
  purgeAt: z.iso.datetime({ offset: true }),
});
export const trashPageSchema = pageSchema.extend({ items: z.array(trashRecordSchema) });
export type TrashRecord = z.infer<typeof trashRecordSchema>;
export const hydratedPageSchema = pageSchema
  .extend({ items: z.array(hydratedRecordSchema) })
  .refine(
    (page) =>
      page.items.reduce(
        (total, record) =>
          total +
          Object.values(record.relationPreviews ?? {}).reduce(
            (count, preview) => count + (preview?.items.length ?? 0),
            0,
          ),
        0,
      ) <= 5000,
    'Hydrated rows exceed the preview budget',
  );
export type RecordPage = z.infer<typeof pageSchema>;
export type FilterCondition<TBinding = never> = { left?: { $expr: ExpressionSource } } & (
  | { field: 'predecessors'; op: 'has_blocking' }
  | {
      field: string;
      op: 'has' | 'not_has' | 'has_task_resource' | 'not_has_task_resource';
      value: { objectKey: string; recordId: string } | DynamicValue | TBinding;
    }
  | {
      field: string;
      op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
      value: unknown;
      relatedGroup?: true;
    }
  | {
      field: string;
      op:
        | 'contains'
        | 'not_contains'
        | 'starts_with'
        | 'not_starts_with'
        | 'ends_with'
        | 'not_ends_with';
      value: string | DynamicValue | TBinding;
    }
  | { field: string; op: 'in' | 'not_in'; value: unknown[] | DynamicValue | TBinding }
  | { field: string; op: 'is_null' | 'is_not_null'; relatedGroup?: true }
);
export interface FilterGroup<TBinding = never> {
  logic: 'and' | 'or';
  filters: Filter<TBinding>[];
}
export type Filter<TBinding = never> = FilterCondition<TBinding> | FilterGroup<TBinding>;
export interface RecordQuery {
  limit: number;
  offset: number;
  filters?: Filter[];
  sortField?: string;
  sortDirection?: 'asc' | 'desc';
  search?: string;
  taskWorkspace?:
    | { kind: 'inbox' }
    | { kind: 'crm'; objectKey: string; boardId?: string; backlog?: boolean }
    | { kind: 'list'; listId: string; boardId?: string; backlog?: boolean };
}
export interface TableRecordQuery extends RecordQuery {
  taskTreeRoots?: boolean;
  hydrateRelations?: RelationHydration;
}
