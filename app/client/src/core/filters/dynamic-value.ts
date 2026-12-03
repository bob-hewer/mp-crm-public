import { translateUi } from '@core/i18n/ui-text';
import { z } from 'zod';
export const dynamicValueSchema = z.union([
  z.object({ $expr: z.string().max(16000) }).strict(),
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
