import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';
import { segment, queryString } from '@core/http/paths';
import { nodeKinds, type WorkflowGraph } from './graph';
import type { WorkflowBinding } from './workflow-expression';

export const graphSchema: z.ZodType<WorkflowGraph> = z.lazy(() =>
  z.object({
    nodes: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(['trigger', 'end', ...nodeKinds]),
        label: z.string(),
        position: z.object({ x: z.number(), y: z.number() }).default({ x: 0, y: 0 }),
        config: z.record(z.string(), z.unknown()).default({}),
        body: graphSchema.nullish().transform((value) => value ?? undefined),
      }),
    ),
    edges: z.array(
      z.object({
        source: z.string(),
        target: z.string(),
        port: z.enum(['next', 'true', 'false']).default('next'),
      }),
    ),
  }),
);
export const definitionSchema = z.object({
  format_version: z.literal(1).default(1),
  name: z.string(),
  trigger: z.object({
    kind: z.enum([
      'action',
      'create',
      'read',
      'update',
      'pipeline_transition',
      'delete',
      'restore',
      'purge',
      'relate',
      'unrelate',
      'subworkflow',
      'webhook',
      'schedule',
      'field_date',
    ]),
    object_key: z.string().nullable().default(null),
    config: z.record(z.string(), z.unknown()).default({}),
  }),
  graph: graphSchema,
});
export type WorkflowDefinition = z.infer<typeof definitionSchema>;
const workflowSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  revision: z.number().int(),
  draft: z.record(z.string(), z.unknown()),
  publishedVersionId: z.string().nullable(),
  publishedTrigger: definitionSchema.shape.trigger.nullish(),
  active: z.boolean(),
});
export type WorkflowRecord = z.infer<typeof workflowSchema>;
export const runSchema = z.object({
  id: z.string().uuid(),
  workflowId: z.string().uuid(),
  versionId: z.string().uuid(),
  actorId: z.string().uuid(),
  revision: z.number().int(),
  status: z.string(),
  transitions: z.number(),
  jobId: z.string().nullable(),
  result: z.unknown(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type WorkflowRun = z.infer<typeof runSchema>;
const stepSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  nodeId: z.string(),
  kind: z.string(),
  revision: z.number(),
  transition: z.number(),
  status: z.string(),
  epoch: z.number().nullable(),
  failureCode: z.string().nullable(),
  failureMessage: z.string().nullable(),
  output: z.unknown(),
  config: z.record(z.string(), z.unknown()),
  iteration: z.array(z.record(z.string(), z.unknown())),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
});
export const actionRecordSchema = z.object({
  id: z.string().uuid(),
  revision: z.number().int(),
  definition: z.record(z.string(), z.unknown()),
});
export type ActionRecord = z.infer<typeof actionRecordSchema>;
export class WorkflowsApi {
  createServiceField(objectKey: string, key: string, type: string, publishExternal: boolean) {
    return this.http.request('/api/workflows/service-fields', z.object({ field: z.string() }), {
      method: 'POST',
      body: { objectKey, key, type, publishExternal },
    });
  }
  constructor(private readonly http: IHttpClient) {}
  actions(signal?: AbortSignal) {
    return this.http.request(
      '/api/workflows/actions/catalogue',
      z.object({ items: z.array(actionRecordSchema) }),
      { signal },
    );
  }
  saveAction(id: string, revision: number, definition: Record<string, unknown>) {
    return this.http.request(`/api/workflows/actions/${segment(id)}`, actionRecordSchema, {
      method: 'POST',
      body: { expected_revision: revision, definition },
    });
  }
  list(signal?: AbortSignal) {
    return this.http.request('/api/workflows', z.object({ items: z.array(workflowSchema) }), {
      signal,
    });
  }
  get(id: string, signal?: AbortSignal) {
    return this.http.request(`/api/workflows/${segment(id)}`, workflowSchema, { signal });
  }
  save(id: string, revision: number, draft: WorkflowDefinition) {
    return this.http.request(`/api/workflows/${segment(id)}`, workflowSchema, {
      method: 'POST',
      body: { expected_revision: revision, name: draft.name, draft },
    });
  }
  publish(id: string, revision: number) {
    return this.http.request(`/api/workflows/${segment(id)}/publish`, workflowSchema, {
      method: 'POST',
      body: { expected_revision: revision },
    });
  }
  setActive(id: string, revision: number, active: boolean) {
    return this.http.request(`/api/workflows/${segment(id)}/activation`, workflowSchema, {
      method: 'POST',
      body: { expected_revision: revision, active },
    });
  }
  invoke(
    id: string,
    idempotencyKey: string,
    inputs: Record<string, unknown>,
    inputBindings: Record<string, WorkflowBinding> = {},
  ) {
    return this.http.request(`/api/workflows/${segment(id)}/invoke`, runSchema, {
      method: 'POST',
      body: { idempotencyKey, inputs, inputBindings },
    });
  }
  runs(id: string, offset: number, signal?: AbortSignal) {
    return this.http.request(
      `/api/workflows/${segment(id)}/runs${queryString({ offset, limit: 50 })}`,
      z.object({ items: z.array(runSchema) }),
      { signal },
    );
  }
  history(id: string, offset: number, signal?: AbortSignal) {
    return this.http.request(
      `/api/workflow-runs/${segment(id)}${queryString({ offset, limit: 50 })}`,
      runSchema.extend({
        steps: z.array(stepSchema),
        hasMoreSteps: z.boolean(),
        stepOffset: z.number(),
      }),
      { signal },
    );
  }
  control(run: WorkflowRun, action: 'retry' | 'cancel') {
    return this.http.request(`/api/workflow-runs/${segment(run.id)}/${action}`, runSchema, {
      method: 'POST',
      body: { expectedRevision: run.revision },
    });
  }
}
