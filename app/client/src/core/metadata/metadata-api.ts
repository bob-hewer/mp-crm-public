import type { IHttpClient } from '@core/http/i-http-client';
import { segment } from '@core/http/paths';
import { catalogueSchema, objectSchema } from './contracts';
import { layoutSchema } from '@core/layouts/contracts';
export class MetadataApi {
  constructor(private readonly http: IHttpClient) {}
  catalogue(signal?: AbortSignal) {
    return this.http.request('/api/metadata/objects', catalogueSchema, { signal });
  }
  object(key: string, signal?: AbortSignal) {
    return this.http.request(`/api/metadata/objects/${segment(key)}`, objectSchema, { signal });
  }
  layout(key: string, kind: string, signal?: AbortSignal, template?: string) {
    const query = template ? `?${new URLSearchParams({ template })}` : '';
    return this.http.request(
      `/api/layouts/${segment(key)}/${segment(kind)}${query}`,
      layoutSchema,
      { signal },
    );
  }
}
