import { translateUi } from '@core/i18n/ui-text';
import { versionedExpressionSource } from '@core/formulas/expression-source';
import { z } from 'zod';
export const dynamicValueSchema = z.union([
  z.object({ $expr: z.union([z.string().max(16000), versionedExpressionSource]) }).strict(),
  z
    .object({
      $context: z.enum([
        'current_date',
        'current_datetime',
        'current_year',
        'current_user',
        'current_record',
      ]),
      timeZone: z.string().optional(),
    })
    .strict(),
  z
    .object({
      $field: z.string().regex(/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)?$/),
      $object: z.string().optional(),
      $scope: z.literal('record').optional(),
    })
    .strict(),
]);
export type DynamicValue = z.infer<typeof dynamicValueSchema>;
export const versionedConditionTypes = new Set(['integer', 'short_text', 'boolean']);
export function supportsVersionedCondition(type: string, operator: string): boolean {
  return (
    versionedConditionTypes.has(type) &&
    (['eq', 'ne'].includes(operator) ||
      (type === 'integer' && ['lt', 'lte', 'gt', 'gte'].includes(operator)))
  );
}
export function readDynamicValue(value: unknown): DynamicValue | undefined {
  const parsed = dynamicValueSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
export const contextLabels = {
  get current_year() {
    return translateUi('filtersCurrentYear');
  },
  get current_date() {
    return translateUi('filtersCurrentDate');
  },
  get current_datetime() {
    return translateUi('filtersCurrentDateAndTime');
  },
  get current_user() {
    return translateUi('importCurrentUser');
  },
  get current_record() {
    return translateUi('filtersCurrentRecord');
  },
} as const;
