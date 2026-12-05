import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';

const dependencyIssue = z.object({
  code: z.literal('dependency'),
  stage: z.literal('resolveDependencies'),
  section: z.string(),
  entity: z.string(),
  identity: z.string().nullable(),
  field: z.string(),
  reference: z.string().nullable(),
  expected: z.string(),
  schemaSource: z.enum(['archive', 'destination']).optional(),
  reason: z.string(),
});
export const dependencyIssues = z.array(dependencyIssue);
const preview = z.object({
  correlationId: z.string().optional(),
  excludedSections: z.array(z.string()).optional(),
  sections: z.array(
    z.object({
      key: z.string(),
      count: z.number(),
      created: z.number().optional(),
      updated: z.number().optional(),
      kept: z.number().optional(),
      fields: z.array(z.string()).optional(),
      required: z.array(z.string()).optional(),
      archiveFields: z.array(z.string()).optional(),
      archiveRequired: z.array(z.string()).optional(),
      schemaSource: z.enum(['archive', 'destination']).optional(),
      dependencies: z.array(z.string()).optional(),
    }),
  ),
  conflicts: z.array(
    z.object({
      section: z.string(),
      item: z.string(),
      token: z.string(),
      revision: z.string(),
      title: z.string().optional(),
      fields: z.array(z.string()).optional(),
      duplicate: z.boolean().optional(),
    }),
  ),
  changedRecords: z.number(),
  skippedConflicts: z.number(),
  issues: z
    .array(
      z.discriminatedUnion('code', [
        dependencyIssue,
        z.object({
          section: z.string(),
          code: z.enum(['missingObject', 'missingTargets', 'incompatibleRecords']),
          count: z.number().optional(),
        }),
      ]),
    )
    .default([]),
});
export type BackupPreview = z.infer<typeof preview>;

export class BackupApi {
  constructor(private readonly http: IHttpClient) {}
  catalogue() {
    return this.http.request('/api/admin/backup/catalogue', z.array(z.string()));
  }
  export(selection: string[]) {
    return this.http.request('/api/admin/backup/export', z.instanceof(Blob), {
      method: 'POST',
      body: { selection },
      responseType: 'blob',
    });
  }
  process(
    mode: 'preview' | 'restore',
    archive: string,
    selection?: string[],
    replacements?: Record<string, string>,
    fields?: Record<string, string[]>,
  ) {
    return this.http.request('/api/admin/backup/' + mode, preview, {
      method: 'POST',
      body: { archive, selection, replacements, fields },
    });
  }
}
