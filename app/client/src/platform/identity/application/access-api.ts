import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';
import { segment } from '@core/http/paths';
export const permissionSchema = z.object({
  objectKey: z.string(),
  action: z.enum([
    '*',
    'read',
    'create',
    'update',
    'archive',
    'restore',
    'delete',
    'write',
    'relate',
    'assign',
    'read_feed',
    'comment',
    'attach',
  ]),
  scope: z.enum(['all', 'denied', 'own', 'group']),
  fieldKey: z.string().nullable(),
});
export type Permission = z.infer<typeof permissionSchema>;
export const policySchema = z.object({
  policyRevision: z.number().int().positive(),
  permissions: z.array(permissionSchema),
});
export const bindingSchema = z.object({
  kind: z.string(),
  sourceId: z.string().uuid(),
  targetIds: z.array(z.string().uuid()),
  policyRevision: z.number().int().positive(),
});
const changedSchema = z.object({
  policyRevision: z.number().int().positive(),
  changed: z.boolean(),
});
export interface BindingAddress {
  kind: 'groups' | 'users';
  id: string;
  relation: 'roles' | 'members' | 'groups';
}
function bindingPath(address: BindingAddress) {
  return `/api/iam/${address.kind}/${segment(address.id)}/${address.relation}`;
}
export class AccessApi {
  constructor(private readonly http: IHttpClient) {}
  catalogue(signal?: AbortSignal) {
    return this.http.request(
      '/api/iam/roles/catalogue',
      z.object({
        capabilities: z.array(
          z.object({
            key: z.string(),
            label: z.string(),
            actions: z.array(permissionSchema.shape.action),
          }),
        ),
        objects: z.array(
          z.object({
            key: z.string(),
            persistence: z.string(),
            ownerField: z.string().nullable(),
            groupField: z.string().nullable(),
            fields: z.array(z.object({ key: z.string() })),
          }),
        ),
      }),
      { signal },
    );
  }
  policy(roleId: string, signal?: AbortSignal) {
    return this.http.request(`/api/iam/roles/${segment(roleId)}/permissions`, policySchema, {
      signal,
    });
  }
  savePolicy(roleId: string, expectedPolicyRevision: number, permissions: Permission[]) {
    return this.http.request(`/api/iam/roles/${segment(roleId)}/permissions`, changedSchema, {
      method: 'PUT',
      body: { expectedPolicyRevision, permissions },
    });
  }
  binding(address: BindingAddress, signal?: AbortSignal) {
    return this.http.request(bindingPath(address), bindingSchema, { signal });
  }
  bind(
    address: BindingAddress,
    targetId: string,
    expectedPolicyRevision: number,
    enabled: boolean,
  ) {
    const path =
      address.relation === 'groups'
        ? `/api/iam/groups/${segment(targetId)}/members/${segment(address.id)}`
        : `${bindingPath(address)}/${segment(targetId)}`;
    return this.http.request(path, changedSchema, {
      method: 'PUT',
      body: { expectedPolicyRevision, enabled },
    });
  }
}
