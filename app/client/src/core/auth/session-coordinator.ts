import type { QueryClient } from '@tanstack/vue-query';
import type { RequestEpoch } from '@core/http/request-epoch';
import { ApiError } from '@core/http/errors';
import type { AuthApi } from './auth-api';
import { sessionKey, type Session } from './contracts';
/** Query cache owns server session state. No mirrored Pinia/localStorage user. */
export class SessionCoordinator {
  private listeners = new Set<() => void>();
  private logoutPending = false;
  private boundaryRevision = 0;
  constructor(
    private readonly api: AuthApi,
    private readonly cache: QueryClient,
    private readonly epoch: RequestEpoch,
  ) {}
  current(): Session | undefined {
    return this.cache.getQueryData<Session>(sessionKey);
  }
  csrfToken(): string | undefined {
    const state = this.current();
    return state?.authenticated ? state.csrfToken : undefined;
  }
  async ensure(): Promise<Session> {
    // Navigation uses the established session. HTTP 401 and the authenticated
    // live channel own expiry; explicit refresh remains available for recovery.
    const current = this.current();
    if (current) return current;
    return this.cache.fetchQuery({
      queryKey: sessionKey,
      queryFn: ({ signal }) => this.api.session(signal),
      staleTime: 30000,
    });
  }
  async refresh(): Promise<Session> {
    const before = this.current();
    const state = await this.cache.fetchQuery({
      queryKey: sessionKey,
      queryFn: ({ signal }) => this.api.session(signal),
      staleTime: 0,
    });
    if (before?.authenticated && (!state.authenticated || state.user.id !== before.user.id)) {
      this.expire();
      throw new DOMException('Session identity changed', 'AbortError');
    }
    return state;
  }
  async refreshCsrf(rejectedToken: string): Promise<void> {
    // Another rejected request may already have refreshed this cookie session.
    if (this.csrfToken() && this.csrfToken() !== rejectedToken) return;
    await this.refresh();
  }
  onExpired(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  isLogoutPending(): boolean {
    return this.logoutPending;
  }
  sessionBoundaryRevision(): number {
    return this.boundaryRevision;
  }
  expire(): void {
    this.boundaryRevision++;
    this.epoch.advance();
    this.cache.clear();
    this.cache.setQueryData<Session>(sessionKey, { authenticated: false });
    for (const listener of this.listeners) listener();
  }
  async login(email: string, password: string, rememberMe = false): Promise<void> {
    this.epoch.advance();
    await this.cache.cancelQueries();
    this.cache.clear();
    const state = await this.api.login(email, password, rememberMe);
    if (!state.authenticated)
      throw new ApiError(401, 'AUTHENTICATION_FAILED', 'Authentication failed');
    this.boundaryRevision++;
    this.cache.setQueryData(sessionKey, state);
  }
  async logout(): Promise<void> {
    if (this.logoutPending) return;
    this.logoutPending = true;
    try {
      await this.api.logout();
      this.expire();
    } finally {
      this.logoutPending = false;
    }
  }
}
