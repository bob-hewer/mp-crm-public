import type { IHttpClient } from '@core/http/i-http-client';
import { segment } from '@core/http/paths';
import { navigationSchema, translationsSchema } from './contracts';
import { z } from 'zod';
import { conditionsSchema } from '@core/filters/conditions-schema';
import type { Filter } from '@core/records/contracts';

const presetSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  filters: conditionsSchema,
  shared: z.boolean(),
  incremental: z.boolean(),
  version: z.number(),
  editable: z.boolean(),
  favorite: z.boolean(),
});
export type FilterPreset = z.infer<typeof presetSchema>;
export type PresetWrite = {
  name: string;
  filters: Filter[];
  shared: boolean;
  incremental: boolean;
  expectedVersion: number;
};
function presetPath(key: string, id?: string) {
  return '/api/filters/' + segment(key) + '/presets' + (id ? '/' + segment(id) : '');
}

export class ResourcesApi {
  constructor(private readonly http: IHttpClient) {}
  presets(key: string, signal?: AbortSignal) {
    return this.http.request(
      presetPath(key),
      z.object({ items: z.array(presetSchema), canManageShared: z.boolean() }),
      { signal },
    );
  }
  savePreset(key: string, id: string, body: PresetWrite) {
    return this.http.request(presetPath(key, id), z.null(), { method: 'PUT', body });
  }
  removePreset(key: string, id: string, version: number) {
    return this.http.request(presetPath(key, id) + '?expectedVersion=' + version, z.null(), {
      method: 'DELETE',
    });
  }
  favoritePreset(key: string, id: string, favorite: boolean) {
    return this.http.request(presetPath(key, id) + '/favorite', z.null(), {
      method: 'PUT',
      body: { favorite },
    });
  }
  copyPreset(key: string, id: string, recipientId?: string) {
    return this.http.request(presetPath(key, id) + '/copy', z.null(), {
      method: 'POST',
      body: { id: crypto.randomUUID(), recipientId },
    });
  }
  navigation(signal?: AbortSignal) {
    return this.http.request('/api/ui/navigation', navigationSchema, { signal });
  }
  translations(locale: string, signal?: AbortSignal) {
    return this.http.request(`/api/ui/translations/${segment(locale)}`, translationsSchema, {
      signal,
    });
  }
}
