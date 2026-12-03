import type { IHttpClient } from '@core/http/i-http-client';
import { preferencesSchema, type Preferences } from './contracts';
export class PreferencesApi {
  constructor(
    private readonly http: IHttpClient,
    private readonly prepareRead: () => Promise<void> = () => Promise.resolve(),
  ) {}
  async get(signal?: AbortSignal) {
    await this.prepareRead();
    signal?.throwIfAborted();
    return this.http.request('/api/ui/preferences', preferencesSchema, { signal });
  }
  save(expectedVersion: number, values: Preferences) {
    return this.http.request('/api/ui/preferences', preferencesSchema, {
      method: 'PUT',
      body: { expectedVersion, values },
    });
  }
}
