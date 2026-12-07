import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';
import { queryString, segment } from '@core/http/paths';
import { workflowBinding, type WorkflowBinding } from './workflow-expression';

const scalarFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  labelKey: z.string().nullish(),
  labelObject: z.string().nullish(),
  kind: z.enum([
    'text',
    'number',
    'choice',
    'short_text',
    'long_text',
    'rich_text',
    'image',
    'attachments',
    'integer',
    'decimal',
    'currency',
    'boolean',
    'date',
    'datetime',
    'duration',
    'url',
    'email',
    'phone',
    'enum',
    'multi_enum',
    'string_array',
    'multi_url',
    'multi_email',
    'multi_phone',
    'relation',
    'relation_many',
  ]),
  required: z.boolean().default(true),
  options: z.array(z.string()).default([]),
  optionLabelKeys: z.record(z.string(), z.string()).nullish(),
  config: z.record(z.string(), z.unknown()).default({}),
  allowedObjects: z.array(z.string()).default([]),
});
export const humanFieldSchema = scalarFieldSchema.extend({
  kind: z.union([scalarFieldSchema.shape.kind, z.literal('collection')]),
  columns: z.array(scalarFieldSchema).max(4).optional(),
});
export const approvalChoiceSchema = z.object({
  approved: z.boolean(),
  label: z.string().default(''),
});
const authoredText = z.union([
  z.string(),
  z.custom<WorkflowBinding>((value) => workflowBinding(value) !== undefined),
]);
const authoredScalarFieldSchema = scalarFieldSchema.extend({
  key: authoredText,
  label: authoredText,
});
export const authoredHumanFieldSchema = humanFieldSchema.extend({
  ...authoredScalarFieldSchema.pick({ key: true, label: true }).shape,
  columns: z.array(authoredScalarFieldSchema).max(4).optional(),
});
export type AuthoredHumanField = z.infer<typeof authoredHumanFieldSchema>;
export const authoredApprovalChoiceSchema = approvalChoiceSchema.extend({
  label: authoredText.default(''),
});
export const defaultApprovalChoices = [
  { approved: false, label: '' },
  { approved: true, label: '' },
];
export const humanTaskSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  runRevision: z.number().int(),
  assigneeId: z.string().uuid(),
  kind: z.enum(['approval', 'form']),
  spec: z.object({
    title: z.string(),
    titleKey: z.string().nullish(),
    description: z.string(),
    fields: z.array(humanFieldSchema),
    delivery: z.enum(['task', 'inline']).optional(),
    approvalChoices: z.array(approvalChoiceSchema).optional(),
  }),
  status: z.enum(['pending', 'completed', 'cancelled']),
  response: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
});
export type HumanTask = z.infer<typeof humanTaskSchema>;
export type HumanField = z.infer<typeof humanFieldSchema>;
export type HumanReply = Record<string, unknown>;
export class HumanTasksApi {
  constructor(private readonly http: IHttpClient) {}
  pending(offset: number, signal?: AbortSignal) {
    return this.http.request(
      `/api/workflow-tasks${queryString({ limit: 50, offset })}`,
      z.object({ items: z.array(humanTaskSchema) }),
      { signal },
    );
  }
  inline(signal?: AbortSignal) {
    return this.http.request(
      '/api/workflow-tasks/inline',
      z.object({ items: z.array(humanTaskSchema) }),
      { signal },
    );
  }
  details(id: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/workflow-tasks/${segment(id)}`,
      z.object({
        task: humanTaskSchema,
        workflow: z.object({ id: z.string().uuid(), name: z.string() }),
        sources: z.array(
          z.object({ objectKey: z.string(), id: z.string().uuid(), label: z.string() }),
        ),
      }),
      { signal },
    );
  }
  resolve(id: string, response: HumanReply, runRevision: number) {
    return this.http.request(`/api/workflow-tasks/${segment(id)}/resolve`, humanTaskSchema, {
      method: 'POST',
      body: { response, runRevision },
    });
  }
}
