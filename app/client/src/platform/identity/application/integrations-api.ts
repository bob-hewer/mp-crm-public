import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';
import { segment, queryString } from '@core/http/paths';
import { recordSchema } from '@core/records/contracts';

export const integrationSchema = z.object({
  user: recordSchema,
  key: z
    .object({
      prefix: z.string(),
      createdAt: z.string(),
      revokedAt: z.string().nullable(),
    })
    .nullable(),
  roleIds: z.array(z.string().uuid()),
  groupIds: z.array(z.string().uuid()).max(1),
});
export type Integration = z.infer<typeof integrationSchema>;
const grantSchema = integrationSchema.extend({ token: z.string().min(1) });
export type IntegrationGrant = z.infer<typeof grantSchema>;
export interface IntegrationValues {
  displayName: string;
  roleIds: string[];
  groupIds: string[];
}

export class IntegrationsApi {
  constructor(private readonly http: IHttpClient) {}
  list(offset = 0, search?: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/iam/integrations${queryString({ offset, limit: 50, search })}`,
      z.array(integrationSchema),
      { signal },
    );
  }
  get(id: string, signal?: AbortSignal) {
    return this.http.request(`/api/iam/integrations/${segment(id)}`, integrationSchema, { signal });
  }
  create(values: IntegrationValues) {
    return this.http.request('/api/iam/integrations', grantSchema, {
      method: 'POST',
      body: values,
    });
  }
  update(id: string, expectedVersion: number, values: IntegrationValues) {
    return this.http.request(`/api/iam/integrations/${segment(id)}`, integrationSchema, {
      method: 'PATCH',
      body: { expectedVersion, ...values },
    });
  }
  blocked(id: string, expectedVersion: number, blocked: boolean) {
    return this.http.request(`/api/iam/integrations/${segment(id)}/blocked`, integrationSchema, {
      method: 'PUT',
      body: { expectedVersion, blocked },
    });
  }
  rotate(id: string) {
    return this.http.request(`/api/iam/integrations/${segment(id)}/key`, grantSchema, {
      method: 'POST',
    });
  }
  revoke(id: string) {
    return this.http.request(`/api/iam/integrations/${segment(id)}/key`, integrationSchema, {
      method: 'DELETE',
    });
  }
}
