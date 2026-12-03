import type { InjectionKey } from 'vue';
import { segment } from '@core/http/paths';
import { categorySchema } from '@core/preferences/notification-preferences';
import { z } from 'zod';
import type { IHttpClient } from '@core/http/i-http-client';

const common = {
  categories: z.array(categorySchema).optional(),
  id: z.uuid(),
  createdAt: z.iso.datetime({ offset: true }),
  read: z.boolean(),
};
const entry = z.discriminatedUnion('kind', [
  z.object({
    ...common,
    kind: z.literal('workflow_request'),
    payload: z.object({
      taskId: z.uuid(),
      title: z.string().nullable(),
      titleKey: z.string().optional(),
    }),
  }),
  z.object({
    ...common,
    kind: z.literal('resource_conflict'),
    payload: z.object({ taskId: z.uuid(), title: z.string().nullable() }),
  }),
  z.object({
    ...common,
    kind: z.literal('record_feed'),
    payload: z.object({ objectKey: z.string(), recordId: z.uuid(), fields: z.array(z.string()) }),
  }),
  z.object({
    ...common,
    kind: z.literal('task_reminder'),
    payload: z.object({ taskId: z.uuid(), title: z.string().nullable() }),
  }),
  z.object({
    ...common,
    kind: z.literal('task_digest'),
    payload: z.object({
      day: z.iso.date(),
      today: z.int().nonnegative(),
      overdue: z.int().nonnegative(),
    }),
  }),
]);
const inbox = z.object({
  items: z.array(entry).max(100),
  unreadCount: z.int().nonnegative().optional(),
  nextOffset: z.number().int().nullable().optional(),
});

export class UserNotificationsApi {
  constructor(private readonly http: IHttpClient) {}

  recent(signal?: AbortSignal, offset?: number) {
    return this.http.request(
      '/api/notifications' + (offset === undefined ? '' : '?offset=' + offset),
      inbox,
      { signal },
    );
  }

  favorite(key: string, id: string, enabled?: boolean, signal?: AbortSignal) {
    return this.http.request(
      '/api/notifications/favorites/' + segment(key) + '/' + segment(id),
      z.object({ enabled: z.boolean() }),
      enabled === undefined ? { signal } : { method: 'PUT', body: { enabled } },
    );
  }
  pushConfig() {
    return this.http.request(
      '/api/notifications/push/config',
      z.object({ publicKey: z.string().nullable() }),
    );
  }
  subscriptionStatus(endpoint: string) {
    return this.http.request(
      '/api/notifications/push/subscription/status',
      z.object({ enabled: z.boolean() }),
      {
        method: 'POST',
        body: { endpoint },
      },
    );
  }
  subscribe(subscription: PushSubscription) {
    const { endpoint, keys } = subscription.toJSON();
    return this.http.request('/api/notifications/push/subscription', z.undefined(), {
      method: 'PUT',
      body: { endpoint, keys },
    });
  }
  unsubscribe(endpoint: string) {
    return this.http.request('/api/notifications/push/subscription', z.undefined(), {
      method: 'DELETE',
      body: { endpoint },
    });
  }
  markAllRead() {
    return this.http.request('/api/notifications/read-all', z.undefined(), { method: 'POST' });
  }
  acknowledge(ids: string[], dismiss: boolean) {
    return this.http.request('/api/notifications/acknowledge', z.undefined(), {
      method: 'POST',
      body: { ids, dismiss },
    });
  }
}

export const userNotificationsPort = Symbol(
  'User notifications',
) as InjectionKey<UserNotificationsApi>;
