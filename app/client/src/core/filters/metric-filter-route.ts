import { z } from 'zod';
import { computed } from 'vue';
import type { RouteLocationRaw, RouteLocationNormalizedLoaded } from 'vue-router';
import { conditionsSchema } from './conditions-schema';
import type { ActivePreset } from './filter-selection';
import { routeNames } from '@core/routing/routes';

const metricSchema = z.object({ id: z.string(), name: z.string(), filters: conditionsSchema });
/** Each navigation has its own id even when opening the same widget again. */
export function metricFilterRoute(
  objectKey: string,
  name: string,
  filters: ActivePreset['filters'],
): RouteLocationRaw {
  const id = crypto.randomUUID();
  return {
    name: objectKey === 'Task' ? routeNames.tasks : routeNames.records,
    params: objectKey === 'Task' ? { section: 'all' } : { objectKey },
    query: { metric: id },
    state: { metricFilter: JSON.stringify({ id, name, filters }) },
  };
}
export function useMetricFilter(route: RouteLocationNormalizedLoaded) {
  return computed(() => {
    const id = route.query['metric'];
    const stored: unknown = window.history.state?.metricFilter;
    if (typeof id !== 'string' || typeof stored !== 'string') return undefined;
    try {
      const result = metricSchema.safeParse(JSON.parse(stored));
      return result.success && result.data.id === id ? result.data : undefined;
    } catch {
      return undefined;
    }
  });
}
