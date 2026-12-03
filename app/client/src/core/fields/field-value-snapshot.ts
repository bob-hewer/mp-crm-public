import { z } from 'zod';

const reference = z.object({ objectKey: z.string(), recordId: z.uuid() });
const relationValue = z.union([
  z.uuid(),
  reference,
  z.array(z.union([z.uuid(), reference])),
  z.null(),
]);

/** Complete field membership is separate from its bounded label presentation. */
export const fieldValueSnapshotSchema = z.object({
  objectKey: z.string(),
  recordId: z.uuid(),
  fieldKey: z.string(),
  value: relationValue,
  atVersion: z.number().int().positive(),
  modelRevision: z.string().regex(/^[a-f0-9]{64}$/),
  policyRevision: z.number().int().nonnegative(),
});
export type FieldValueSnapshot = z.infer<typeof fieldValueSnapshotSchema>;
export interface FieldValueRequest {
  objectKey: string;
  recordId: string;
  fieldKey: string;
  expectedVersion: number;
  modelRevision: string;
  policyRevision: number;
}
