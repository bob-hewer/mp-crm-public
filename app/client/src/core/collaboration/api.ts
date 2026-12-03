import { z } from 'zod';
import type { InjectionKey } from 'vue';
import type { IHttpClient } from '@core/http/i-http-client';
import { segment } from '@core/http/paths';

const author = z.object({ id: z.string(), label: z.string() });
export const attachmentSchema = z.object({
  id: z.string().uuid(),
  filename: z.string(),
  size: z.number(),
  createdAt: z.string(),
  authorId: z.string(),
  fieldKey: z.string().nullable(),
});
const commentSchema = z.object({
  id: z.string().uuid(),
  authorId: z.string(),
  createdAt: z.string(),
  body: z.record(z.string(), z.unknown()),
  replyTo: z.string().nullable(),
  attachments: z.array(z.string()),
});
const feedPage = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      authorId: z.string().nullable(),
      createdAt: z.string(),
      eventType: z.string(),
      changes: z.record(
        z.string(),
        z.object({
          before: z.unknown(),
          after: z.unknown(),
          beforePresent: z.boolean(),
          afterPresent: z.boolean(),
          fieldType: z.string(),
          fieldId: z.string().uuid(),
        }),
      ),
    }),
  ),
  authors: z.array(author),
  nextCursor: z.number().nullable(),
});
const commentPage = z.object({
  items: z.array(commentSchema),
  authors: z.array(author),
  nextCursor: z.string().nullable(),
});
export type Attachment = z.infer<typeof attachmentSchema>;
export type Comment = z.infer<typeof commentSchema>;
export const collaborationPort = Symbol('Record collaboration') as InjectionKey<CollaborationApi>;

export class CollaborationApi {
  constructor(private readonly http: IHttpClient) {}
  private record(key: string, id: string) {
    return `/api/collaboration/${segment(key)}/${segment(id)}`;
  }
  feed(
    key: string,
    id: string,
    filters: Record<string, string>,
    cursor?: number,
    signal?: AbortSignal,
  ) {
    const query = new URLSearchParams(filters);
    if (cursor) query.set('cursor', String(cursor));
    return this.http.request(`${this.record(key, id)}/feed?${query}`, feedPage, { signal });
  }
  comments(key: string, id: string, cursor?: string, signal?: AbortSignal) {
    return this.http.request(
      `${this.record(key, id)}/comments${cursor ? `?cursor=${segment(cursor)}` : ''}`,
      commentPage,
      { signal },
    );
  }
  post(
    key: string,
    id: string,
    body: {
      id: string;
      body: Record<string, unknown>;
      replyTo: string | null;
      attachments: string[];
    },
  ) {
    return this.http.request(`${this.record(key, id)}/comments`, commentSchema, {
      method: 'POST',
      body,
    });
  }
  attachmentCount(key: string, id: string, signal?: AbortSignal) {
    return this.http.request(
      `${this.record(key, id)}/attachments/count`,
      z.object({ total: z.number().int().nonnegative() }),
      { signal },
    );
  }
  attachments(key: string, id: string, offset = 0, signal?: AbortSignal) {
    return this.http.request(
      `${this.record(key, id)}/attachments?offset=${offset}`,
      z.object({ items: z.array(attachmentSchema), nextOffset: z.number().nullable() }),
      { signal },
    );
  }
  async upload(
    key: string,
    file: File,
    recordId?: string,
    fieldKey?: string,
    signal?: AbortSignal,
  ) {
    const query = new URLSearchParams({ filename: file.name });
    if (recordId) query.set('recordId', recordId);
    if (fieldKey) query.set('fieldKey', fieldKey);
    return this.http.request(
      `/api/collaboration/${segment(key)}/attachments/upload?${query}`,
      attachmentSchema,
      {
        method: 'POST',
        rawBody: file,
        signal,
      },
    );
  }
  info(key: string, id: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/collaboration/${segment(key)}/attachments/${segment(id)}/info`,
      attachmentSchema,
      { signal },
    );
  }
  content(key: string, id: string, signal?: AbortSignal) {
    return this.http.request(
      `/api/collaboration/${segment(key)}/attachments/${segment(id)}/download`,
      z.instanceof(Blob),
      { signal, responseType: 'blob' },
    );
  }
  download(key: string, id: string) {
    const link = document.createElement('a');
    link.href = `/api/collaboration/${segment(key)}/attachments/${segment(id)}/download`;
    link.download = '';
    document.body.append(link);
    link.click();
    link.remove();
  }
  storage(signal?: AbortSignal) {
    return this.http.request(
      '/api/collaboration/storage/status',
      z.object({
        configured: z.boolean(),
        connected: z.boolean(),
        backend: z.string(),
        endpoint: z.string().nullable(),
        bucket: z.string().nullable(),
        region: z.string().nullable(),
        maxUploadBytes: z.number(),
      }),
      { signal },
    );
  }
}
