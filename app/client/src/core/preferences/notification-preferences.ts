import { z } from 'zod';

export const notificationCategories = [
  'system',
  'responsible',
  'creator',
  'favorites',
  'reminders',
] as const;
export type NotificationCategory = (typeof notificationCategories)[number];
export const categorySchema = z.enum(notificationCategories);
export const notificationSettingsSchema = z.object({
  badge: z.boolean(),
  categories: z.record(categorySchema, z.object({ popup: z.boolean(), push: z.boolean() })),
});
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;
export const defaultNotificationSettings: NotificationSettings = {
  badge: true,
  categories: {
    system: { popup: true, push: false },
    responsible: { popup: true, push: false },
    creator: { popup: true, push: false },
    favorites: { popup: true, push: false },
    reminders: { popup: true, push: false },
  },
};
