import { z } from 'zod';
import { ApiError, ContractError } from './errors';
import type { IHttpClient, RequestOptions, ResponseDecoder } from './i-http-client';
import type { RequestEpoch } from './request-epoch';
import { rememberResponseCommitIds } from './commit-receipts';
const publicErrorPresentation = z.object({
  humanCode: z.string().regex(/^[EW]\d{3}$/),
  title: z.string(),
  description: z.string(),
  severity: z.enum(['warning', 'error']),
});
const errorEnvelope = z.object({
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      correlationId: z.string().optional(),
      details: z.record(z.string(), z.unknown()).optional(),
    })
    .extend(publicErrorPresentation.shape),
});
export interface HttpSession {
  csrfToken(): string | undefined;
  expired(): void;
  refreshCsrf?(rejectedToken: string): Promise<void>;
}
type FetchPort = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export class HttpClient implements IHttpClient {
  constructor(
    private readonly fetcher: FetchPort,
    private readonly epoch: RequestEpoch,
    private readonly session: HttpSession,
    private readonly additionalHeaders?: () => Record<string, string>,
  ) {}
  async request<T>(
    path: string,
    decoder: ResponseDecoder<T>,
    options: RequestOptions = {},
  ): Promise<T> {
    if (!path.startsWith('/api/') || path.includes('\\')) throw new ContractError('request path');
    if (options.body !== undefined && options.rawBody !== undefined)
      throw new ContractError('ambiguous request body');
    const generation = this.epoch.generation;
    const method = options.method ?? 'GET';
    const headers = new Headers({ Accept: 'application/json' });
    if (method !== 'GET' && options.authentication !== 'public')
      for (const [name, value] of Object.entries(this.additionalHeaders?.() ?? {}))
        headers.set(name, value);
    for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    if (options.rawBody !== undefined) headers.set('Content-Type', 'application/octet-stream');
    if (options.responseType === 'blob') headers.set('Accept', 'application/octet-stream');
    let token = this.session.csrfToken();
    if (options.authentication !== 'public' && method !== 'GET') {
      if (!token) throw new ApiError(401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
      headers.set('X-CSRF-Token', token);
    }
    const signals = [this.epoch.signal, ...(options.signal ? [options.signal] : [])];
    const signal = AbortSignal.any(signals);
    const body = options.body !== undefined ? JSON.stringify(options.body) : options.rawBody;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetcher(path, {
          method,
          headers,
          credentials: 'same-origin',
          redirect: 'error',
          signal,
          ...(body !== undefined ? { body } : {}),
        });
      } catch (error) {
        this.epoch.assertCurrent(generation);
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        throw new ApiError(0, 'NETWORK_ERROR', 'The request outcome is unknown');
      }
      this.epoch.assertCurrent(generation);
      let payload: unknown;
      if (response.ok && options.responseType === 'blob') {
        if (!response.headers.get('content-type')?.includes('application/octet-stream'))
          throw new ContractError(path);
        payload = await response.blob();
      } else if (response.status !== 204) {
        if (!response.headers.get('content-type')?.includes('application/json')) {
          if (!response.ok)
            throw new ApiError(
              response.status,
              'HTTP_ERROR',
              'HTTP response without an error envelope',
            );
          throw new ContractError(path);
        }
        try {
          payload = await response.json();
        } catch (error) {
          // Cancellation may occur after headers arrive, while the body is read.
          // It is still a cancelled query, not a malformed server response.
          if (error instanceof DOMException && error.name === 'AbortError') throw error;
          if (error instanceof TypeError)
            throw new ApiError(
              0,
              'NETWORK_ERROR',
              'Connection interrupted while reading the response',
            );
          if (!response.ok)
            throw new ApiError(
              response.status,
              'HTTP_ERROR',
              'HTTP response without an error envelope',
            );
          throw new ContractError(path);
        }
      }
      this.epoch.assertCurrent(generation);
      if (!response.ok) {
        if (response.status === 401 && options.authentication !== 'public') this.session.expired();
        const parsed = errorEnvelope.safeParse(payload);
        if (!parsed.success) throw new ContractError(path, response.status);
        const { code, message, correlationId, details, ...presentation } = parsed.data.error;
        if (
          attempt === 0 &&
          response.status === 403 &&
          code === 'CSRF_TOKEN_REJECTED' &&
          options.authentication !== 'public' &&
          method !== 'GET' &&
          token &&
          this.session.refreshCsrf
        ) {
          await this.session.refreshCsrf(token);
          this.epoch.assertCurrent(generation);
          signal.throwIfAborted();
          token = this.session.csrfToken();
          if (!token) throw new ApiError(401, 'AUTHENTICATION_REQUIRED', 'Authentication required');
          headers.set('X-CSRF-Token', token);
          continue;
        }
        throw new ApiError(response.status, code, message, correlationId, details, presentation);
      }
      try {
        const result = decoder.parse(payload);
        rememberResponseCommitIds(result, response.headers.get('X-MP-Commit-Ids'));
        return result;
      } catch {
        throw new ContractError(path);
      }
    }
  }
}
