import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';
import { sessionSchema } from './contracts';
import { objectSchema } from '@core/metadata/contracts';
import { recordSchema, type RecordValues } from '@core/records/contracts';
export class AuthApi {
  constructor(private readonly http: IHttpClient) {}
  session(signal?: AbortSignal) {
    return this.http.request('/api/auth/session', sessionSchema, {
      authentication: 'public',
      signal,
    });
  }
  releaseNotice(signal?: AbortSignal) {
    return this.http.request(
      '/api/version',
      z.object({
        latest: z.string().nullable(),
        behind: z.number().int().nonnegative().nullable(),
      }),
      { authentication: 'public', signal },
    );
  }
  initialSetupStatus(signal?: AbortSignal) {
    return this.http.request('/api/auth/setup', z.object({ pending: z.boolean() }), {
      authentication: 'public',
      signal,
    });
  }
  claimInitialAdministrator(
    body: { email: string; displayName: string; password: string; username?: string },
    signal?: AbortSignal,
  ) {
    return this.http.request('/api/auth/setup', z.unknown(), {
      method: 'POST',
      authentication: 'public',
      body,
      signal,
    });
  }
  login(email: string, password: string, rememberMe = false) {
    return this.http.request('/api/auth/login', sessionSchema, {
      method: 'POST',
      authentication: 'public',
      body: { email, password, rememberMe },
    });
  }
  logout() {
    return this.http.request('/api/auth/logout', z.unknown(), { method: 'POST' });
  }
  profileMetadata(signal?: AbortSignal) {
    return this.http.request('/api/auth/profile-metadata', objectSchema, { signal });
  }
  invitation(token: string) {
    return this.http.request(
      '/api/auth/invitations/preview',
      z.object({
        metadata: objectSchema,
        user: recordSchema,
        expiresAt: z.string(),
      }),
      { method: 'POST', authentication: 'public', body: { token } },
    );
  }
  acceptInvitation(
    token: string,
    expectedVersion: number,
    values: RecordValues,
    password: string,
    passwordConfirmation: string,
  ) {
    return this.http.request('/api/auth/invitations/accept', z.unknown(), {
      method: 'POST',
      authentication: 'public',
      body: { token, expectedVersion, values, password, passwordConfirmation },
    });
  }
  passwordReset(token: string) {
    return this.http.request(
      '/api/auth/password-resets/preview',
      z.object({ expiresAt: z.string(), metadata: objectSchema, user: recordSchema }),
      { method: 'POST', authentication: 'public', body: { token } },
    );
  }
  acceptPasswordReset(
    token: string,
    password: string,
    passwordConfirmation: string,
    username: string,
  ) {
    return this.http.request('/api/auth/password-resets/accept', z.unknown(), {
      method: 'POST',
      authentication: 'public',
      body: { token, password, passwordConfirmation, username },
    });
  }
}
