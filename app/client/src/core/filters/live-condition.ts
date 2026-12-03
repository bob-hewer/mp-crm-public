import { z } from 'zod';
import { compileValuePredicate, evaluateGroup } from './value-predicate';
import { Temporal } from 'temporal-polyfill';
import { computed, onScopeDispose, ref, watch, toValue, type MaybeRefOrGetter } from 'vue';
import type { Filter } from '@core/records/contracts';
export type LiveCondition =
  | boolean
  | { logic: 'and' | 'or'; conditions: LiveCondition[] }
  | {
      clock: 'current_date' | 'current_datetime' | 'current_year';
      left: string | null;
      op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
      timeZone: string;
    };
export const liveConditionSchema: z.ZodType<LiveCondition> = z.lazy(() =>
  z.union([
    z.boolean(),
    z.object({ logic: z.enum(['and', 'or']), conditions: z.array(liveConditionSchema).max(20) }),
    z.object({
      clock: z.enum(['current_date', 'current_datetime', 'current_year']),
      left: z.string().nullable(),
      op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']),
      timeZone: z.string(),
    }),
  ]),
);
export const liveColorRuleSchema = z.object({
  dependencies: z.array(z.string()).optional(),
  color: z.string().regex(/^#[a-f0-9]{6}$/i),
  condition: liveConditionSchema,
});
export type LiveColorRule = z.infer<typeof liveColorRuleSchema>;
export function matchesLiveCondition(condition: LiveCondition, now: number): boolean {
  if (typeof condition === 'boolean') return condition;
  if ('logic' in condition)
    return (
      evaluateGroup(condition.logic, condition.conditions, (item) =>
        matchesLiveCondition(item, now),
      ) === true
    );
  if (condition.left === null) return false;
  if (condition.clock === 'current_year') {
    const year = localYear(condition.left, condition.timeZone);
    const current = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(
      condition.timeZone,
    ).year;
    return condition.op === 'eq' ? year === current : year !== current;
  }
  const left =
    condition.clock === 'current_date'
      ? condition.left.slice(0, 10)
      : Temporal.Instant.from(condition.left).epochMilliseconds;
  const right =
    condition.clock === 'current_date'
      ? Temporal.Instant.fromEpochMilliseconds(now)
          .toZonedDateTimeISO(condition.timeZone)
          .toPlainDate()
          .toString()
      : Math.floor(now / 1000) * 1000;
  return (
    compileValuePredicate<string | number>(condition.op, [right], (a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    )(left) === true
  );
}
export function liveColor(
  rules: readonly LiveColorRule[] | undefined,
  fallback: string | undefined,
  now: number,
): string | undefined {
  return rules ? rules.find((rule) => matchesLiveCondition(rule.condition, now))?.color : fallback;
}
function localYear(value: string, zone: string): number {
  return value.length === 10
    ? Temporal.PlainDate.from(value).year
    : Temporal.Instant.from(value).toZonedDateTimeISO(zone).year;
}
export function nextConditionChange(condition: LiveCondition, now: number): number | undefined {
  if (typeof condition === 'boolean') return undefined;
  if ('logic' in condition)
    return minimum(condition.conditions.map((item) => nextConditionChange(item, now)));
  if (!condition.left) return undefined;
  if (condition.clock === 'current_year') {
    const year = localYear(condition.left, condition.timeZone);
    return minimum(
      [year, year + 1]
        .map(
          (candidate) =>
            Temporal.PlainDate.from({ year: candidate, month: 1, day: 1 }).toZonedDateTime(
              condition.timeZone,
            ).epochMilliseconds,
        )
        .filter((value) => value > now),
    );
  }
  const start =
    condition.clock === 'current_date'
      ? Temporal.PlainDate.from(condition.left.slice(0, 10)).toZonedDateTime({
          timeZone: condition.timeZone,
          plainTime: '00:00',
        }).epochMilliseconds
      : Math.ceil(Temporal.Instant.from(condition.left).epochMilliseconds / 1000) * 1000;
  const end =
    condition.clock === 'current_date'
      ? Temporal.PlainDate.from(condition.left.slice(0, 10))
          .add({ days: 1 })
          .toZonedDateTime({ timeZone: condition.timeZone, plainTime: '00:00' }).epochMilliseconds
      : Math.floor(start / 1000) * 1000 + 1000;
  return minimum([start, end].filter((value) => value > now));
}
function minimum(values: (number | undefined)[]): number | undefined {
  const present = values.filter((value): value is number => value !== undefined);
  return present.length ? Math.min(...present) : undefined;
}
export function useLiveConditionClock(rules: MaybeRefOrGetter<readonly LiveColorRule[]>) {
  const now = ref(Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    clearTimeout(timer);
    now.value = Date.now();
    const at = minimum(
      toValue(rules).map((rule) => nextConditionChange(rule.condition, now.value)),
    );
    if (at !== undefined)
      timer = setTimeout(schedule, Math.min(2147483647, Math.max(1, at - now.value)));
  }
  watch(() => toValue(rules), schedule, { immediate: true });
  function visible() {
    if (document.visibilityState === 'visible') schedule();
  }
  document.addEventListener('visibilitychange', visible);
  onScopeDispose(() => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', visible);
  });
  return now;
}
export function dynamicRefreshInterval(
  filters: readonly Filter[],
  fields: readonly { clockDependent?: boolean }[] = [],
): 1000 | false {
  return fields.some((field) => field.clockDependent) ||
    filters.some((item) =>
      'logic' in item
        ? dynamicRefreshInterval(item.filters) !== false
        : 'value' in item &&
          item.value !== null &&
          typeof item.value === 'object' &&
          '$context' in item.value &&
          ['current_date', 'current_datetime', 'current_year'].includes(
            String(item.value.$context),
          ),
    )
    ? 1000
    : false;
}
export function useLiveColorRecords<
  T extends { presentationColor?: string; presentationRules?: LiveColorRule[] },
>(rows: MaybeRefOrGetter<readonly T[]>) {
  const now = useLiveConditionClock(() =>
    toValue(rows).flatMap((row) => row.presentationRules ?? []),
  );
  const projections = new WeakMap<T, T>();
  return computed(() =>
    toValue(rows).map((row) => {
      if (!row.presentationRules) return row;
      const color = liveColor(row.presentationRules, row.presentationColor, now.value);
      if (color === row.presentationColor) return row;
      const previous = projections.get(row);
      // Query preserves unchanged record snapshots. Preserve their presentation
      // too, rather than invalidating every row when one record or clock changes.
      const projected = { ...row, presentationColor: color };
      const keys = Object.keys(projected) as (keyof T)[];
      if (
        previous &&
        keys.length === Object.keys(previous).length &&
        keys.every((key) => projected[key] === previous[key])
      )
        return previous;
      projections.set(row, projected);
      return projected;
    }),
  );
}
