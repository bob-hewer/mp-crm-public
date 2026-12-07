import { z } from 'zod';
import type { InjectionKey } from 'vue';
import type { IHttpClient } from '@core/http/i-http-client';
import { segment } from '@core/http/paths';
import type { RecordValues } from '@core/records/contracts';

export const optionItemSchema = z.object({
  key: z.string(),
  label: z.string(),
  order: z.number().int(),
  active: z.boolean(),
  selectable: z.boolean(),
  color: z.string().nullable(),
  icon: z.string().nullable(),
  description: z.string().nullable(),
  itemId: z.string().nullable(),
  catalogId: z.string().nullable(),
});
export const availableOptionsSchema = z.object({
  sourceRevision: z.string(),
  contextRevision: z.string(),
  items: z.array(optionItemSchema),
  selected: z.array(optionItemSchema),
  dependencies: z.object({
    current: z.array(z.string()),
    persisted: z.array(z.string()),
    related: z.array(z.string()),
  }),
});
export type AvailableOptionItem = z.infer<typeof optionItemSchema>;
export type AvailableOptions = z.infer<typeof availableOptionsSchema>;
export interface OptionResolveRequest {
  modelRevision: string;
  recordId?: string;
  draftRecordId?: string;
  expectedVersion?: number;
  values?: RecordValues;
  purpose?: 'select' | 'suggest' | 'filter';
}

/** One read contract for record choices, free text suggestions and filter identities. */
export class OptionsApi {
  constructor(private readonly http: IHttpClient) {}

  resolve(
    objectKey: string,
    fieldKey: string,
    request: OptionResolveRequest,
    signal?: AbortSignal,
  ) {
    return this.http.request(
      `/api/options/${segment(objectKey)}/${segment(fieldKey)}/resolve`,
      availableOptionsSchema,
      { method: 'POST', body: request, signal },
    );
  }
}
export const optionsPort = Symbol('Available options') as InjectionKey<OptionsApi>;
