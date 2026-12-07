import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';
import { queryString, segment } from '@core/http/paths';
import type { FieldJobCommand, FieldRebuildCommand } from '@core/fields/rebuild-port';
import type { RecordValues } from '@core/records/contracts';
import { jobDiagnosticsSchema } from './job-diagnostics';
export const jobSchema = z.object({
  id: z.string().uuid(),
  handler: z.string(),
  handlerVersion: z.number(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  version: z.number().int().positive(),
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  runAt: z.string(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  failureCode: z.string().nullable(),
  effectiveUserId: z.string().uuid(),
  correlationId: z.string().uuid(),
  progress: z
    .object({
      processed: z.number().int().nonnegative(),
      total: z.number().int().nonnegative().nullable(),
    })
    .optional(),
});
export type JobRecord = z.infer<typeof jobSchema>;
const jobSubmissionSchema = z.object({ created: z.boolean(), job: jobSchema });
export const attemptSchema = z.object({
  epoch: z.number().int().positive(),
  workerId: z.string().uuid(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  outcome: z.string(),
  failureCode: z.string().nullable(),
  failureMessage: z.string().nullable(),
});
export const auditSchema = z.object({
  id: z.string().uuid(),
  sequence: z.number(),
  occurredAt: z.string(),
  type: z.string(),
  objectKey: z.string(),
  recordId: z.string().nullable(),
  context: z.record(z.string(), z.unknown()),
  details: z.record(z.string(), z.unknown()),
});
export interface UpdateJob {
  objectKey: string;
  recordId: string;
  expectedVersion: number;
  values: RecordValues;
  runAt?: string;
  idempotencyKey?: string;
}
export class OperationsApi {
  constructor(private readonly http: IHttpClient) {}
  diagnostics(signal?: AbortSignal) {
    return this.http.request('/api/operations/jobs/diagnostics', jobDiagnosticsSchema, { signal });
  }
  jobs(offset: number, signal?: AbortSignal) {
    return this.http.request(
      `/api/operations/jobs${queryString({ limit: 50, offset })}`,
      z.object({ items: z.array(jobSchema) }),
      { signal },
    );
  }
  audit(offset: number, objectKey?: string, recordId?: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/operations/audit${queryString({ limit: 50, offset, object_key: objectKey, record_id: recordId })}`,
      z.object({ items: z.array(auditSchema) }),
      { signal },
    );
  }
  attempts(id: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/operations/jobs/${segment(id)}/attempts`,
      z.object({ items: z.array(attemptSchema) }),
      { signal },
    );
  }
  cancel(id: string, expectedVersion: number) {
    return this.http.request(`/api/operations/jobs/${segment(id)}/cancel`, jobSchema, {
      method: 'POST',
      body: { expectedVersion },
    });
  }
  retry(id: string, expectedVersion: number) {
    return this.http.request(`/api/operations/jobs/${segment(id)}/retry`, jobSchema, {
      method: 'POST',
      body: { expectedVersion },
    });
  }
  rebuild(body: FieldRebuildCommand) {
    return this.http.request('/api/operations/jobs/calculation-rebuilds', jobSubmissionSchema, {
      method: 'POST',
      body,
    });
  }
  fillGenerated(body: FieldJobCommand) {
    return this.http.request('/api/operations/jobs/generated-field-fills', jobSubmissionSchema, {
      method: 'POST',
      body,
    });
  }
  enqueue(body: UpdateJob) {
    return this.http.request('/api/operations/jobs/record-updates', jobSubmissionSchema, {
      method: 'POST',
      body,
    });
  }
}
