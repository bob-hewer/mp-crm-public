import { translateUi } from '@core/i18n/ui-text';
import { z } from 'zod';
import { conditionsSchema } from '@core/filters/conditions-schema';
import type { Filter } from '@core/records/contracts';

export const planningMetrics = {
  get overdue() {
    return translateUi('analyticsOverdueTasks');
  },
  get blocked() {
    return translateUi('analyticsBlockedTasks');
  },
  get waiting() {
    return translateUi('analyticsAwaitingResponse');
  },
  get arrived() {
    return translateUi('analyticsIncomingTasks');
  },
  get completed() {
    return translateUi('analyticsCompletedTasks');
  },
} as const;
export type PlanningMetric = keyof typeof planningMetrics;
export interface PlanningMetricRequest {
  metric: PlanningMetric;
  filters: Filter[];
  startAt?: string;
  endAt?: string;
  timeZone?: string;
  bucket?: 'day' | 'week' | 'month';
}
export const planningMetricResult = z.object({
  asOf: z.string(),
  items: z.array(
    z.object({
      group: z.string().nullable(),
      value: z.number().int().nonnegative(),
      filters: conditionsSchema,
      startAt: z.string().optional(),
      endAt: z.string().optional(),
    }),
  ),
});
