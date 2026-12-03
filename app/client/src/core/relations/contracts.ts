import { z } from 'zod';
import type { RecordQuery } from '@core/records/contracts';
import type { RelationDescriptor } from '@core/metadata/contracts';
export interface RecordReference {
  objectKey: string;
  recordId: string;
}
export interface RelationAddress {
  descriptor: RelationDescriptor;
  anchor: RecordReference;
}
export interface RelationQuery extends RelationAddress {
  relatedObject: string;
  query: RecordQuery;
  selected?: RecordReference[];
  recordIds?: string[];
  selectedIds?: string[];
  proof?: {
    expectedVersion: number;
    modelRevision: string;
    policyRevision: number;
  };
}
export interface DraftRelationQuery {
  objectKey: string;
  fieldKey: string;
  relatedObject: string;
  query: RecordQuery;
  selectedIds: string[];
  modelRevision: string;
  policyRevision: number;
}
export const relationChangeSchema = z.object({
  objectKey: z.string(),
  recordId: z.string().uuid(),
  version: z.number().int().positive(),
  modelRevision: z.string().regex(/^[a-f0-9]{64}$/),
  changed: z.boolean(),
});
