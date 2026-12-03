import { translateUi } from '@core/i18n/ui-text';
import { z } from 'zod';
import type { Filter } from '@core/records/contracts';
export const pipelineMetricSpecSchema = z
  .object({
    operation: z.enum(['stage_duration_total', 'stage_duration_avg', 'transition_count']),
    pipelineId: z.string().uuid(),
    stageId: z.string().uuid().optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    groupByStage: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.from && value.to && Date.parse(value.from) >= Date.parse(value.to))
      context.addIssue({
        code: 'custom',
        message: translateUi('analyticsThePeriodMustStartBeforeItEnds'),
      });
  });
export type PipelineMetricSpec = z.infer<typeof pipelineMetricSpecSchema>;
export interface PipelineMetricRequest extends PipelineMetricSpec {
  filters: Filter[];
  scope?: { objectKey: string; recordId: string; relationField?: string };
}
export const pipelineMetricResponseSchema = z.object({
  items: z.array(
    z.object({
      group: z.string().nullable(),
      value: z.string().nullable(),
      rows: z.number().int(),
      nonNull: z.number().int(),
      openVisits: z.number().int(),
      unknownVisits: z.number().int(),
    }),
  ),
  truncated: z.boolean(),
  historyAvailable: z.boolean(),
  historyComplete: z.boolean(),
  recordCount: z.number().int(),
  trackedRecords: z.number().int(),
  baselineRecords: z.number().int(),
  trackedFrom: z.string().nullable(),
  snapshot: z.string(),
  cohort: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    timeZone: z.literal('UTC'),
    basis: z.literal('entered_at'),
    endExclusive: z.literal(true),
  }),
  unit: z.enum(['count', 'seconds']),
  operation: z.enum(['stage_duration_total', 'stage_duration_avg', 'transition_count']),
  stageLabels: z.record(z.string(), z.string()),
  stageOrder: z.array(z.string()),
  dependencies: z.array(z.string()),
});
