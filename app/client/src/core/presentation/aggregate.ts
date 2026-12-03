import { translateUi } from '@core/i18n/ui-text';
import program from '@core/filters/predicate-program.json';
import { z } from 'zod';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
export const aggregateOperationSchema = z.enum(['sum', 'avg', 'min', 'max', 'count']);
export type AggregateOperation = z.infer<typeof aggregateOperationSchema>;
export interface AggregateChoice {
  operation: AggregateOperation;
  field: string;
}
/** A virtual aggregate keeps its source field's presentation and uses the ordinary renderer. */
export function aggregateResultField(
  operation: AggregateOperation,
  field?: FieldDescriptor,
): FieldDescriptor | undefined {
  if (operation === 'count') return configuredFieldDescriptor('count', { type: 'integer' });
  if (!field) return undefined;
  const type = operation === 'avg' && field.resultType === 'integer' ? 'decimal' : field.resultType;
  return { ...field, type, resultType: type, computed: true };
}
/** Operations accept values according to their result type, including derived fields. */
export function aggregateSupports(operation: AggregateOperation, type: string): boolean {
  const fields: Readonly<Record<string, { aggregates: readonly string[] }>> = program.fields;
  return fields[type]?.aggregates.includes(operation) === true;
}

export const aggregateOperations = [
  {
    value: 'sum',
    get label() {
      return translateUi('aggregate_sum');
    },
  },
  {
    value: 'avg',
    get label() {
      return translateUi('aggregate_avg');
    },
  },
  {
    value: 'min',
    get label() {
      return translateUi('aggregate_min');
    },
  },
  {
    value: 'max',
    get label() {
      return translateUi('aggregate_max');
    },
  },
  {
    value: 'count',
    get label() {
      return translateUi('resourcesQuantity');
    },
  },
] satisfies { value: AggregateOperation; label: string }[];
