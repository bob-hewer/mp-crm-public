import { z } from 'zod';
import { computed, inject, type InjectionKey } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import type { IHttpClient } from '@core/http/i-http-client';
import { phoneFormats, type PhoneDefaults } from './contact-values';

export const phoneDefaultsKey = ['phone-defaults'] as const;
export const phoneDefaultsSchema = z.object({
  revision: z.number().int(),
  defaultCountry: z.string().nullable(),
  displayFormat: z.enum(phoneFormats),
  detectedCountry: z.string().nullable(),
  timeZone: z.string(),
});
export type PhoneDefaultsResponse = z.infer<typeof phoneDefaultsSchema>;

export class PhoneDefaultsApi {
  constructor(private readonly http: IHttpClient) {}
  get(signal?: AbortSignal) {
    return this.http.request('/api/configuration/phone-defaults', phoneDefaultsSchema, { signal });
  }
  save(expectedRevision: number, values: PhoneDefaults) {
    return this.http.request('/api/configuration/phone-defaults', phoneDefaultsSchema, {
      method: 'PUT',
      body: { expectedRevision, ...values },
    });
  }
}
export const phoneDefaultsPort = Symbol('Phone defaults') as InjectionKey<PhoneDefaultsApi>;

/** Standalone field consumers can supply explicit config without a server settings provider. */
export function usePhoneDefaults(enabled: () => boolean = () => true) {
  const api = inject(phoneDefaultsPort, undefined);
  if (!api) return undefined;
  return useQuery({
    queryKey: phoneDefaultsKey,
    queryFn: ({ signal }) => api.get(signal),
    enabled: computed(enabled),
    staleTime: 60_000,
  });
}
