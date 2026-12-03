import { z } from 'zod';
import type { Filter } from '@core/records/contracts';
import { dynamicValueSchema } from './dynamic-value';
const filterSchema: z.ZodType<Filter> = z.lazy(() =>
  z.union([
    z
      .object({
        field: z.string(),
        op: z.literal('eq'),
        value: z.unknown(),
        relatedGroup: z.literal(true),
      })
      .strict(),
    z
      .object({ field: z.string(), op: z.literal('is_null'), relatedGroup: z.literal(true) })
      .strict(),
    z.object({ field: z.literal('predecessors'), op: z.literal('has_blocking') }),
    z.object({ logic: z.enum(['and', 'or']), filters: z.array(filterSchema) }),
    z.object({ field: z.string(), op: z.enum(['is_null', 'is_not_null']) }),
    z.object({
      field: z.string(),
      op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']),
      value: z.unknown(),
    }),
    z.object({
      field: z.string(),
      op: z.enum([
        'contains',
        'not_contains',
        'starts_with',
        'not_starts_with',
        'ends_with',
        'not_ends_with',
      ]),
      value: z.union([z.string(), dynamicValueSchema]),
    }),
    z.object({
      field: z.string(),
      op: z.enum(['in', 'not_in']),
      value: z.union([z.array(z.unknown()), dynamicValueSchema]),
    }),
    z.object({
      field: z.string(),
      op: z.enum(['has', 'not_has', 'has_task_resource', 'not_has_task_resource']),
      value: z.union([
        z.object({ objectKey: z.string(), recordId: z.string() }),
        dynamicValueSchema,
      ]),
    }),
  ]),
);
export const conditionsSchema = z.array(filterSchema);
