import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';

const pendingSchema = z.object({
  fields: z.array(
    z.object({
      decisionId: z.string().uuid(),
      objectKey: z.string(),
      fieldKey: z.string(),
      title: z.string(),
      type: z.string(),
      targets: z.array(z.object({ key: z.string(), title: z.string() })),
    }),
  ),
});

export type RetiredField = z.infer<typeof pendingSchema>['fields'][number];
export type RetirementAction = 'keep' | 'transfer' | 'delete';

export class FieldRetirementsApi {
  constructor(private readonly http: IHttpClient) {}

  pending() {
    return this.http.request('/api/admin/configuration/retirements', pendingSchema);
  }

  resolve(
    field: RetiredField,
    action: RetirementAction,
    targetKey?: string,
    confirmation?: string,
  ) {
    return this.http.request('/api/admin/configuration/retirements/resolve', pendingSchema, {
      method: 'POST',
      body: {
        decisionId: field.decisionId,
        objectKey: field.objectKey,
        fieldKey: field.fieldKey,
        action,
        targetKey,
        confirmation,
      },
    });
  }
}
