import { notificationSettingsSchema } from './notification-preferences';
import { z } from 'zod';
import { recordPreferencesSchema } from './record-preferences';
import { dashboardSchema } from '@core/analytics/dashboard-contracts';
import { globalCalendarPreferencesSchema } from '@core/presentation/calendar/global-calendar-preferences';
export const defaultTaskDayStart = '09:00';
export const kanbanColumnWidths = [
  240, 260, 280, 300, 320, 340, 360, 380, 400, 420, 440, 460, 480,
] as const;
export const defaultKanbanColumnWidth = 300;
export const taskDayStartSchema = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/);
export const taskCalendarPreferencesSchema = z
  .object({
    startHour: z.number().int().min(0).max(23).default(0),
    endHour: z.number().int().min(1).max(24).default(24),
    allDayHeight: z.number().int().min(24).max(600).optional(),
    colorBy: z.enum(['tag', 'list', 'priority']).default('priority'),
    dailyDigest: z.boolean().optional(),
  })
  .refine(({ startHour, endHour }) => startHour < endHour);
export type TaskCalendarPreferences = z.infer<typeof taskCalendarPreferencesSchema>;

export const preferenceValuesSchema = z.object({
  notifications: notificationSettingsSchema.optional(),
  theme: z.enum(['light', 'dark', 'system']),
  accentColor: z.string().regex(/^#[a-f0-9]{6}$/i),
  density: z.enum(['comfortable', 'compact']),
  kanbanColumnWidth: z.literal(kanbanColumnWidths).optional(),
  language: z.string(),
  timeZone: z.string(),
  taskDayStart: taskDayStartSchema.optional(),
  sidebarCollapsed: z.boolean(),
  interfaceMode: z.enum(['auto', 'desktop', 'mobile']).optional(),
  cardWidths: z
    .object({
      standard: z.number().int().min(640).max(4096),
      full: z.number().int().min(1280).max(8192),
    })
    .optional(),
  sidebarFolders: z.record(z.string().max(128), z.boolean()).optional(),
  records: z.record(z.string().max(63), recordPreferencesSchema).optional(),
  dashboard: dashboardSchema.optional(),
  calendar: globalCalendarPreferencesSchema.optional(),
  taskCalendar: taskCalendarPreferencesSchema.optional(),
});
export const preferencesSchema = z.object({
  version: z.number().int().nonnegative(),
  values: preferenceValuesSchema,
  recovered: z.array(z.string()).optional(),
});
export type Preferences = z.infer<typeof preferenceValuesSchema>;
export const initialAppearance: Preferences = {
  theme: 'system',
  accentColor: '#2563eb',
  density: 'comfortable',
  language: 'ru',
  timeZone: 'UTC',
  sidebarCollapsed: false,
  sidebarFolders: {},
};
