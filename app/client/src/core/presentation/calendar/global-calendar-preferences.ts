import { z } from 'zod';
import { calendarSpecSchema } from '@core/metadata/contracts';

export const globalCalendarPreferencesSchema = z.object({
  objects: z
    .array(
      z.object({
        objectKey: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/),
        mapping: calendarSpecSchema.refine((value) => value.enabled).optional(),
      }),
    )
    .max(500),
  defaultView: z.enum(['week', 'month', 'day', 'list']).default('week'),
  startHour: z.number().int().min(0).max(23).default(8),
  endHour: z.number().int().min(1).max(24).default(24),
  colorByObject: z.boolean().default(true),
  allDayHeight: z.number().int().min(24).max(600).optional(),
});
export type GlobalCalendarPreferences = z.infer<typeof globalCalendarPreferencesSchema>;
export const emptyGlobalCalendar: GlobalCalendarPreferences = {
  objects: [],
  defaultView: 'week',
  startHour: 8,
  endHour: 24,
  colorByObject: true,
};
