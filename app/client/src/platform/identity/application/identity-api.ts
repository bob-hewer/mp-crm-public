import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';
import { segment, queryString } from '@core/http/paths';
import { recordSchema, type RecordValues } from '@core/records/contracts';
export const invitationGrantSchema = z.object({
  user: recordSchema,
  url: z.string().url(),
  expiresAt: z.string(),
});
export type InvitationGrant = z.infer<typeof invitationGrantSchema>;
export const invitationInfoSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('active'), url: z.string().url(), expiresAt: z.string() }),
  z.object({
    status: z.enum(['activated', 'blocked', 'missing', 'used', 'expired', 'unavailable']),
    expiresAt: z.string().optional(),
  }),
]);
export type InvitationInfo = z.infer<typeof invitationInfoSchema>;
export type IdentityKind = 'users' | 'groups' | 'roles';
export const entityFor: Record<IdentityKind, string> = {
  users: 'User',
  groups: 'Group',
  roles: 'Role',
};
export class IdentityApi {
  constructor(private readonly http: IHttpClient) {}
  list(kind: IdentityKind, offset = 0, signal?: AbortSignal, search?: string) {
    return this.http.request(
      `/api/iam/${kind}${queryString({ limit: 50, offset, search })}`,
      z.array(recordSchema),
      { signal },
    );
  }
  get(kind: IdentityKind, id: string, signal?: AbortSignal) {
    return this.http.request(`/api/iam/${kind}/${segment(id)}`, recordSchema, { signal });
  }
  userContact(id: string, signal?: AbortSignal) {
    return this.http.request(
      '/api/iam/users/' + segment(id) + '/contact',
      z.object({
        contactId: z.string().nullable(),
        expectedVersion: z.number().int(),
        modelRevision: z.string(),
      }),
      { signal },
    );
  }
  setUserContact(
    id: string,
    body: { contactId: string | null; expectedVersion: number; modelRevision: string },
  ) {
    return this.http.request('/api/iam/users/' + segment(id) + '/contact', recordSchema, {
      method: 'PUT',
      body,
    });
  }
  createUser(email: string, displayName: string, password: string) {
    return this.http.request('/api/iam/users', recordSchema, {
      method: 'POST',
      body: { email, displayName, password },
    });
  }
  createInvitation(email: string, values: RecordValues, titleLocale?: string, recordId?: string) {
    return this.http.request('/api/iam/invitations', invitationGrantSchema, {
      method: 'POST',
      body: {
        email,
        values,
        ...(titleLocale ? { titleLocale } : {}),
        ...(recordId ? { recordId } : {}),
      },
    });
  }
  invitation(id: string, signal?: AbortSignal) {
    return this.http.request(`/api/iam/users/${segment(id)}/invitation`, invitationInfoSchema, {
      signal,
    });
  }
  renewInvitation(id: string, expectedVersion: number) {
    return this.http.request(`/api/iam/users/${segment(id)}/invitation`, invitationGrantSchema, {
      method: 'POST',
      body: { expectedVersion },
    });
  }
  create(kind: 'groups' | 'roles', values: RecordValues, recordId?: string) {
    return this.http.request(`/api/iam/${kind}`, recordSchema, {
      method: 'POST',
      body: { values, ...(recordId ? { recordId } : {}) },
    });
  }
  update(
    kind: IdentityKind,
    id: string,
    expectedVersion: number,
    values: RecordValues,
    titleLocale?: string,
  ) {
    return this.http.request(`/api/iam/${kind}/${segment(id)}`, recordSchema, {
      method: 'PATCH',
      body: { expectedVersion, values, ...(titleLocale ? { titleLocale } : {}) },
    });
  }
  setBlocked(id: string, expectedVersion: number, blocked: boolean) {
    return this.http.request(`/api/iam/users/${segment(id)}/blocked`, recordSchema, {
      method: 'PUT',
      body: { expectedVersion, blocked },
    });
  }
  setDisabled(kind: 'groups' | 'roles', id: string, expectedVersion: number, disabled: boolean) {
    return this.http.request(`/api/iam/${kind}/${segment(id)}/disabled`, recordSchema, {
      method: 'PUT',
      body: { expectedVersion, disabled },
    });
  }
  createPasswordReset(id: string, expectedVersion: number) {
    return this.http.request(
      `/api/iam/users/${segment(id)}/password-reset`,
      invitationGrantSchema,
      {
        method: 'POST',
        body: { expectedVersion },
      },
    );
  }
}
