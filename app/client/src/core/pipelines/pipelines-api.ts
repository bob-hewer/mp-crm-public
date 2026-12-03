import { z } from 'zod';
import type { InjectionKey } from 'vue';
import type { IHttpClient } from '@core/http/i-http-client';
import { segment } from '@core/http/paths';

import { conditionsSchema as pipelineConditionsSchema } from '@core/filters/conditions-schema';
export { pipelineConditionsSchema };

const conditions = pipelineConditionsSchema.nullable();
export const pipelineEffectSchema = z.discriminatedUnion('kind', [
  z
    .object({
      field: z.string(),
      kind: z.literal('set'),
      // Field codecs own literal types; keep their values opaque to Vue's deep refs.
      value: z.json().transform((value): unknown => value),
    })
    .strict(),
  z.object({ field: z.string(), kind: z.enum(['clear', 'now', 'actor']) }).strict(),
]);
export type PipelineEffect = z.infer<typeof pipelineEffectSchema>;
export const wipLimits = {
  wipLimit: z.number().int().positive().nullish(),
  wipLimitPerPerformer: z.number().int().positive().nullish(),
};
export interface WipLimits {
  wipLimit?: number | null;
  wipLimitPerPerformer?: number | null;
}
export function validWipLimits(limits: WipLimits) {
  return [limits.wipLimit, limits.wipLimitPerPerformer].every(
    (value) => value == null || (Number.isSafeInteger(value) && value > 0),
  );
}
export const pipelineStageSchema = z.object({
  id: z.string(),
  key: z.string(),
  label: z.string(),
  color: z.string(),
  order: z.number(),
  role: z.enum(['start', 'normal', 'success', 'failure']),
  ...wipLimits,
  countsTowardBoardWip: z.boolean().optional(),
  countsTowardWip: z.boolean().optional(),
  exitRequiredFields: z.array(z.string()).optional(),
  exitWorkflowIds: z.array(z.string()).optional(),
  requiredFields: z.array(z.string()),
  conditions,
  workflowIds: z.array(z.string()).optional(),
  effects: z.array(pipelineEffectSchema).optional(),
  position: z.object({ x: z.number(), y: z.number() }).optional(),
});
export const pipelineTransitionSchema = z.object({
  id: z.string(),
  name: z.string(),
  fromStageId: z.string(),
  toStageId: z.string(),
  active: z.boolean(),
  requiredFields: z.array(z.string()),
  conditions,
  workflowIds: z.array(z.string()).optional(),
  effects: z.array(pipelineEffectSchema).optional(),
});
export const pipelineSchema = z.object({
  ...wipLimits,
  id: z.string(),
  key: z.string(),
  name: z.string(),
  active: z.boolean(),
  isDefault: z.boolean(),
  successLabel: z.string(),
  failureLabel: z.string(),
  reopenLabel: z.string(),
  protectedStageIds: z.array(z.string()).optional(),
  stages: z.array(pipelineStageSchema),
  transitions: z.array(pipelineTransitionSchema),
});
export const pipelinesSchema = z.object({
  revision: z.number(),
  pipelines: z.array(pipelineSchema),
  statusField: z.string().nullable(),
  pipelineField: z.string(),
  enteredAtField: z.string(),
  durationField: z.string(),
});
export const pipelineConfigurationSchema = pipelinesSchema.omit({ revision: true }).extend({
  statusField: z.string(),
});
export const pipelineRecordSchema = z.object({
  pipelineId: z.string().nullable(),
  currentStageId: z.string().nullable(),
  enteredAt: z.string().nullable(),
  durationSeconds: z.number(),
  reopenStageIds: z.array(z.string()),
  transitions: z.array(pipelineTransitionSchema),
  history: z.array(
    z.object({
      id: z.string(),
      fromStageId: z.string().nullable(),
      toStageId: z.string(),
      enteredAt: z.string(),
      actorId: z.string().nullable(),
      actorName: z.string().nullable(),
      durationSeconds: z.number().nullable(),
      source: z.enum(['create', 'transition', 'activation']),
    }),
  ),
});
export type PipelineStage = z.infer<typeof pipelineStageSchema>;
export type PipelineTransition = z.infer<typeof pipelineTransitionSchema>;
export type Pipeline = z.infer<typeof pipelineSchema>;
export type Pipelines = z.infer<typeof pipelinesSchema>;
export class PipelinesApi {
  constructor(private readonly http: IHttpClient) {}
  list(objectKey: string, signal?: AbortSignal) {
    return this.http.request(`/api/pipelines/${segment(objectKey)}`, pipelinesSchema, { signal });
  }
  settings(objectKey: string, signal?: AbortSignal) {
    return this.http.request(`/api/pipelines/${segment(objectKey)}/settings`, pipelinesSchema, {
      signal,
    });
  }
  activate(objectKey: string, statusField?: string) {
    return this.http.request(`/api/pipelines/${segment(objectKey)}/activate`, pipelinesSchema, {
      method: 'POST',
      body: { ...(statusField ? { statusField } : {}) },
    });
  }
  save(
    objectKey: string,
    expectedRevision: number,
    pipelines: Pipeline[],
    statusField: string,
    showColumn?: string,
    columnPosition?: { anchor: string; side: 'left' | 'right' },
  ) {
    return this.http.request(`/api/pipelines/${segment(objectKey)}`, pipelinesSchema, {
      method: 'PUT',
      body: {
        expectedRevision,
        pipelines,
        statusField,
        ...(showColumn ? { showColumn, columnPosition } : {}),
      },
    });
  }
  record(objectKey: string, recordId: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/pipelines/${segment(objectKey)}/records/${segment(recordId)}`,
      pipelineRecordSchema,
      { signal },
    );
  }
}
export const pipelinesPort = Symbol('Pipelines') as InjectionKey<PipelinesApi>;
