import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';

const preview = z.object({
  sections: z.array(
    z.object({
      key: z.string(),
      count: z.number(),
      fields: z.array(z.string()).optional(),
      required: z.array(z.string()).optional(),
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
      z.object({
        section: z.string(),
        code: z.enum(['missingObject', 'missingTargets', 'incompatibleRecords']),
        count: z.number().optional(),
      }),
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
